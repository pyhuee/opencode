import { createServer, type IncomingMessage, type Server } from "node:http";

export type OpenAIRequest = {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
};

export type FixtureReply =
  | { type: "text"; text: string }
  | { type: "tool"; name: string; input: unknown }
  | { type: "error"; status: number; code?: string; message?: string };

export type LocalOpenAIApi = {
  baseURL: string;
  requests: OpenAIRequest[];
  close(): Promise<void>;
};

export async function createLocalOpenAIApi(
  respond: (request: OpenAIRequest, index: number) => FixtureReply | Promise<FixtureReply>,
): Promise<LocalOpenAIApi> {
  const requests: OpenAIRequest[] = [];
  const server: Server = createServer(async (incoming, response) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer | string) => chunks.push(Buffer.from(chunk)));
    incoming.on("error", () => {
      if (!response.headersSent) response.writeHead(400);
      response.end();
    });
    incoming.on("end", async () => {
      let body: Record<string, unknown>;
      try {
        const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object request body.");
        body = value as Record<string, unknown>;
      } catch {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "Invalid JSON request body." } }));
        return;
      }

      const request: OpenAIRequest = {
        method: incoming.method ?? "",
        url: incoming.url ?? "",
        headers: incoming.headers,
        body,
      };
      requests.push(request);
      const index = requests.length - 1;
      const pathname = new URL(request.url, "http://127.0.0.1").pathname;
      if (request.method !== "POST" || !["/v1/responses", "/v1/chat/completions"].includes(pathname)) {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "Loopback fixture only accepts OpenAI Responses or Chat Completions requests." } }));
        return;
      }

      let reply: FixtureReply;
      try {
        reply = await respond(request, index);
      } catch (error) {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: error instanceof Error ? error.message : "Fixture responder failed." } }));
        return;
      }
      if (reply.type === "error") {
        response.writeHead(reply.status, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: {
          message: reply.message ?? "Loopback fixture provider error.",
          type: reply.status === 429 ? "rate_limit_error" : "invalid_request_error",
          ...(reply.code ? { code: reply.code } : {}),
        } }));
        return;
      }
      if (pathname === "/v1/chat/completions") {
        replyChatCompletion(request, reply, response, index);
        return;
      }
      replyResponses(request, reply, response, index);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Loopback OpenAI fixture failed to bind a TCP port.");

  return {
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    requests,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}

export function requestText(request: OpenAIRequest): string {
  return collectText(request.body);
}

export function requestToolNames(request: OpenAIRequest): string[] {
  const tools = request.body.tools;
  if (!Array.isArray(tools)) return [];
  return tools.flatMap((item) => {
    if (!isRecord(item)) return [];
    if (typeof item.name === "string") return [item.name];
    if (isRecord(item.function) && typeof item.function.name === "string") return [item.function.name];
    return [];
  });
}

export function requestToolOutputs(request: OpenAIRequest): string[] {
  const found: string[] = [];
  collectToolOutputs(request.body, found);
  return found;
}

function replyResponses(request: OpenAIRequest, reply: Exclude<FixtureReply, { type: "error" }>, response: import("node:http").ServerResponse, index: number): void {
  const model = typeof request.body.model === "string" ? request.body.model : "offline-fixture";
  const id = `resp_windline_fixture_${index + 1}`;
  const output = reply.type === "tool"
    ? {
        id: `fc_windline_fixture_${index + 1}`,
        type: "function_call",
        call_id: `call_windline_fixture_${index + 1}`,
        name: reply.name,
        arguments: JSON.stringify(reply.input),
        status: "completed",
      }
    : {
        id: `msg_windline_fixture_${index + 1}`,
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: reply.text, annotations: [] }],
      };
  const value = {
    id,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    model,
    output: [output],
    usage: { input_tokens: 32, output_tokens: reply.type === "text" ? 2 : 3, total_tokens: 35 },
  };
  if (request.body.stream !== true) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(value));
    return;
  }

  const events: Array<{ type: string; [key: string]: unknown }> = [
    { type: "response.created", response: { id, object: "response", created_at: value.created_at, status: "in_progress", model } },
    { type: "response.output_item.added", output_index: 0, item: reply.type === "tool"
      ? { ...output, arguments: "", status: "in_progress" }
      : { id: output.id, type: "message", role: "assistant", status: "in_progress", content: [] } },
  ];
  if (reply.type === "tool") {
    const argumentsText = JSON.stringify(reply.input);
    events.push(
      { type: "response.function_call_arguments.delta", output_index: 0, item_id: output.id, delta: argumentsText },
      { type: "response.function_call_arguments.done", output_index: 0, item_id: output.id, arguments: argumentsText },
    );
  } else {
    events.push(
      { type: "response.content_part.added", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: output.id, delta: reply.text },
      { type: "response.output_text.done", output_index: 0, content_index: 0, item_id: output.id, text: reply.text },
      { type: "response.content_part.done", output_index: 0, content_index: 0, part: { type: "output_text", text: reply.text, annotations: [] } },
    );
  }
  events.push(
    { type: "response.output_item.done", output_index: 0, item: output },
    { type: "response.completed", response: value },
  );
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n");
}

function replyChatCompletion(request: OpenAIRequest, reply: Exclude<FixtureReply, { type: "error" }>, response: import("node:http").ServerResponse, index: number): void {
  const model = typeof request.body.model === "string" ? request.body.model : "offline-fixture";
  const id = `chatcmpl_windline_fixture_${index + 1}`;
  const message = reply.type === "tool"
    ? { role: "assistant", content: null, tool_calls: [{
        id: `call_windline_fixture_${index + 1}`,
        type: "function",
        function: { name: reply.name, arguments: JSON.stringify(reply.input) },
      }] }
    : { role: "assistant", content: reply.text };
  if (request.body.stream !== true) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      id,
      object: "chat.completion",
      model,
      choices: [{ index: 0, message, finish_reason: reply.type === "tool" ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 32, completion_tokens: reply.type === "text" ? 2 : 3, total_tokens: 35 },
    }));
    return;
  }
  const delta = reply.type === "tool"
    ? { role: "assistant", tool_calls: [{
        index: 0,
        id: `call_windline_fixture_${index + 1}`,
        type: "function",
        function: { name: reply.name, arguments: JSON.stringify(reply.input) },
      }] }
    : { role: "assistant", content: reply.text };
  const frames = [
    { id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason: null }] },
    { id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: {}, finish_reason: reply.type === "tool" ? "tool_calls" : "stop" }] },
  ];
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  response.end(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n");
}

function collectText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(collectText).join("\n");
  if (!isRecord(value)) return "";
  const values = Object.entries(value).flatMap(([key, item]) => {
    if (["text", "input_text", "input", "content", "prompt", "output"].includes(key)) return [collectText(item)];
    return [];
  });
  return values.join("\n");
}

function collectToolOutputs(value: unknown, found: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((item) => collectToolOutputs(item, found));
    return;
  }
  if (!isRecord(value)) return;
  if ((value.type === "function_call_output" || value.type === "tool") && typeof value.output === "string") found.push(value.output);
  if (value.role === "tool" && typeof value.content === "string") found.push(value.content);
  Object.values(value).forEach((item) => collectToolOutputs(item, found));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

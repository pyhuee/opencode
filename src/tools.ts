import { Tool } from "@opencode/sdk";
import type { InferenceToolResult, InferenceToolSpec } from "@windline/sdk";
import type { FromChild } from "./protocol.js";

export interface ToolBridge {
  readonly definitions: Tool.Info[];
  readonly names: ReadonlySet<string>;
  requestApproval(callId: string, name: string, input: unknown): Promise<boolean>;
  decide(callId: string, approved: boolean): void;
  ask(message: Extract<FromChild, { type: "question" }>): Promise<string | undefined>;
  answer(callId: string, answer?: string): void;
  report(message: Extract<FromChild, { type: "event" }>): void;
  accept(callId: string, result: InferenceToolResult): boolean;
  close(reason?: string): void;
}

type Pending = {
  resolve: (result: InferenceToolResult) => void;
  signal: AbortSignal;
  abort: () => void;
};

const textFromResult = (result: InferenceToolResult): Array<{ type: "text"; text: string } | { type: "file"; uri: string; mime: string }> =>
  result.content.map((part) => {
    if (part.type === "text") return { type: "text", text: part.text };
    if (part.type === "image") return {
      type: "file",
      uri: `data:${part.mimeType};base64,${part.data}`,
      mime: part.mimeType,
    };
    if (part.text !== undefined) return { type: "text", text: `${part.uri}\n${part.text}` };
    return { type: "text", text: `Resource: ${part.uri}${part.mimeType ? ` (${part.mimeType})` : ""}` };
  });

/** Bridges only the caller's Windline tools. The generated OpenCode names cannot collide with built-ins. */
export function createToolBridge(
  specs: readonly InferenceToolSpec[],
  send: (message: FromChild) => void,
): ToolBridge {
  const pending = new Map<string, Pending>();
  const approvals = new Map<string, (approved: boolean) => void>();
  const questions = new Map<string, (answer?: string) => void>();
  const usedNames = new Set<string>();
  const definitions: Tool.Info[] = specs.map((spec, index) => {
    const visibleName = spec.name.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48) || "tool";
    const name = `windline_${visibleName}_${String(index + 1).padStart(3, "0")}`;
    if (usedNames.has(name)) throw new TypeError("Windline tool names must be unique.");
    usedNames.add(name);
    return {
      name,
      description: `[Windline tool: ${spec.name}] ${spec.description}`,
      input: spec.inputSchema,
      options: { codemode: false, permission: name },
      execute: async (input, context) => {
        if (context.signal.aborted) {
          return { content: "Tool call cancelled." };
        }
        const callId = String(context.id);
        const result = await new Promise<InferenceToolResult>((resolve, reject) => {
          if (pending.has(callId)) {
            reject(new Error("OpenCode reused a Windline tool call id."));
            return;
          }
          const abort = () => {
            pending.delete(callId);
            resolve({ content: [{ type: "text", text: "Tool call cancelled." }], cancelled: true });
          };
          const item = { resolve, signal: context.signal, abort };
          pending.set(callId, item);
          context.signal.addEventListener("abort", abort, { once: true });
          try {
            send({ type: "call", callId, name: specs[index]!.name, input });
          } catch (error) {
            pending.delete(callId);
            context.signal.removeEventListener("abort", abort);
            reject(error);
          }
        });
        if (result.isError || result.errorCode || result.cancelled) {
          const message = result.content.map((part) => part.type === "text" ? part.text : part.type === "resource"
            ? `${part.uri}${part.text ? `\n${part.text}` : ""}`
            : `[image result omitted: ${part.mimeType}]`).join("\n") ||
            (result.cancelled ? "Tool call cancelled." : "Windline tool call failed.");
          throw new Tool.Error({
            message,
            metadata: {
              ...(result.errorCode ? { windlineErrorCode: result.errorCode } : {}),
              ...(result.cancelled ? { windlineCancelled: true } : {}),
            },
          });
        }
        return {
          content: textFromResult(result),
        };
      },
    };
  });

  return {
    definitions,
    names: usedNames,
    report: send,
    async requestApproval(callId, name, input) {
      if (approvals.has(callId)) return false;
      const decision = Promise.withResolvers<boolean>();
      approvals.set(callId, decision.resolve);
      try {
        send({ type: "approval", callId, name, input });
        return await decision.promise;
      } finally {
        approvals.delete(callId);
      }
    },
    decide(callId, approved) {
      approvals.get(callId)?.(approved);
    },
    async ask(message) {
      if (questions.has(message.callId)) return;
      const response = Promise.withResolvers<string | undefined>();
      questions.set(message.callId, response.resolve);
      try {
        send(message);
        return await response.promise;
      } finally {
        questions.delete(message.callId);
      }
    },
    answer(callId, answer) {
      questions.get(callId)?.(answer);
    },
    accept(callId, result) {
      const item = pending.get(callId);
      if (!item) return false;
      pending.delete(callId);
      item.signal.removeEventListener("abort", item.abort);
      item.resolve(result);
      return true;
    },
    close(reason = "Worker disconnected.") {
      for (const answer of questions.values()) answer();
      questions.clear();
      for (const decide of approvals.values()) decide(false);
      approvals.clear();
      for (const [callId, item] of pending) {
        pending.delete(callId);
        item.signal.removeEventListener("abort", item.abort);
        item.resolve({ content: [{ type: "text", text: reason }], cancelled: true });
      }
    },
  };
}

/** Permission actions come from the SDK registry. Disabled tool IDs are removed independently. */
export function toolPermissions(actions: ReadonlySet<string>): Array<{
  action: string;
  resource: string;
  effect: "allow" | "deny";
}> {
  return [
    { action: "*", resource: "*", effect: "deny" },
    ...Array.from(actions, (action) => ({ action, resource: "*", effect: "allow" as const })),
  ];
}

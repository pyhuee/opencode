import { afterEach, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import type { OpenCode } from "@opencode/sdk";
import type { InferenceStreamEvent, InferenceToolSpec } from "@windline/sdk";
import { runNativeJob } from "../src/native.js";
import { nativeError } from "../src/native-errors.js";
import { runIsolated } from "../src/process.js";
import type { Auth, Job } from "../src/protocol.js";
import { createLocalOpenAIApi, requestText, requestToolNames, requestToolOutputs } from "./fixtures/openai-api.js";

const apiFixtures: Array<Awaited<ReturnType<typeof createLocalOpenAIApi>>> = [];
const testRoots: string[] = [];

afterEach(async () => {
  for (const api of apiFixtures.splice(0)) await api.close();
  for (const root of testRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

it("stops before model or session requests when the worker plugin setup failed", async () => {
  const testRoot = await mkdtemp("/var/tmp/windline-opencode-worker-failure-test-");
  testRoots.push(testRoot);
  const databasePath = join(testRoot, "private", "opencode.db");
  const directory = join(testRoot, "private", "workspace");
  await mkdir(join(testRoot, "private"), { recursive: true, mode: 0o700 });
  const originalDatabasePath = process.env.WINDLINE_OPENCODE_DB;
  process.env.WINDLINE_OPENCODE_DB = databasePath;

  const calls: string[] = [];
  let pluginFailed = true;
  const runtime = {
    plugin: {
      async list(input: unknown) {
        calls.push("plugin.list");
        expect(input).toEqual({ location: { directory } });
        return {
          location: { directory },
          data: [{
            id: "windline-opencode-worker",
            source: { type: "sdk" },
            state: pluginFailed
              ? { status: "failed", error: "private setup failure" }
              : { status: "active" },
          }],
        };
      },
    },
    model: {
      async list() {
        calls.push("model.list");
        return {
          location: { directory },
          data: [{
            providerID: "openai",
            id: "model-a",
            name: "Model A",
            type: "chat",
            enabled: true,
            limit: { context: 32_000, output: 4_000 },
            capabilities: { tools: false, input: ["text"], output: ["text"] },
            variants: [],
          }],
        };
      },
    },
    sessions: new Proxy({}, {
      get(_target, name) {
        return async () => { calls.push(`sessions.${String(name)}`); };
      },
    }),
    message: new Proxy({}, {
      get(_target, name) {
        return async () => { calls.push(`message.${String(name)}`); };
      },
    }),
    experimental: { session: new Proxy({}, {
      get(_target, name) {
        return async () => { calls.push(`experimental.session.${String(name)}`); };
      },
    }) },
    events: { subscribe: async function* () {} },
    async close() { calls.push("close"); },
  } as unknown as OpenCode.Interface;
  const openCodeFactory = async () => runtime;

  try {
    const failure = await runNativeJob({
      kind: "run",
      auth: { providers: {}, fingerprint: "private-test" },
      model: "openai/model-a",
      tools: [],
      prompt: { text: "This prompt must not be sent.", files: [] },
    }, {
      signal: new AbortController().signal,
      emit() {},
    }, openCodeFactory).catch((error: unknown) => error);

    expect(failure).toEqual({
      code: "provider_unavailable",
      message: "The isolated OpenCode worker plugin is unavailable.",
      retryable: true,
    });
    expect(JSON.stringify(failure)).not.toContain("private setup failure");
    expect(nativeError(failure)).toMatchObject({ code: "provider_unavailable", retryable: true });
    expect(calls).toEqual(["plugin.list", "close"]);

    pluginFailed = false;
    calls.splice(0);
    const toolFailure = await runNativeJob({
      kind: "run",
      auth: { providers: {}, fingerprint: "private-test" },
      model: "openai/model-a",
      tools: [{
        name: "caller_tool",
        description: "A test tool.",
        inputSchema: { type: "object", properties: {} },
      }],
      prompt: { text: "Do not create a session for unsupported tools.", files: [] },
    }, {
      signal: new AbortController().signal,
      emit() {},
    }, openCodeFactory).catch((error: unknown) => error);
    expect(toolFailure).toMatchObject({ code: "invalid_request" });
    expect(calls).toEqual(["plugin.list", "model.list", "close"]);

    calls.splice(0);
    const imageFailure = await runNativeJob({
      kind: "run",
      auth: { providers: {}, fingerprint: "private-test" },
      model: "openai/model-a",
      tools: [],
      prompt: { text: "Do not create a session for unsupported image input.", files: [{ uri: "data:image/png;base64,AA==" }] },
    }, {
      signal: new AbortController().signal,
      emit() {},
    }, openCodeFactory).catch((error: unknown) => error);
    expect(imageFailure).toMatchObject({ code: "invalid_request" });
    expect(calls).toEqual(["plugin.list", "model.list", "close"]);
  } finally {
    if (originalDatabasePath === undefined) delete process.env.WINDLINE_OPENCODE_DB;
    else process.env.WINDLINE_OPENCODE_DB = originalDatabasePath;
  }
});

it("runs warm, imported, and compacted sessions through the installed SDK and loopback fixture", async () => {
  const api = await createLocalOpenAIApi((_request, index) => {
    if (index === 0) return { type: "tool", name: "windline_lookup_nonce_001", input: { key: "fixture" } };
    const replies = [
      "FIRST_REPLY_AFTER_TOOL",
      "WARM_REPLY",
      "IMPORTED_HISTORY_REPLY",
      "## Objective\n- LOCAL_COMPACTION_SUMMARY",
      "POST_COMPACTION_REPLY",
    ];
    return { type: "text", text: replies[index - 1] ?? "UNEXPECTED_EXTRA_MODEL_CALL" };
  });
  apiFixtures.push(api);

  const testRoot = await mkdtemp("/var/tmp/windline-opencode-native-test-");
  testRoots.push(testRoot);
  const databaseDirectory = join(testRoot, "native-sdk-compatibility");
  const databasePath = join(databaseDirectory, "opencode.db");
  await mkdir(databaseDirectory, { recursive: true, mode: 0o700 });
  const workspacePath = join(databaseDirectory, "workspace");
  const symlinkTarget = join(testRoot, "workspace-target");
  await mkdir(symlinkTarget, { mode: 0o700 });
  await symlink(symlinkTarget, workspacePath);

  const auth: Auth = {
    providers: { openai: { apiKey: "loopback-fixture-key", baseURL: api.baseURL } },
    fingerprint: "loopback-fixture-auth",
  };
  const model = "openai/gpt-5.4-mini";
  const tool: InferenceToolSpec = {
    name: "lookup/nonce",
    description: "Read a local loopback fixture value.",
    inputSchema: {
      type: "object",
      properties: { key: { type: "string" } },
      required: ["key"],
      additionalProperties: false,
    },
  };
  const streamed: InferenceStreamEvent[] = [];
  const invoke = (job: Job) => runIsolated(job, {
    dataDir: join(testRoot, "plugin-data"),
    dbPath: databasePath,
    signal: new AbortController().signal,
    onMessage(message, send) {
      if (message.type === "event") streamed.push(message.event);
      if (message.type === "call") {
        send({
          type: "result",
          callId: message.callId,
          result: { content: [{ type: "text", text: "LOOPBACK_TOOL_RESULT" }] },
        });
      }
    },
  });
  const baseRun: Extract<Job, { kind: "run" }> = {
    kind: "run",
    auth,
    model,
    fast: true,
    tools: [tool],
    prompt: { text: "Use the loopback tool, then answer with the fixture reply.", files: [] },
  };

  await expect(invoke(baseRun)).rejects.toMatchObject({ code: "provider_error" });
  expect(api.requests).toHaveLength(0);
  await rm(workspacePath);

  const missing = await invoke({
    ...baseRun,
    resume: "ses_abcdefghijklmnopqrstuvwxyz",
    prompt: { text: "This must not reach the provider.", files: [] },
  });
  expect(missing).toEqual({ kind: "missing" });
  expect(api.requests).toHaveLength(0);

  const missingCompaction = await invoke({
    kind: "compact",
    auth,
    model,
    resume: "ses_abcdefghijklmnopqrstuvwxyz",
  });
  expect(missingCompaction).toEqual({ kind: "missing" });
  expect(api.requests).toHaveLength(0);

  const first = await invoke(baseRun);
  expect(first.kind).toBe("run");
  if (first.kind !== "run") throw new Error("Expected first native run result.");
  expect(first.result).toMatchObject({ reason: "stop", text: "FIRST_REPLY_AFTER_TOOL" });
  expect(first.result.usage).toMatchObject({
    inputTokens: 64,
    outputTokens: 5,
    contextTokens: 32,
  });
  expect(requestToolNames(api.requests[0]!)).toEqual(["windline_lookup_nonce_001"]);
  expect(requestToolOutputs(api.requests[1]!)).toContain("LOOPBACK_TOOL_RESULT");
  expect(api.requests.every((request) => request.body.service_tier === undefined)).toBe(true);
  expect(streamed.some((event) => event.type === "usage" && event.usage.contextTokens === 32)).toBe(true);
  const nativeId = first.nativeId;

  const warm = await invoke({
    ...baseRun,
    fast: false,
    resume: nativeId,
    prompt: { text: "Continue the same native session.", files: [] },
  });
  expect(warm).toMatchObject({ kind: "run", nativeId, result: { text: "WARM_REPLY" } });

  const importedHistory = [
    { role: "user" as const, text: "Remember the historical phrase: IMPORT-MANGO-42." },
    { role: "assistant" as const, text: "I have that phrase." },
  ];
  const imported = await invoke({
    ...baseRun,
    tools: [],
    prompt: { text: "Answer after importing history.", files: [], history: importedHistory },
  });
  expect(imported).toMatchObject({ kind: "run", result: { text: "IMPORTED_HISTORY_REPLY" } });
  if (imported.kind !== "run") throw new Error("Expected imported native run result.");

  const db = new Database(databasePath, { readonly: true });
  try {
    const importedTexts = db.query(
      "SELECT data FROM session_message WHERE session_id = ? AND type = 'user' ORDER BY seq",
    ).all(imported.nativeId) as Array<{ data: string }>;
    const serialized = JSON.stringify(importedTexts.map(({ data }) => JSON.parse(data)));
    expect(serialized).toContain("IMPORT-MANGO-42");
    expect(serialized).toContain("Answer after importing history.");
    expect(importedTexts).toHaveLength(2);
  } finally {
    db.close();
  }

  const compacted = await invoke({ kind: "compact", auth, model, resume: nativeId });
  expect(compacted).toMatchObject({ kind: "compact" });
  if (compacted.kind !== "compact") throw new Error("Expected native compaction result.");
  expect(compacted.summary).toContain("LOCAL_COMPACTION_SUMMARY");

  const postCompact = await invoke({
    ...baseRun,
    resume: nativeId,
    prompt: { text: "Continue after native compaction.", files: [] },
  });
  expect(postCompact).toMatchObject({ kind: "run", nativeId, result: { text: "POST_COMPACTION_REPLY" } });

  expect(api.requests).toHaveLength(6);
  expect(requestText(api.requests[2]!)).toContain("Continue the same native session.");
  expect(requestText(api.requests[3]!)).toContain("IMPORT-MANGO-42");
  for (const request of api.requests) {
    const destination = new URL(request.url, api.baseURL);
    expect(destination.hostname).toBe("127.0.0.1");
    expect(destination.port).toBe(new URL(api.baseURL).port);
  }
  const sessionRows = dbSessionCount(databasePath);
  expect(sessionRows).toBe(2);
}, 180_000);

function dbSessionCount(databasePath: string): number {
  const db = new Database(databasePath, { readonly: true });
  try {
    const row = db.query("SELECT count(*) AS count FROM session_v2").get() as { count: number };
    return row.count;
  } finally {
    db.close();
  }
}

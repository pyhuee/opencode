import { afterEach, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type {
  ContextHandoff,
  HandoffEntry,
  InferenceMessageRole,
  InferenceRunOptions,
  InferenceRunRequest,
  InferenceRunResult,
  InferenceStreamEvent,
} from "@windline/sdk";
import { startCore } from "@windline/core";
import { createLocalOpenAIApi, type LocalOpenAIApi } from "./fixtures/openai-api.js";
import {
  createWindlineHome,
  grantAgentAndProviderPermissions,
  offlineConfig,
  offlineModel,
  providerName,
  type WindlineHome,
} from "./support/harness.js";
import { readNativeSessions } from "./support/native-database.js";
import { callProbeScope } from "./support/probe-state.js";

const homes: WindlineHome[] = [];
const apis: LocalOpenAIApi[] = [];
const cores: Array<Awaited<ReturnType<typeof startCore>>> = [];

afterEach(async () => {
  for (const core of cores.splice(0)) await core.stop();
  for (const api of apis.splice(0)) await api.close();
  for (const home of homes.splice(0)) await home.dispose();
});

it("settles cancellation once, discards ambiguous native state, and rebuilds from the next handoff", async () => {
  const api = await createLocalOpenAIApi(async (_request, index) => {
    if (index === 0) {
      await delay(400);
      return { type: "text", text: "LATE_CANCELLED_PROVIDER_REPLY_9D28" };
    }
    return { type: "text", text: "CANCEL_RECOVERY_REPLY_9D28" };
  });
  const { home, core } = await start(api);
  const sessionId = "cancelled-loopback-session";
  const cancelledInput = entry("cancelled-input-1", 1, "user", "CANCELLED_FIRST_PROMPT_9D28");
  const controller = new AbortController();
  const events: InferenceStreamEvent[] = [];
  const pending = run(core, home, sessionId, [cancelledInput], cancelledInput, "cancelled-run-1", {
    signal: controller.signal,
    onEvent: (event) => events.push(event),
  });

  await waitUntil(() => api.requests.length === 1, "The delayed loopback provider request did not arrive.");
  controller.abort();
  const cancelled = await pending;
  expect(cancelled).toMatchObject({ reason: "cancelled" });
  const finishes = events.filter((event) => event.type === "finish");
  expect(finishes).toHaveLength(1);
  expect(finishes[0]).toMatchObject({ type: "finish", reason: "cancelled" });
  expect(events.at(-1)).toBe(finishes[0]);

  const cancelledEvents = structuredClone(events);
  await delay(500);
  expect(events).toEqual(cancelledEvents);
  expectLocalOnly(api);
  await waitForDiscardedState(home);
  expect(await readNativeSessions(home.providerDataDir)).toHaveLength(0);
  expect(await listDirectory(join(home.providerDataDir, "sessions", "records"))).toHaveLength(0);
  expect(await listDirectory(join(home.providerDataDir, "scratch"))).toHaveLength(0);

  const cancelledAssistant = entry("cancelled-assistant-1", 2, "assistant", "CANCELLED_PARTIAL_OUTPUT_9D28", {
    status: "cancelled",
    origin: { provider: providerName, model: offlineModel, runId: "cancelled-run-1" },
  });
  const nextInput = entry("cancel-recovery-input-2", 3, "user", "CANCEL_RECOVERY_PROMPT_9D28");
  const recoveryEvents: InferenceStreamEvent[] = [];
  const recovered = await run(
    core,
    home,
    sessionId,
    [cancelledInput, cancelledAssistant, nextInput],
    nextInput,
    "cancelled-run-2",
    { onEvent: (event) => recoveryEvents.push(event) },
  );

  expect(recovered).toMatchObject({ reason: "stop", text: "CANCEL_RECOVERY_REPLY_9D28" });
  expect(api.requests).toHaveLength(2);
  const recoveredRequest = JSON.stringify(api.requests[1]?.body);
  expect(recoveredRequest).toContain("CANCELLED_FIRST_PROMPT_9D28");
  expect(recoveredRequest).toContain("CANCELLED_PARTIAL_OUTPUT_9D28");
  expect(recoveredRequest).toContain("CANCEL_RECOVERY_PROMPT_9D28");
  expect(recoveryEvents.filter((event) => event.type === "finish")).toHaveLength(1);
  expect(recoveryEvents.at(-1)).toMatchObject({ type: "finish", reason: "stop" });

  const nativeAfterRecovery = await readNativeSessions(home.providerDataDir);
  expect(nativeAfterRecovery).toHaveLength(1);
  expect(count(nativeAfterRecovery[0]!.userTexts.join("\n"), "CANCEL_RECOVERY_PROMPT_9D28")).toBe(1);
  expectLocalOnly(api);
}, 180_000);

async function start(api: LocalOpenAIApi): Promise<{
  home: WindlineHome;
  core: Awaited<ReturnType<typeof startCore>>;
}> {
  apis.push(api);
  const home = await createWindlineHome({
    config: offlineConfig(api.baseURL),
    installProbe: {},
  });
  homes.push(home);
  await grantAgentAndProviderPermissions(home.home, ["integration-probe"]);
  const core = await startCore({ home: home.home, log: () => {}, scopeCallTimeoutMs: 60_000 });
  cores.push(core);
  return { home, core };
}

async function run(
  core: Awaited<ReturnType<typeof startCore>>,
  home: WindlineHome,
  sessionId: string,
  entries: HandoffEntry[],
  input: HandoffEntry,
  runId: string,
  options: InferenceRunOptions = {},
): Promise<InferenceRunResult> {
  expect(core.providers("inference@1")).toContain(providerName);
  return await callProbeScope("inference@1", providerName, "run", {
    runId,
    model: offlineModel,
    workspaceDir: home.workspace,
    handoff: handoff(sessionId, entries, input.id, runId),
  } satisfies InferenceRunRequest, options) as InferenceRunResult;
}

function handoff(sessionId: string, entries: HandoffEntry[], inputId: string, runId: string): ContextHandoff {
  const previousEntry = entries.slice(0, -1).filter((item) => item.role === "assistant").at(-1);
  return {
    version: 1,
    sessionId,
    runId,
    target: { provider: providerName, model: offlineModel },
    ...(previousEntry ? {
      previous: {
        provider: previousEntry.origin?.provider ?? providerName,
        model: previousEntry.origin?.model ?? offlineModel,
        ...(previousEntry.origin?.runId ? { runId: previousEntry.origin.runId } : {}),
        lastEntryId: previousEntry.id,
        providerChanged: (previousEntry.origin?.provider ?? providerName) !== providerName,
        modelChanged: (previousEntry.origin?.provider ?? providerName) !== providerName ||
          (previousEntry.origin?.model ?? offlineModel) !== offlineModel,
      },
    } : {}),
    entries,
    input: { fromEntryId: inputId },
    tools: [],
    systemPromptHash: "offline-cancellation-system-prompt-v1",
  };
}

function entry(
  id: string,
  seq: number,
  role: InferenceMessageRole,
  text: string,
  options: {
    status?: HandoffEntry["status"];
    origin?: HandoffEntry["origin"];
  } = {},
): HandoffEntry {
  const kind = "message" as const;
  const parts = [{ type: "text" as const, text }];
  const status = options.status ?? "completed";
  const hashInput = { role, kind, status, untrusted: false, parts };
  return {
    id,
    seq,
    role,
    kind,
    status,
    parts,
    hash: createHash("sha256").update(canonicalJson(hashInput)).digest("hex"),
    ...(options.origin ? { origin: options.origin } : {}),
    createdAt: Date.now(),
  };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

async function waitForDiscardedState(home: WindlineHome): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const [scratch, records, sessions] = await Promise.all([
      listDirectory(join(home.providerDataDir, "scratch")),
      listDirectory(join(home.providerDataDir, "sessions", "records")),
      readNativeSessions(home.providerDataDir),
    ]);
    if (scratch.length === 0 && records.length === 0 && sessions.length === 0) return;
    await delay(25);
  }
  throw new Error("The cancelled run left scratch or ambiguous native session cache state behind.");
}

async function listDirectory(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return [];
    throw error;
  }
}

async function waitUntil(check: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(10);
  }
  throw new Error(message);
}

function expectLocalOnly(api: LocalOpenAIApi): void {
  for (const request of api.requests) {
    const target = new URL(request.url, api.baseURL);
    expect(target.hostname).toBe("127.0.0.1");
    expect(target.port).toBe(new URL(api.baseURL).port);
  }
}

function count(text: string, search: string): number {
  return text.split(search).length - 1;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

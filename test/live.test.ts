import { afterEach, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { startCore } from "@windline/core";
import {
  createWindlineHome,
  grantAgentAndProviderPermissions,
  liveModel,
  providerName,
  runCoreCli,
  type WindlineHome,
} from "./support/harness.js";
import { callProbeScope } from "./support/probe-state.js";
import { readNativeSessions } from "./support/native-database.js";

const liveEnabled = process.env.WINDLINE_OPENCODE_LIVE === "1";
const compactEnabled = liveEnabled && process.env.WINDLINE_OPENCODE_LIVE_COMPACT === "1";
const liveTest = liveEnabled ? it : it.skip;
const compactTest = compactEnabled ? it : it.skip;
const homes: WindlineHome[] = [];
const sdkStartTimeoutMs = 300_000;
const agentPermissions = [
  "agent.projects.read",
  "agent.projects.write",
  "agent.sessions.create",
  "agent.sessions.*",
];

afterEach(async () => {
  for (const home of homes.splice(0)) await home.dispose();
});

liveTest("recalls an exact nonce in a new Core CLI process on the same pinned OpenCode native session", async () => {
  const nonce = `live-recall-${randomBytes(20).toString("hex")}`;
  const firstInput = `Remember this exact token for my next turn: ${nonce}. Reply with only ACK.`;
  const secondInput = "Reply with only the exact token I asked you to remember.";
  const home = await startLiveHome();
  try {
    await expectLiveModelAvailable(home);
    const session = await createSession(home);

    const sent = await runCoreCli(home.env, [
      "plugin", "agent", "session", "send", session.id, firstInput, "--json",
    ], undefined, sdkStartTimeoutMs);
    expectCliSuccess(sent, "Live Agent session send");
    expect(parseJson<{ outcome: string; text: string }>(sent.stdout, "Live Agent session send"))
      .toMatchObject({ outcome: "completed", text: "ACK" });
    const afterSend = await oneNativeSession(home);
    expectPinnedLiveModel(afterSend);
    expect(afterSend.userTexts.filter((text) => text === firstInput)).toHaveLength(1);

    const resumed = await runCoreCli(home.env, [
      "plugin", "agent", "session", "resume", session.id, "--json",
    ], `${secondInput}\n`, sdkStartTimeoutMs);
    expectCliSuccess(resumed, "Live Agent session resume");
    const turns = parseJsonLines<Array<{ outcome: string; text: string }>>(resumed.stdout, "Live Agent session resume");
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ outcome: "completed", text: nonce });

    const afterResume = await oneNativeSession(home);
    expect(afterResume.id).toBe(afterSend.id);
    expect(afterResume.databasePath).toBe(afterSend.databasePath);
    expectPinnedLiveModel(afterResume);
    expect(afterResume.userTexts.filter((text) => text === firstInput)).toHaveLength(1);
    expect(afterResume.userTexts.filter((text) => text === secondInput)).toHaveLength(1);
    expect(afterResume.id).toMatch(/^ses_[A-Za-z0-9]+$/);
  } finally {
    await home.dispose();
    homes.splice(homes.indexOf(home), 1);
  }
}, 720_000);

liveTest("executes only the Windline tool with the pinned OpenCode free model", async () => {
  const toolOutput = `live-tool-${randomBytes(20).toString("hex")}`;
  const input = "Call the Windline lookup_nonce tool exactly once and reply with only the exact text it returns.";
  const home = await startLiveHome({ installTools: { result: toolOutput } });
  try {
    await expectLiveModelAvailable(home);
    const session = await createSession(home);
    const sent = await runCoreCli(home.env, [
      "plugin", "agent", "session", "send", session.id, input, "--json",
    ], undefined, sdkStartTimeoutMs);
    expectCliSuccess(sent, "Live Windline tool session send");
    const turn = parseJson<{ outcome: string; text: string }>(sent.stdout, "Live Windline tool session send");
    expect(turn).toMatchObject({ outcome: "completed", text: toolOutput });

    const native = await oneNativeSession(home);
    expectPinnedLiveModel(native);
    expect(native.userTexts.filter((text) => text === input)).toHaveLength(1);
    expect(native.toolParts).toHaveLength(1);
    expect(native.toolParts[0]).toMatchObject({ name: "windline_lookup_nonce_001" });

    if (!home.toolLogPath) throw new Error("The isolated Windline tool log path was not created.");
    let toolLog: string;
    try {
      toolLog = await readFile(home.toolLogPath, "utf8");
    } catch {
      throw new Error("OpenCode did not invoke the Windline tool; its isolated call log is empty.");
    }
    const calls = toolLog.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      caller: "plugin:windline-agent",
      name: "lookup_nonce",
      result: { content: [{ type: "text", text: toolOutput }] },
    });
    expect(JSON.stringify(native.toolParts)).not.toMatch(/\b(?:shell|read|edit|bash|write)\b/i);
  } finally {
    await home.dispose();
    homes.splice(homes.indexOf(home), 1);
  }
}, 720_000);

compactTest("compacts the live native session, reports its summary, and keeps warm nonce recall", async () => {
  const nonce = `live-compact-recall-${randomBytes(20).toString("hex")}`;
  const firstInput = `Remember this exact token: ${nonce}. Reply with only ACK.`;
  const secondInput = "Reply with only READY.";
  const thirdInput = "After the compaction, reply with only the exact token I asked you to remember.";
  const home = await startLiveHome({ installProbe: {} });
  let core: Awaited<ReturnType<typeof startCore>> | undefined;
  try {
    await expectLiveModelAvailable(home);
    const session = await createSession(home);
    const sent = await runCoreCli(home.env, [
      "plugin", "agent", "session", "send", session.id, firstInput, "--json",
    ], undefined, sdkStartTimeoutMs);
    expectCliSuccess(sent, "Live compaction setup send");
    expect(parseJson<{ text: string }>(sent.stdout, "Live compaction setup send").text).toBe("ACK");

    const second = await runCoreCli(home.env, [
      "plugin", "agent", "session", "resume", session.id, "--json",
    ], `${secondInput}\n`, sdkStartTimeoutMs);
    expectCliSuccess(second, "Live compaction setup resume");
    expect(parseJsonLines<Array<{ text: string }>>(second.stdout, "Live compaction setup resume")[0]?.text).toBe("READY");
    const beforeCompact = await oneNativeSession(home);
    expectPinnedLiveModel(beforeCompact);

    core = await startCore({ home: home.home, log: () => {}, scopeCallTimeoutMs: sdkStartTimeoutMs });
    const token = core.tokens.mint({ userId: "root" }).token;
    const delegation = core.tokens.signDelegation({
      token,
      plugin: "windline-agent",
      permissions: agentPermissions,
    }).delegation;
    const compacted = await callProbeScope("agent@1", "windline-agent", "compactSession", session.id, {
      delegation,
      model: { provider: providerName, model: liveModel },
    }) as { owner: string; provider?: string; summary?: string | null; coversThroughMessageId: string };
    expect(compacted).toMatchObject({ owner: "harness", provider: providerName });
    expect(typeof compacted.summary).toBe("string");
    expect(compacted.summary!.trim().length).toBeGreaterThan(0);
    expect(compacted.coversThroughMessageId).toBeTruthy();
    await core.stop();
    core = undefined;

    const afterCompact = await oneNativeSession(home);
    expect(afterCompact.id).toBe(beforeCompact.id);
    expect(afterCompact.databasePath).toBe(beforeCompact.databasePath);
    expectPinnedLiveModel(afterCompact);

    const continued = await runCoreCli(home.env, [
      "plugin", "agent", "session", "resume", session.id, "--json",
    ], `${thirdInput}\n`, sdkStartTimeoutMs);
    expectCliSuccess(continued, "Live post-compaction resume");
    const turns = parseJsonLines<Array<{ outcome: string; text: string }>>(continued.stdout, "Live post-compaction resume");
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ outcome: "completed", text: nonce });

    const afterContinuation = await oneNativeSession(home);
    expect(afterContinuation.id).toBe(beforeCompact.id);
    expect(afterContinuation.databasePath).toBe(beforeCompact.databasePath);
    expectPinnedLiveModel(afterContinuation);
    expect(afterContinuation.userTexts.filter((text) => text === firstInput)).toHaveLength(1);
    expect(afterContinuation.userTexts.filter((text) => text === secondInput)).toHaveLength(1);
    expect(afterContinuation.userTexts.filter((text) => text === thirdInput)).toHaveLength(1);
  } finally {
    await core?.stop();
    await home.dispose();
    homes.splice(homes.indexOf(home), 1);
  }
}, 1_200_000);

async function startLiveHome(options: { installProbe?: {}; installTools?: { result: string } } = {}): Promise<WindlineHome> {
  const home = await createWindlineHome({ installAgent: true, ...options });
  homes.push(home);
  await grantAgentAndProviderPermissions(home.home, options.installProbe ? ["integration-probe"] : []);
  return home;
}

async function expectLiveModelAvailable(home: WindlineHome): Promise<void> {
  const result = await runCoreCli(home.env, ["plugin", "opencode", "models", "--json"], undefined, sdkStartTimeoutMs);
  expectCliSuccess(result, "Live OpenCode model catalog");
  const models = parseJson<Array<{ id: string }>>(result.stdout, "Live OpenCode model catalog");
  const ids = models.map(({ id }) => id);
  if (!ids.includes(liveModel)) {
    throw new Error(`Live test requires exactly ${liveModel}; the available OpenCode models were: ${ids.join(", ") || "none"}. No fallback model will be selected.`);
  }
}

async function createSession(home: WindlineHome): Promise<{ id: string }> {
  const projectResult = await runCoreCli(home.env, [
    "plugin", "agent", "project", "create",
    "--name", "OpenCode live fixture",
    "--workspace", home.workspace,
    "--provider", providerName,
    "--model", liveModel,
    "--json",
  ]);
  expectCliSuccess(projectResult, "Live Agent project creation");
  const project = parseJson<{ id: string }>(projectResult.stdout, "Live Agent project creation");
  const sessionResult = await runCoreCli(home.env, [
    "plugin", "agent", "session", "create",
    "--project", project.id,
    "--provider", providerName,
    "--model", liveModel,
    "--json",
  ]);
  expectCliSuccess(sessionResult, "Live Agent session creation");
  return parseJson<{ id: string }>(sessionResult.stdout, "Live Agent session creation");
}

async function oneNativeSession(home: WindlineHome) {
  const sessions = await readNativeSessions(home.providerDataDir);
  expect(sessions).toHaveLength(1);
  return sessions[0]!;
}

function expectPinnedLiveModel(session: { model: unknown }): void {
  expect(session.model).toMatchObject({ providerID: "opencode", id: "deepseek-v4.1-flash-free" });
}

function expectCliSuccess(result: { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; timedOut: boolean }, label: string): void {
  if (result.timedOut) throw new Error(`${label} timed out.\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  if (result.code !== 0 || result.signal !== null) {
    throw new Error(`${label} failed (exit ${result.code ?? "unknown"}, signal ${result.signal ?? "none"}).\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  }
}

function parseJson<T>(text: string, label: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${label} did not return valid JSON: ${text}`);
  }
}

function parseJsonLines<T extends unknown[]>(text: string, label: string): T {
  try {
    return text.trim().split("\n").map((line) => JSON.parse(line)) as T;
  } catch {
    throw new Error(`${label} did not return valid JSON lines: ${text}`);
  }
}

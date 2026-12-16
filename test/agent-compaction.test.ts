import { afterEach, expect, it } from "bun:test";
import { startCore } from "@windline/core";
import { createLocalOpenAIApi, requestToolNames } from "./fixtures/openai-api.js";
import {
  createWindlineHome,
  grantAgentAndProviderPermissions,
  liveModel,
  providerName,
  type WindlineHome,
} from "./support/harness.js";
import { callProbeScope } from "./support/probe-state.js";
import { readNativeSessions } from "./support/native-database.js";

const homes: WindlineHome[] = [];
const apis: Array<Awaited<ReturnType<typeof createLocalOpenAIApi>>> = [];

afterEach(async () => {
  for (const api of apis.splice(0)) await api.close();
  for (const home of homes.splice(0)) await home.dispose();
});

it("manually compacts and resumes the same pinned OpenCode session through Agent", async () => {
  const continuityFact = "OPENCODE_COMPACTION_FACT_7F3A";
  const summary = [
    "## Objective",
    `Keep the continuity fact ${continuityFact} available after compaction.`,
    "## Requirements",
    "Resume the same native session and retain its summary.",
  ].join("\n");
  let resumedWithSummary = false;
  const api = await createLocalOpenAIApi((request, index) => {
    if (index === 1) return { type: "text", text: summary };
    if (index === 2) resumedWithSummary = JSON.stringify(request.body).includes(continuityFact);
    return { type: "text", text: index === 0 ? "SEEDED_ACK" : "RESUMED_ACK" };
  });
  apis.push(api);

  const config = [
    `[${providerName}.providers.opencode]`,
    'apiKey = "windline-offline-fixture-key"',
    `baseURL = ${JSON.stringify(api.baseURL)}`,
    "",
  ].join("\n");
  const home = await createWindlineHome({ config, installAgent: true, installProbe: {} });
  homes.push(home);
  await grantAgentAndProviderPermissions(home.home);

  const core = await startCore({ home: home.home, log: () => {}, scopeCallTimeoutMs: 120_000 });
  try {
    const agentPermissions = [
      "agent.projects.read",
      "agent.projects.write",
      "agent.sessions.create",
      "agent.sessions.*",
      "inference.models.read",
      "inference.run",
      `inference.providers.${providerName}.run`,
    ];
    const token = core.tokens.mint({ userId: "root" }).token;
    const delegation = core.tokens.signDelegation({ token, plugin: "windline-agent", permissions: agentPermissions }).delegation;
    const model = { provider: providerName, model: liveModel, effort: "medium" as const };
    const project = await callProbeScope("agent@1", "windline-agent", "createProject", {
      name: "OpenCode manual compaction fixture",
      workspaceDir: home.workspace,
      defaultModel: model,
      delegation,
    }) as { id: string };
    const session = await callProbeScope("agent@1", "windline-agent", "createSession", {
      projectId: project.id,
      model,
      delegation,
    }) as { id: string };

    const firstInput = `Remember ${continuityFact}. Reply with only SEEDED_ACK.`;
    const first = await callProbeScope("agent@1", "windline-agent", "sendMessage", {
      sessionId: session.id,
      parts: [{ type: "text", text: firstInput }],
      delegation,
    }) as { runId: string };
    expect(await waitForRun(first.runId, delegation)).toMatchObject({
      status: "completed",
      outcome: "completed",
      effortUsed: "high",
    });

    const beforeMessages = await callProbeScope("agent@1", "windline-agent", "getSessionMessages", session.id, {
      delegation,
    }) as Array<{ id: string; kind: string }>;
    const bookmarkCandidates = new Set(beforeMessages.map(({ id }) => id));
    expect(bookmarkCandidates.size).toBeGreaterThan(1);

    const beforeCompact = await oneNativeSession(home);
    expect(beforeCompact.model).toMatchObject({
      providerID: "opencode",
      id: "deepseek-v4.1-flash-free",
      variant: "high",
    });

    const compacted = await callProbeScope("agent@1", "windline-agent", "compactSession", session.id, {
      delegation,
      model,
    }) as { owner: string; provider?: string; summary?: string | null; coversThroughMessageId: string };
    expect(compacted).toMatchObject({ owner: "harness", provider: providerName, summary });
    expect(compacted.coversThroughMessageId).toBeTruthy();
    expect(bookmarkCandidates.has(compacted.coversThroughMessageId)).toBe(true);

    const afterCompactMessages = await callProbeScope("agent@1", "windline-agent", "getSessionMessages", session.id, {
      delegation,
    }) as Array<{ id: string; kind: string; parts: Array<Record<string, unknown>> }>;
    const marker = afterCompactMessages.flatMap(({ parts }) => parts).find((part) => part.type === "compaction");
    expect(marker).toMatchObject({
      type: "compaction",
      owner: "harness",
      provider: providerName,
      summary,
      coversThroughMessageId: compacted.coversThroughMessageId,
    });

    const afterCompact = await oneNativeSession(home);
    expect(afterCompact.id).toBe(beforeCompact.id);
    expect(afterCompact.databasePath).toBe(beforeCompact.databasePath);

    const resumed = await callProbeScope("agent@1", "windline-agent", "sendMessage", {
      sessionId: session.id,
      parts: [{ type: "text", text: "Continue after compaction. Reply with only RESUMED_ACK." }],
      delegation,
    }) as { runId: string };
    expect(await waitForRun(resumed.runId, delegation)).toMatchObject({
      status: "completed",
      outcome: "completed",
      effortUsed: "high",
    });

    const afterResume = await oneNativeSession(home);
    expect(afterResume.id).toBe(beforeCompact.id);
    expect(afterResume.databasePath).toBe(beforeCompact.databasePath);
    expect(afterResume.model).toMatchObject({ providerID: "opencode", id: "deepseek-v4.1-flash-free", variant: "high" });
    expect(afterResume.userTexts).toEqual([
      firstInput,
      "Continue after compaction. Reply with only RESUMED_ACK.",
    ]);

    expect(api.requests).toHaveLength(3);
    expect(api.requests.every((request) => request.body.model === "deepseek-v4.1-flash-free")).toBe(true);
    expect(api.requests.every((request) => requestToolNames(request).length === 0)).toBe(true);
    expect(api.requests.every((request) => {
      const destination = new URL(request.url, api.baseURL);
      return destination.hostname === "127.0.0.1" && destination.port === new URL(api.baseURL).port &&
        destination.pathname === "/v1/chat/completions";
    })).toBe(true);
    expect(api.requests[0]!.body.reasoning_effort).toBe("high");
    expect(api.requests[2]!.body.reasoning_effort).toBe("high");
    expect(resumedWithSummary).toBe(true);
  } finally {
    await core.stop();
  }
}, 360_000);

async function oneNativeSession(home: WindlineHome) {
  const sessions = await readNativeSessions(home.providerDataDir);
  expect(sessions).toHaveLength(1);
  return sessions[0]!;
}

async function waitForRun(runId: string, delegation: string): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const value = await callProbeScope("agent@1", "windline-agent", "getRun", runId, { delegation });
    if (isRecord(value) && ["completed", "failed", "cancelled"].includes(String(value.status))) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("The offline OpenCode Agent run did not settle within 120 seconds.");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

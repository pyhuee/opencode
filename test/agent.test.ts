import { afterEach, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { startCore } from "@windline/core";
import { createLocalOpenAIApi, requestText, requestToolNames, requestToolOutputs } from "./fixtures/openai-api.js";
import {
  createWindlineHome,
  grantAgentAndProviderPermissions,
  offlineConfig,
  offlineModel,
  providerName,
  type WindlineHome,
} from "./support/harness.js";
import type { AgentInteractionEvent } from "@windline/sdk";
import { callProbeScope, clearProbeEvents, probeEvents } from "./support/probe-state.js";

const homes: WindlineHome[] = [];
const apis: Array<Awaited<ReturnType<typeof createLocalOpenAIApi>>> = [];

afterEach(async () => {
  clearProbeEvents();
  for (const api of apis.splice(0)) await api.close();
  for (const home of homes.splice(0)) await home.dispose();
});

it("runs an Agent turn through Core tools@1 and pairs one Windline tool call with its exact result", async () => {
  const toolOutput = `offline-tool-output-${randomBytes(16).toString("hex")}`;
  const api = await createLocalOpenAIApi((request, index) => {
    if (index === 0) {
      const names = requestToolNames(request).filter(name => name.startsWith("windline_"));
      if (names.length !== 1 || names[0] !== "windline_lookup_nonce_001") {
        throw new Error(`Expected only the mediated Windline tool, received: ${names.join(", ") || "no tools"}.`);
      }
      const toolName = names[0]!;
      return { type: "tool", name: toolName, input: {} };
    }
    const outputs = requestToolOutputs(request);
    if (!outputs.includes(toolOutput)) throw new Error("The second loopback request omitted the tool result.");
    return { type: "text", text: toolOutput };
  });
  apis.push(api);
  const home = await createWindlineHome({
    config: offlineConfig(api.baseURL),
    installAgent: true,
    installTools: { result: toolOutput },
    installProbe: {},
  });
  homes.push(home);
  await grantAgentAndProviderPermissions(home.home);
  const core = await startCore({ home: home.home, log: () => {}, scopeCallTimeoutMs: 20_000 });
  try {
    expect(core.providers("agent@1")).toContain("windline-agent");
    expect(core.providers("inference@1")).toContain(providerName);
    expect(core.providers("tools@1")).toContain("windline-test-tools");

    const owner = core.permissions.createUser("offline-agent-test-owner");
    const agentPermissions = [
      "agent.projects.write",
      "agent.sessions.create",
      "agent.sessions.*",
      "inference.run",
      `inference.providers.${providerName}.run`,
    ];
    for (const permission of agentPermissions) {
      core.permissions.grantUserPermission(owner.id, permission);
    }
    const token = core.tokens.mint({ userId: owner.id }).token;
    const delegation = core.tokens.signDelegation({
      token,
      plugin: "windline-agent",
      permissions: agentPermissions,
    }).delegation;
    const model = { provider: providerName, model: offlineModel };
    const project = await callProbeScope("agent@1", "windline-agent", "createProject", {
      name: "OpenCode offline tool fixture",
      workspaceDir: home.workspace,
      defaultModel: model,
      delegation,
    }) as { id: string };
    const session = await callProbeScope("agent@1", "windline-agent", "createSession", {
      projectId: project.id,
      model,
      delegation,
    }) as { id: string };
    const userPrompt = "Call the Windline lookup_nonce tool and reply with only the value it returns.";
    const submitted = await callProbeScope("agent@1", "windline-agent", "sendMessage", {
      sessionId: session.id,
      parts: [{ type: "text", text: userPrompt }],
      delegation,
    }) as { runId: string };
    const approval = await waitForApproval(submitted.runId);
    expect(approval.kind).toBe("approval");
    expect(approval.prompt).toContain("windline-test-tools/lookup_nonce");
    expect(await callProbeScope("agent@1", "windline-agent", "respondToInteraction", approval.interactionId, {
      sessionId: session.id, runId: submitted.runId, operationRef: approval.operationRef, delegation, approved: true,
    })).toEqual({ accepted: true });
    const run = await waitForRun(submitted.runId, delegation);
    expect(run).toMatchObject({ status: "completed", outcome: "completed" });
    expect(api.requests).toHaveLength(2);
    expect(new URL(api.requests[0]!.url, api.baseURL).hostname).toBe("127.0.0.1");
    expect(requestToolNames(api.requests[0]!)).toContain("windline_lookup_nonce_001");
    expect(requestToolNames(api.requests[1]!)).toContain("windline_lookup_nonce_001");
    expect(requestText(api.requests[0]!)).not.toContain(toolOutput);
    expect(requestToolOutputs(api.requests[1]!)).toEqual([toolOutput]);

    const messages = await callProbeScope("agent@1", "windline-agent", "getSessionMessages", session.id, {
      delegation,
    }) as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    const calls = messages.flatMap(({ parts }) => parts).filter((part) => part.type === "tool_call");
    const results = messages.flatMap(({ parts }) => parts).filter((part) => part.type === "tool_result");
    expect(calls).toHaveLength(1);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      type: "tool_result",
      callId: calls[0]!.callId,
      name: "lookup_nonce",
      content: [{ type: "text", text: toolOutput }],
    });
    expect(calls[0]).toMatchObject({
      type: "tool_call",
      provider: "windline-test-tools",
      mediation: "windline",
      name: "lookup_nonce",
    });
    expect(JSON.stringify(messages.filter(({ role }) => role === "user"))).not.toContain(toolOutput);

    if (!home.toolLogPath) throw new Error("The isolated Windline tool log path was not created.");
    const invocations = (await readFile(home.toolLogPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(invocations).toHaveLength(1);
    expect(invocations[0]).toMatchObject({
      caller: "plugin:windline-agent",
      name: "lookup_nonce",
      result: { content: [{ type: "text", text: toolOutput }] },
    });
    expect(typeof invocations[0]!.callId).toBe("string");
  } finally {
    await core.stop();
  }
}, 180_000);

async function waitForRun(runId: string, delegation: string): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const value = await callProbeScope("agent@1", "windline-agent", "getRun", runId, { delegation });
    if (isRecord(value) && ["completed", "failed", "cancelled"].includes(String(value.status))) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("The offline Agent run did not settle within 90 seconds.");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function waitForApproval(runId: string): Promise<AgentInteractionEvent> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    for (const { event, end } of probeEvents()) {
      if (event !== "AgentInteraction") continue;
      const approval = (end as { envelope: { data: AgentInteractionEvent } }).envelope.data;
      if (approval.runId === runId) return approval;
    }
    await Bun.sleep(25);
  }
  throw new Error("Agent did not request approval for the tool call.");
}

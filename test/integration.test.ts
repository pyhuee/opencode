import { afterEach, describe, expect, it } from "bun:test";
import { startCore } from "@windline/core";
import { configPermissions, type InferenceStreamEvent } from "@windline/sdk";
import { createLocalOpenAIApi, requestToolNames, requestToolOutputs } from "./fixtures/openai-api.js";
import {
  createWindlineHome,
  grantAgentAndProviderPermissions,
  offlineConfig,
  offlineModel,
  providerName,
  type WindlineHome,
} from "./support/harness.js";
import { callProbeScope, clearProbeEvents, describeProbeConfig, patchProbeConfig, probeEvents } from "./support/probe-state.js";

const homes: WindlineHome[] = [];
const apis: Array<Awaited<ReturnType<typeof createLocalOpenAIApi>>> = [];

afterEach(async () => {
  for (const api of apis.splice(0)) await api.close();
  for (const home of homes.splice(0)) await home.dispose();
  clearProbeEvents();
});

async function start(options: { denyRunStart?: boolean; response?: "success" | "rate-limit"; grantProbe?: boolean } = {}) {
  const api = await createLocalOpenAIApi(() => options.response === "rate-limit"
    ? { type: "error", status: 429, code: "provider.free-limit", message: "private fixture quota detail" }
    : { type: "text", text: "OFFLINE_SCOPE_REPLY_64d7" });
  apis.push(api);
  const home = await createWindlineHome({
    config: offlineConfig(api.baseURL),
    installProbe: { denyRunStart: options.denyRunStart },
  });
  homes.push(home);
  if (options.grantProbe !== false) await grantAgentAndProviderPermissions(home.home, ["integration-probe"]);
  const core = await startCore({ home: home.home, log: () => {}, scopeCallTimeoutMs: 10_000 });
  return { api, home, core };
}

function oneShot(text: string) {
  return {
    model: offlineModel,
    messages: [{ id: "integration-user-input", role: "user", parts: [{ type: "text", text }] }],
  };
}

describe("windline-opencode through Core scopes", () => {
  it("applies committed config edits to later runs without returning credentials", async () => {
    const { api, core } = await start();
    try {
      const probeUser = core.permissions.resolvePrincipal("plugin:integration-probe");
      if (!probeUser) throw new Error("Integration probe has no permission principal.");
      for (const user of [probeUser, "root"]) {
        core.permissions.grantUserPermission(user, configPermissions.read(providerName));
        core.permissions.grantUserPermission(user, configPermissions.write(providerName));
      }

      const token = core.getRootCliToken();
      const initial = await describeProbeConfig(token, providerName);
      expect(JSON.stringify(initial)).not.toContain("windline-offline-fixture-key");
      expect(Object.keys(initial.schema.properties ?? {})).not.toContain("providers");

      const paused = await patchProbeConfig(token, providerName, initial.revision, {
        acceptInferenceRuns: false,
        importedProviders: {
          custom: {
            npm: "@ai-sdk/openai-compatible",
            name: "Custom fixture",
            options: { baseURL: "https://api.example.test/v1" },
            models: { "custom-model": { name: "Custom Model" } },
          },
        },
      });
      expect(paused.values.acceptInferenceRuns).toBe(false);
      expect(paused.values.importedProviders).toMatchObject({ custom: { name: "Custom fixture" } });
      expect(JSON.stringify(paused)).not.toContain("windline-offline-fixture-key");
      const rejected = await callProbeScope("inference@1", providerName, "run", oneShot("Config gate fixture.")) as {
        reason: string;
        error?: { code?: string };
      };
      expect(rejected).toMatchObject({ reason: "error", error: { code: "provider_unavailable" } });
      expect(api.requests).toHaveLength(0);

      const resumed = await patchProbeConfig(token, providerName, paused.revision, { acceptInferenceRuns: true });
      expect(resumed.values.acceptInferenceRuns).toBe(true);
      const result = await callProbeScope("inference@1", providerName, "run", oneShot("Config reload fixture.")) as Record<string, unknown>;
      expect(result).toMatchObject({ reason: "stop", text: "OFFLINE_SCOPE_REPLY_64d7" });
      expect(api.requests).toHaveLength(1);
    } finally {
      await core.stop();
    }
  }, 90_000);

  it("loads as an inference provider and keeps RunStart events metadata-only", async () => {
    const { api, home, core } = await start();
    try {
      expect(core.providers("inference@1")).toContain(providerName);
      const capabilities = await callProbeScope("inference@1", providerName, "getCapabilities") as Record<string, unknown>;
      expect(capabilities).toMatchObject({
        provider: providerName,
        supportsTools: true,
        supportsStreaming: true,
        nativeToolsDisabled: true,
        unmediatedNativeTools: [],
        supportsNativeCompaction: true,
      });
      const models = await callProbeScope("inference@1", providerName, "listModels") as Array<{ id: string }>;
      expect(models.map(({ id }) => id)).toContain(offlineModel);
      expect(api.requests).toHaveLength(0);

      clearProbeEvents();
      const result = await callProbeScope("inference@1", providerName, "run", {
        ...oneShot("Private input sent only to the loopback fixture."),
        runId: "integration-run-start",
      }) as Record<string, unknown>;
      expect(result).toMatchObject({ reason: "stop", text: "OFFLINE_SCOPE_REPLY_64d7" });
      expect(api.requests).toHaveLength(1);
      const destination = new URL(api.requests[0]!.url, api.baseURL);
      expect(destination.hostname).toBe("127.0.0.1");
      expect(destination.port).toBe(new URL(api.baseURL).port);

      const runEnd = probeEvents().find(({ event }) => event === "RunStart")?.end as Record<string, unknown> | undefined;
      expect(runEnd?.cancelled).toBe(false);
      expect(runEnd?.result).toMatchObject({ reason: "stop" });
      expect(JSON.stringify(runEnd)).not.toContain("Private input sent only");
      expect(JSON.stringify(runEnd)).not.toContain("OFFLINE_SCOPE_REPLY_64d7");
      expect(JSON.stringify(runEnd)).not.toContain("windline-offline-fixture-key");
      expect(home.providerDataDir).toContain("windline-opencode");
    } finally {
      await core.stop();
    }
  }, 90_000);

  it("rejects calls without provider permissions before opening the OpenCode worker", async () => {
    const { api, core } = await start({ grantProbe: false });
    try {
      await expect(callProbeScope("inference@1", providerName, "getCapabilities")).rejects.toMatchObject({
        code: "permission_denied",
      });
      await expect(callProbeScope("inference@1", providerName, "listModels")).rejects.toMatchObject({
        code: "permission_denied",
      });
      expect(api.requests).toHaveLength(0);
    } finally {
      await core.stop();
    }
  }, 90_000);

  it("honors a Core RunStart denial and never contacts the loopback model", async () => {
    const { api, core } = await start({ denyRunStart: true });
    try {
      const outcome = await callProbeScope("inference@1", providerName, "run", {
        ...oneShot("This prompt must be denied before inference."),
        runId: "integration-denied-run",
      }).then((value) => value, (error: unknown) => error);
      expect(JSON.stringify(outcome)).toMatch(/permission_denied|denied/i);
      expect(api.requests).toHaveLength(0);
      expect(probeEvents().find(({ event }) => event === "RunStart")?.end).toMatchObject({ cancelled: true });
    } finally {
      await core.stop();
    }
  }, 90_000);

  it("maps loopback provider quota failures without publishing private error text", async () => {
    const { api, core } = await start({ response: "rate-limit" });
    try {
      const outcome = await callProbeScope("inference@1", providerName, "run", {
        ...oneShot("Ask for one deterministic offline response."),
        runId: "integration-rate-limit",
      }).then((value) => value, (error: unknown) => error);
      expect(api.requests).toHaveLength(1);
      expect(JSON.stringify(outcome)).toContain("rate_limit");
      expect(JSON.stringify(outcome)).not.toContain("private fixture quota detail");
      const end = probeEvents().find(({ event }) => event === "RunStart")?.end;
      expect(JSON.stringify(end)).toContain("rate_limit");
      expect(JSON.stringify(end)).not.toContain("private fixture quota detail");
    } finally {
      await core.stop();
    }
  }, 90_000);

  it("unloads cleanly and removes the provider from Core's active registry", async () => {
    const { core } = await start();
    try {
      expect(core.providers("inference@1")).toContain(providerName);
      await core.unload(providerName, "Integration test completed.");
      expect(core.providers("inference@1")).not.toContain(providerName);
      expect(probeEvents().some(({ event, end }) => event === "PluginUnloaded" &&
        JSON.stringify(end).includes(providerName))).toBe(true);
    } finally {
      await core.stop();
    }
  }, 90_000);
});

it("gates discovered OpenCode tools and routes question forms to the caller", async () => {
  const api = await createLocalOpenAIApi((_request, index) => {
    if (index === 0) return { type: "tool", name: "patch", input: {
      patchText: "*** Begin Patch\n*** Add File: approved.txt\n+approved content\n*** End Patch",
    } };
    if (index === 1) return { type: "tool", name: "read", input: { path: "approved.txt" } };
    if (index === 2) return { type: "tool", name: "question", input: { questions: [{
      header: "Fruit", question: "Which fruit?", options: [
        { label: "Pear", description: "Green" }, { label: "Apple", description: "Red" },
      ],
    }] } };

    return { type: "text", text: "done" };
  });
  apis.push(api);
  const home = await createWindlineHome({
    config: `[windline-opencode]\nallowNativeTools = true\n${offlineConfig(api.baseURL)}`,
    installProbe: {},
  });
  homes.push(home);
  await grantAgentAndProviderPermissions(home.home, ["integration-probe"]);
  const core = await startCore({ home: home.home, log: () => {} });
  try {
    core.permissions.grantUserPermission("windline-opencode-integration-probe", "inference.native_tools.use");
    const approvals: Array<{ toolName: string; nativeTool: string }> = [];
    const questions: string[] = [];
    const capabilities = await callProbeScope("inference@1", providerName, "getCapabilities") as {
      unmediatedNativeTools: Array<{ name: string }>;
    };
    expect(capabilities.unmediatedNativeTools.map((tool) => tool.name)).toEqual(expect.arrayContaining([
      "question", "patch", "read", "shell",
    ]));
    const result = await callProbeScope("inference@1", providerName, "run", {
      ...oneShot("Write and read a file."), allowNativeTools: true,
    }, {
      requestApproval: async ({ metadata }: { metadata: { toolName: string; nativeTool: string } }) => {
        approvals.push({ toolName: metadata.toolName, nativeTool: metadata.nativeTool });
        return true;
      },
      requestUserInput: async ({ prompt }: { prompt: string }) => {
        questions.push(prompt);
        return "Pear";
      },
    });
    expect(result).toMatchObject({ reason: "stop", text: "done" });
    expect(requestToolNames(api.requests[0]!)).toContain("patch");
    expect(requestToolNames(api.requests[0]!)).toContain("question");
    expect(approvals).toEqual([
      { toolName: "patch", nativeTool: "patch" },
      { toolName: "read", nativeTool: "read" },
      { toolName: "question", nativeTool: "question" },

    ]);

    expect(questions).toEqual(["Which fruit?"]);
    expect(requestToolOutputs(api.requests[3]!).join(" ")).toContain("Pear");
    expect(requestToolOutputs(api.requests[2]!).join(" ")).toContain("approved content");
  } finally {
    await core.stop();
  }
}, 90_000);

it("filters built-ins and waits for the host decision before executing OpenCode tools", async () => {
  const api = await createLocalOpenAIApi((_request, index) => {
    if (index === 1) return { type: "tool", name: "read", input: { path: "denied.txt" } };
    if (index === 0) return { type: "tool", name: "read", input: { path: "accepted.txt" } };
    return { type: "text", text: "done" };
  });
  apis.push(api);
  const home = await createWindlineHome({
    config: `[windline-opencode]
allowNativeTools = true
disabledTools = ["shell", "write", "edit", "patch", "question", "opencode_worktree_create", "subagent"]
${offlineConfig(api.baseURL)}`,
    installProbe: {},
  });
  homes.push(home);
  await grantAgentAndProviderPermissions(home.home, ["integration-probe"]);
  const core = await startCore({ home: home.home, log: () => {} });
  try {
    core.permissions.grantUserPermission("windline-opencode-integration-probe", "inference.native_tools.use");
    const prompts: string[] = [];
    const events: InferenceStreamEvent[] = [];
    const result = await callProbeScope("inference@1", providerName, "run", {
      ...oneShot("Read the files."), allowNativeTools: true,
    }, {
      onEvent: (event: InferenceStreamEvent) => events.push(event),
      requestApproval: async ({ prompt }: { prompt: string }) => {
        prompts.push(prompt);
        return prompt.includes("accepted.txt");
      },
    });
    // Rejecting a permission interrupts the ACP turn.
    expect(result).toMatchObject({ reason: "cancelled" });
    const names = requestToolNames(api.requests[0]!);
    expect(names).toContain("read");
    expect(names).not.toContain("shell");
    expect(names).not.toContain("write");
    expect(names).not.toContain("question");
    expect(names).not.toContain("subagent");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("denied.txt");
    expect(api.requests).toHaveLength(2);
    expect(requestToolOutputs(api.requests[1]!).join(" ")).toContain("accepted.txt");
    const starts = events.filter((event) => event.type === "tool_call_start");
    const ends = events.filter((event) => event.type === "tool_call_end");
    expect(ends.map((event) => event.callId)).toEqual(starts.map((event) => event.callId));
  } finally {
    await core.stop();
  }
}, 90_000);

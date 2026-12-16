import { afterEach, describe, expect, it } from "bun:test";
import { startCore } from "@windline/core";
import { createLocalOpenAIApi } from "./fixtures/openai-api.js";
import {
  createWindlineHome,
  grantAgentAndProviderPermissions,
  offlineConfig,
  offlineModel,
  providerName,
  type WindlineHome,
} from "./support/harness.js";
import { callProbeScope, clearProbeEvents, probeEvents } from "./support/probe-state.js";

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

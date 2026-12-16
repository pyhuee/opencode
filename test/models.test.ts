import { describe, expect, it } from "bun:test";
import type { ModelInfo } from "@windline/sdk";
import type { OpenCode } from "@opencode/sdk";
import type { Auth } from "../src/protocol.js";
import { discover, providerConfig, selectModel } from "../src/models.js";

function catalogModel(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    providerID: "openai",
    id: "org/model-a",
    modelID: "upstream-model-a",
    name: "Model A",
    type: "chat",
    enabled: true,
    limit: { context: 128_000, output: 8_000 },
    capabilities: { tools: true, input: ["text", "image/png"], output: ["text"] },
    variants: [
      { id: "low", settings: { reasoningEffort: "low" } },
      { id: "hard-thinking", settings: { reasoningEffort: "high" } },
      { id: "none", settings: { reasoningEffort: "none" } },
      { id: "max" },
    ],
    settings: { apiKey: "must-not-leak-catalog-setting" },
    ...overrides,
  };
}

function fakeClient(models: Record<string, unknown>[], options: {
  pluginResults?: Array<{ data: unknown[] }>;
  modelError?: unknown;
} = {}): { oc: OpenCode.Interface; calls: string[] } {
  const calls: string[] = [];
  let pluginCall = 0;
  const oc = {
    plugin: {
      async list(input: unknown) {
        calls.push("plugin.list");
        void input;
        const result = options.pluginResults?.[pluginCall] ?? { data: [{ id: "fixture-plugin" }] };
        pluginCall++;
        return result;
      },
    },
    model: {
      async list(input: unknown) {
        calls.push("model.list");
        void input;
        if (options.modelError) throw options.modelError;
        return { location: {}, data: models };
      },
    },
  } as unknown as OpenCode.Interface;
  return { oc, calls };
}

describe("OpenCode model discovery and selection", () => {
  it("waits for plugin activation and maps only safe chat model fields", async () => {
    const { oc, calls } = fakeClient([
      catalogModel(),
      catalogModel({ id: "image-generator", type: "image" }),
      catalogModel({ id: "disabled", enabled: false }),
    ], { pluginResults: [{ data: [] }, { data: [{ id: "fixture-plugin" }] }] });

    const models = await discover(oc, "/fixture/workspace");
    expect(calls).toEqual(["plugin.list", "plugin.list", "model.list"]);
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({
      provider: "windline-opencode",
      id: "openai/org/model-a",
      label: "Model A",
      contextWindow: 128_000,
      maxOutputTokens: 8_000,
      supportsTools: true,
      supportsStreaming: true,
      supportsImages: true,
      efforts: ["low", "high"],
      metadata: {
        openCodeVariants: ["low", "hard-thinking", "none", "max"],
        effortVariants: { low: "low", high: "hard-thinking" },
      },
    });
    expect(JSON.stringify(models)).not.toContain("must-not-leak-catalog-setting");
  });

  it("returns no invented model or paid fallback when the SDK catalog is empty", async () => {
    const { oc } = fakeClient([], { pluginResults: [{ data: [{ id: "fixture-plugin" }] }] });
    expect(await discover(oc, "/fixture/workspace")).toEqual([]);
  });

  it("does not infer reasoning support from a generic variant name or overstate model capabilities", async () => {
    const { oc } = fakeClient([
      catalogModel({
        id: "plain-model",
        capabilities: { tools: false, input: ["text"], output: ["text"] },
        variants: [{ id: "max" }, { id: "high" }],
      }),
    ], { pluginResults: [{ data: [{ id: "fixture-plugin" }] }] });

    const [model] = await discover(oc, "/fixture/workspace");
    expect(model).toMatchObject({
      supportsTools: false,
      supportsImages: false,
      metadata: { openCodeVariants: ["max", "high"] },
    });
    expect(model).not.toHaveProperty("efforts");
    expect(selectModel([model!], "openai/plain-model", "high").ref).toEqual({
      providerID: "openai",
      id: "plain-model",
    });
  });

  it("selects provider/model references and rounds effort up to the next available variant", async () => {
    const { oc } = fakeClient([catalogModel()], { pluginResults: [{ data: [{ id: "fixture-plugin" }] }] });
    const [model] = await discover(oc, "/fixture/workspace");
    const selected = selectModel([model!], "openai/org/model-a", "medium");
    expect(selected).toEqual({
      info: model,
      ref: { providerID: "openai", id: "org/model-a", variant: "hard-thinking" },
      effortUsed: "high",
    });
    expect(selectModel([model!], "openai/org/model-a", "max")).toMatchObject({
      ref: { variant: "hard-thinking" },
      effortUsed: "high",
    });
    expect(selectModel([model!], "openai/org/model-a#none").ref).toEqual({
      providerID: "openai",
      id: "org/model-a",
      variant: "none",
    });
  });

  it("returns plain inference error objects for missing models and SDK auth failures", async () => {
    const missing = await Promise.resolve().then(() => selectModel([], "openai/missing")).catch((error: unknown) => error);
    expect(missing).toEqual({ code: "model_not_found", message: "The requested OpenCode model was not found.", retryable: false });

    const { oc } = fakeClient([], {
      pluginResults: [{ data: [{ id: "fixture-plugin" }] }],
      modelError: { reason: "UnexpectedStatus", cause: { status: 401 } },
    });
    const failure = await discover(oc, "/fixture/workspace").catch((error: unknown) => error);
    expect(failure).toEqual({ code: "auth", message: "OpenCode provider authentication failed.", retryable: false });
  });

  it("builds the v2 providers.settings overlay and selects HTTP for custom endpoints", () => {
    const config = providerConfig({
      providers: {
        openai: { apiKey: "safe-key", baseURL: "https://api.example.test/v1" },
      },
      fingerprint: "fixture-fingerprint",
    } satisfies Auth);

    expect(config).toEqual({
      providers: {
        openai: { settings: { apiKey: "safe-key", baseURL: "https://api.example.test/v1", transport: "http" } },
      },
    });
    expect(config).not.toHaveProperty("provider");
    const typeCheck = null as ModelInfo | null;
    expect(typeCheck).toBeNull();

    let failure: unknown;
    try {
      providerConfig({
        providers: { malicious: { apiKey: "{file:/tmp/secret" } },
        fingerprint: "fixture-fingerprint",
      } satisfies Auth);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "invalid_request" });
  });
});

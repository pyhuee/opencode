import { afterEach, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConfigInvocation, PluginContext } from "@windline/sdk";
import { resolveAuth } from "../src/auth.js";
import { createConfigExtension, validateConfig } from "../src/config.js";
import plugin from "../src/index.js";

const roots: string[] = [];

afterEach(async () => {
  await plugin.unload();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function contextFor(config: Record<string, unknown> = {}, actionsAllowed = true) {
  const root = await mkdtemp(join(tmpdir(), "windline-opencode-config-"));
  roots.push(root);
  const dataDir = join(root, "plugin-data");
  let invalidations = 0;
  const context = {
    name: "windline-opencode",
    dataDir,
    config: { get: () => config, invalidate: () => { invalidations++; } },
    permissions: { check: () => ({ allowed: actionsAllowed }) },
    scopes: { providers: () => [], call: async () => ({}) },
  } as unknown as PluginContext;
  return { context, dataDir, invalidations: () => invalidations };
}

it("exposes only safe top-level config fields and validates runtime preferences", async () => {
  const manifest = JSON.parse(await readFile(new URL("../windline.json", import.meta.url), "utf8")) as {
    provides: string[];
    permissions: string[];
    config: { properties: Record<string, {
      "x-windline"?: { editable?: boolean };
      properties?: Record<string, { writeOnly?: boolean }>;
      additionalProperties?: { properties?: Record<string, { writeOnly?: boolean }> };
    }> };
  };
  const properties = manifest.config.properties;
  const editable = Object.entries(properties).filter(([, schema]) => schema["x-windline"]?.editable === true).map(([key]) => key).sort();

  expect(manifest.provides).toEqual(["inference@1"]);
  expect(manifest.permissions).toContain("config.plugins.windline-opencode.read");
  expect(manifest.permissions).toContain("config.plugins.windline-opencode.write");
  expect(manifest.permissions).toContain("config.plugins.windline-opencode.action.*");
  expect(manifest.permissions.some((permission) => permission.startsWith("settings."))).toBe(false);
  expect(editable).toEqual([
    "acceptInferenceRuns", "additionalProviderIds", "disableOpenCodeTools", "disabledProviders",
    "disabledRuntimeTools", "handoffTokenCap", "importedProviders", "sessionCacheTtlDays",
  ]);
  expect(editable).not.toContain("allowNativeTools");
  expect(editable).not.toContain("disabledTools");
  expect(editable).not.toContain("providers");
  expect(properties.providers?.additionalProperties?.properties?.apiKey?.writeOnly).toBe(true);
  expect(JSON.stringify(plugin)).not.toContain("settings@1");

  expect(() => validateConfig({
    acceptInferenceRuns: false,
    additionalProviderIds: "openai\ncustom.provider",
    disabledProviders: ["custom.provider"],
    disabledRuntimeTools: ["shell", "read"],
    handoffTokenCap: 4096,
    importedProviders: {
      custom: {
        npm: "@ai-sdk/openai-compatible",
        name: "Custom",
        options: { baseURL: "https://api.example.test/v1" },
        models: { "gpt-test": { name: "GPT Test" } },
      },
    },
    sessionCacheTtlDays: 20,
  })).not.toThrow();
  expect(() => validateConfig({ additionalProviderIds: "openai\nopenai" })).toThrow("unique provider IDs");
  expect(() => validateConfig({ disabledProviders: ["bad/id"] })).toThrow("Disabled provider IDs");
  expect(() => validateConfig({ disabledRuntimeTools: ["admin"] })).toThrow("built-in tool IDs");
  expect(() => validateConfig({ handoffTokenCap: 10 })).toThrow("integer from 1024 to 64000");
  expect(() => validateConfig({ importedProviders: { custom: {
    npm: "@ai-sdk/openai-compatible", name: "Custom", options: { baseURL: "https://api.example.test" },
    models: { model: { name: "Model" } }, apiKey: "secret",
  } } })).toThrow("compatible model definitions");
  expect(() => validateConfig({ importedProviders: { custom: {
    npm: "@ai-sdk/openai-compatible", name: "Custom", options: { baseURL: "https://user:pass@example.test" }, models: { model: { name: "Model" } },
  } } })).toThrow("endpoints must use HTTPS");
});

it("describes provider key status without exposing credentials or mutating plugin data", async () => {
  const { context, dataDir } = await contextFor({
    additionalProviderIds: "custom\nmanaged",
    providers: {
      managed: { apiKey: "startup-secret-fixture", baseURL: "https://private.example.test/v1" },
    },
  });
  const extension = createConfigExtension(() => context);
  const details = await extension.describe!({ values: { additionalProviderIds: "custom" }, userId: "config-user" });
  const text = JSON.stringify(details);

  expect(text).not.toContain("startup-secret-fixture");
  expect(text).not.toContain("private.example.test");
  expect(details.options?.providers?.map(({ value }) => value)).toEqual(["custom", "managed", "opencode"]);
  expect(details.actions?.find(({ title }) => title === "Set API key for custom")).toBeDefined();
  expect(details.actions?.find(({ title }) => title === "Set API key for managed")).toBeUndefined();
  expect(details.displays?.find(({ title }) => title === "managed API key")?.text).toBe("Managed by config.toml.");
  await expect(stat(dataDir)).rejects.toMatchObject({ code: "ENOENT" });
});

it("does not advertise credential actions without action permission", async () => {
  const { context } = await contextFor({ additionalProviderIds: "custom" }, false);
  const extension = createConfigExtension(() => context);
  const details = await extension.describe!({ values: { additionalProviderIds: "custom" }, userId: "read-only-user" });

  expect(details.actions).toEqual([]);
});

it("stores transient action keys privately and rechecks dynamic targets", async () => {
  const { context, dataDir, invalidations } = await contextFor({ additionalProviderIds: "custom" });
  const extension = createConfigExtension(() => context);
  const before = await extension.describe!({ values: { additionalProviderIds: "custom" }, userId: "config-user" });
  const setAction = before.actions?.find(({ title }) => title === "Set API key for custom")?.id;
  expect(setAction).toBeDefined();
  const setInvocation: ConfigInvocation = {
    id: setAction!,
    input: { apiKey: "transient-key-fixture" },
    values: { additionalProviderIds: "custom" },
    userId: "config-user",
  };

  Object.assign(context.config.get(), { additionalProviderIds: "" });
  await expect(extension.action!({ ...setInvocation, values: { additionalProviderIds: "" } })).rejects.toThrow("no longer available");
  Object.assign(context.config.get(), { additionalProviderIds: "custom" });
  await extension.action!(setInvocation);
  expect(invalidations()).toBe(0);
  expect((await stat(join(dataDir, "auth"))).mode & 0o077).toBe(0);
  expect((await resolveAuth(context, "custom/model")).providers.custom).toEqual({ apiKey: "transient-key-fixture" });

  const details = await extension.describe!({ values: { additionalProviderIds: "custom" }, userId: "config-user" });
  const detailsText = JSON.stringify(details);
  expect(detailsText).not.toContain("transient-key-fixture");
  const clearAction = details.actions?.find(({ title }) => title === "Remove API key for custom")?.id;
  expect(clearAction).toBeDefined();
  expect(details.displays?.find(({ title }) => title === "custom API key")?.text).toBe("A plugin-managed API key is saved.");

  const mutable = context.config.get() as Record<string, unknown>;
  mutable.providers = { custom: { apiKeyEnv: "OPENAI_API_KEY" } };
  await expect(extension.action!({ ...setInvocation, values: { additionalProviderIds: "custom", providers: { custom: { apiKeyEnv: "OPENAI_API_KEY" } } } }))
    .rejects.toThrow("managed by config.toml");
  delete mutable.providers;
  await extension.action!({ ...setInvocation, id: clearAction!, input: {} });
  expect(invalidations()).toBe(0);
  expect((await resolveAuth(context, "custom/model")).providers.custom).toBeUndefined();
});

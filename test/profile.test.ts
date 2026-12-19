import { createLocalOpenAIApi, requestToolNames } from "./fixtures/openai-api.js";
import { expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { PluginContext } from "@windline/sdk";
import { importProvider } from "../src/profile.js";
import { resolveAuth } from "../src/auth.js";
import { runIsolated } from "../src/process.js";

it("imports a private provider without copying host permissions, plugins or unrelated credentials", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "windline-acp-"));
  const config: Record<string, unknown> = {};
  const ctx = {
    name: "windline-opencode",
    dataDir,
    config: {
      get: () => config,
      async describe() { return { revision: 0 }; },
      async patch(_token: string, _plugin: string, _revision: number, patch: Record<string, unknown>) {
        Object.assign(config, patch);
        return { revision: 1 };
      },
    },
  } as unknown as PluginContext;
  const path = join(dataDir, "host.json");
  const entry = {
    npm: "@ai-sdk/openai-compatible",
    models: { demo: { name: "Demo" } },
    options: { baseURL: "http://127.0.0.1:1234/v1", apiKey: "fixture-secret" },
  };
  const source = JSON.stringify({
    provider: { custom: entry, other: entry },
    permission: { "*": "allow" },
    plugin: ["bad"],
  });
  try {
    await writeFile(path, source);
    await importProvider(ctx, path, "custom", "profile-token");
    expect(await readFile(path, "utf8")).toBe(source);
    const saved = JSON.stringify(config.importedProviders);
    expect(saved).not.toMatch(/fixture-secret|permission|plugin|other/);
    expect(config.importedProviders).toMatchObject({ custom: { name: "custom", options: { baseURL: "http://127.0.0.1:1234/v1" } } });
    const auth = await resolveAuth(ctx);
    expect(auth.providers.custom?.apiKey).toBe("fixture-secret");
    const free = await resolveAuth(ctx, "opencode/big-pickle");
    expect(free.definitions).toBeUndefined();
    expect(Object.keys(free.providers)).toHaveLength(0);
    const result = await runIsolated(
      { kind: "models", auth },
      { dataDir, signal: AbortSignal.timeout(20000), onMessage() {} },
    );
    expect(result.kind === "models" && result.models.some((m) => m.id === "custom/demo")).toBe(true);
    expect(
      result.kind === "models" &&
        result.models.find((m) => m.id === "opencode/deepseek-v4.1-flash-free")?.efforts,
    ).toContain("high");
    await writeFile(path, JSON.stringify({ provider: { custom: { ...entry, npm: "untrusted" } } }));
    await expect(importProvider(ctx, path, "custom", "profile-token")).rejects.toThrow();
    expect(JSON.stringify(config.importedProviders)).toBe(saved);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30000);

it("advertises built-ins without granting execution and can hide them entirely", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "windline-visibility-"));
  const api = await createLocalOpenAIApi((_request, index) =>
    index === 0
      ? { type: "tool", name: "read", input: { path: "private.txt" } }
      : { type: "text", text: "done" },
  );
  try {
    const run = (disableOpenCodeTools?: boolean) =>
      runIsolated(
        {
          kind: "run",
          model: "openai/gpt-5.4-mini",
          tools: [],
          disableOpenCodeTools,
          auth: { providers: { openai: { apiKey: "test", baseURL: api.baseURL } }, fingerprint: "fixture" },
          prompt: { text: "Check visibility", files: [] },
        },
        {
          dataDir,
          signal: AbortSignal.timeout(20000),
          onMessage(message) {
            if (message.type !== "event") throw new Error("Unexpected approval for disabled execution");
          },
        },
      );
    expect(await run()).toMatchObject({ kind: "run", result: { reason: "cancelled" } });
    expect(requestToolNames(api.requests[0]!)).toContain("read");
    expect(await run(true)).toMatchObject({ kind: "run", result: { text: "done" } });
    expect(requestToolNames(api.requests[1]!)).toEqual([]);
  } finally {
    await api.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 45000);

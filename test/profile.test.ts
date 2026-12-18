import { createLocalOpenAIApi, requestToolNames } from "./fixtures/openai-api.js";
import { expect, it } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { PluginContext } from "@windline/sdk";
import { importProvider } from "../src/profile.js";
import { resolveAuth } from "../src/auth.js";
import { runIsolated } from "../src/process.js";

it("imports a private provider without copying host permissions, plugins or unrelated credentials", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "windline-acp-"));
  const ctx = { dataDir, config: {} } as PluginContext;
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
    await importProvider(ctx, path, "custom");
    expect(await readFile(path, "utf8")).toBe(source);
    const config = join(dataDir, "config", "opencode.json");
    expect((await stat(config)).mode & 0o777).toBe(0o600);
    const saved = await readFile(config, "utf8");
    expect(saved).not.toMatch(/fixture-secret|permission|plugin|other/);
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
    await expect(importProvider(ctx, path, "custom")).rejects.toThrow();
    expect(await readFile(config, "utf8")).toBe(saved);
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

import { vault } from "./vault.js";
import { migrateSecrets, removeOpenCodeApiKey } from "../src/auth.js";
import { afterEach, describe, expect, it } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginContext } from "@windline/sdk";
import { resolveAuth, storeOpenCodeApiKey } from "../src/auth.js";

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function makeContext(config: Record<string, unknown> = {}, options: {
  secretProviders?: string[];
  secrets?: Record<string, string>;
} = {}): Promise<PluginContext> {
  const dataDir = await mkdtemp(join(tmpdir(), "windline-opencode-auth-"));
  roots.push(dataDir);
  return {
    name: "windline-opencode",
    dataDir,
    missingWantedScopes: [],
    config: { get: () => config },
    scopes: {
      providers(ref: string) { return ref === "secret@1" ? options.secretProviders ?? [] : []; },
      async call(_ref: string, _provider: string, method: string, input: { id?: string }) {
        if (method !== "get") throw new Error("unexpected secret method");
        const value = options.secrets?.[input.id ?? ""];
        if (!value) throw new Error("secret missing");
        return { value };
      },
    },
  } as unknown as PluginContext;
}

describe("OpenCode credential resolution", () => {
  it("resolves config and private local keys without exposing key material in the fingerprint", async () => {
    const context = await makeContext({
      providers: {
        openai: { apiKey: "config-key-fixture", baseURL: "https://api.example.test/v1" },
        missing: { apiKeyEnv: "WINDLINE_OPENCODE_KEY_MISSING_FOR_TEST" },
      },
    });
    await storeOpenCodeApiKey(context, "anthropic", "private-local-key-fixture");

    const auth = await resolveAuth(context);
    expect(auth.providers).toEqual({
      openai: { apiKey: "config-key-fixture", baseURL: "https://api.example.test/v1" },
      anthropic: { apiKey: "private-local-key-fixture" },
    });
    expect(auth.fingerprint).not.toContain("config-key-fixture");
    expect(auth.fingerprint).not.toContain("private-local-key-fixture");
    expect(auth.providers.missing).toBeUndefined();
  });

  it("reads only the selected environment variable", async () => {
    const name = `WINDLINE_OPENCODE_TEST_${randomUUID().replaceAll("-", "_")}`;
    const originalSelected = process.env[name];
    const originalOpenAI = process.env.OPENAI_API_KEY;
    process.env[name] = "selected-key-fixture";
    process.env.OPENAI_API_KEY = "unselected-host-key-fixture";
    try {
      const context = await makeContext({ providers: { openai: { apiKeyEnv: name } } });
      const auth = await resolveAuth(context);
      expect(auth.providers.openai).toEqual({ apiKey: "selected-key-fixture" });
      expect(JSON.stringify(auth)).not.toContain("unselected-host-key-fixture");
    } finally {
      if (originalSelected === undefined) delete process.env[name];
      else process.env[name] = originalSelected;
      if (originalOpenAI === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalOpenAI;
    }
  });

  it("resolves only the selected model provider and fails closed for its unavailable key", async () => {
    const context = await makeContext({
      providers: {
        openai: { apiKeyEnv: "WINDLINE_OPENCODE_MISSING_SELECTED_KEY" },
      },
    });
    await storeOpenCodeApiKey(context, "anthropic", "selected-private-key-fixture");

    const auth = await resolveAuth(context, "anthropic/claude-test/model");
    expect(auth.providers).toEqual({ anthropic: { apiKey: "selected-private-key-fixture" } });

    const failure = await resolveAuth(context, "openai/gpt-test").catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "auth" });
    expect(JSON.stringify(failure)).not.toContain("WINDLINE_OPENCODE_MISSING_SELECTED_KEY");
  });

  it("fails safely for selected providers with invalid endpoints or no available credentials", async () => {
    const invalidEndpoint = await makeContext({
      providers: { openai: { apiKey: "safe-key", baseURL: "https://api.example.test/{env:HOST" } },
    });
    const invalid = await resolveAuth(invalidEndpoint, "openai/model").catch((error: unknown) => error);
    expect(invalid).toMatchObject({ code: "invalid_request" });

    const missingCredential = await makeContext({
      providers: { openai: { baseURL: "https://api.example.test/v1" } },
    });
    const missing = await resolveAuth(missingCredential, "openai/model").catch((error: unknown) => error);
    expect(missing).toMatchObject({ code: "auth" });
  });

  it("uses a private local key with endpoint-only provider configuration", async () => {
    const context = await makeContext({
      providers: { openai: { baseURL: "https://api.example.test/v1" } },
    });
    await storeOpenCodeApiKey(context, "openai", "private-local-key-fixture");

    expect((await resolveAuth(context, "openai/model")).providers.openai).toEqual({
      apiKey: "private-local-key-fixture",
      baseURL: "https://api.example.test/v1",
    });
  });

  it("resolves explicit secret references through secret@1 while allowing other providers through", async () => {
    const context = await makeContext({
      providers: {
        openai: { apiKeySecret: "secret:openai-key:vault" },
        unavailable: { apiKeySecret: "secret:missing:vault" },
      },
    }, {
      secretProviders: ["vault"],
      secrets: { "openai-key": "secret-backed-key-fixture" },
    });

    const auth = await resolveAuth(context);
    expect(auth.providers).toEqual({ openai: { apiKey: "secret-backed-key-fixture" } });
    expect(auth.fingerprint).not.toContain("secret-backed-key-fixture");
  });

  it("stores keys in a private directory and file, and refuses symlinks", async () => {
    const context = await makeContext();
    await storeOpenCodeApiKey(context, "openai", "private-key-fixture");
    const authDirectory = join(context.dataDir, "auth");
    const authStat = await lstat(authDirectory);
    expect(authStat.isSymbolicLink()).toBe(false);
    expect(authStat.mode & 0o777).toBe(0o700);

    const filename = `${createHash("sha256").update("openai").digest("hex")}.json`;
    const credentialPath = join(authDirectory, filename);
    const credentialStat = await lstat(credentialPath);
    expect(credentialStat.isFile()).toBe(true);
    expect(credentialStat.isSymbolicLink()).toBe(false);
    expect(credentialStat.mode & 0o777).toBe(0o600);

    const linked = await makeContext();
    const target = join(linked.dataDir, "target");
    await mkdir(target);
    await symlink(target, join(linked.dataDir, "auth"));
    await expect(storeOpenCodeApiKey(linked, "openai", "must-not-write-fixture")).rejects.toMatchObject({
      code: "provider_unavailable",
    });
    expect(await lstat(target).then((stat) => stat.isDirectory())).toBe(true);

    const linkedMissing = await makeContext();
    const absentTarget = join(linkedMissing.dataDir, "not-created");
    await symlink(absentTarget, join(linkedMissing.dataDir, "auth"));
    await expect(storeOpenCodeApiKey(linkedMissing, "openai", "must-not-create-fixture")).rejects.toMatchObject({
      code: "provider_unavailable",
    });
    await expect(lstat(absentTarget)).rejects.toMatchObject({ code: "ENOENT" });

    const linkedFile = await makeContext();
    const privateDir = join(linkedFile.dataDir, "auth");
    await mkdir(privateDir, { mode: 0o700 });
    const outside = join(linkedFile.dataDir, "outside.json");
    await writeFile(outside, "{}", { mode: 0o600 });
    const targetPath = join(privateDir, filename);
    await symlink(outside, targetPath);
    await expect(storeOpenCodeApiKey(linkedFile, "openai", "must-not-follow-fixture")).rejects.toMatchObject({
      code: "provider_unavailable",
    });
    expect(await lstat(outside).then((stat) => stat.isFile())).toBe(true);
  });

  it("rejects config interpolation tokens in credentials and endpoints", async () => {
    const key = await makeContext({ providers: { openai: { apiKey: "{file:/tmp/key" } } });
    const endpoint = await makeContext({ providers: { openai: { apiKey: "safe-key", baseURL: "https://api.example.test/{env:HOST" } } });
    expect((await resolveAuth(key)).providers.openai).toBeUndefined();
    expect((await resolveAuth(endpoint)).providers.openai).toBeUndefined();
  });

  it("does not hide a configured OpenCode endpoint that could fall back to the public endpoint", async () => {
    const context = await makeContext({
      providers: { opencode: { apiKey: "safe-key", baseURL: "https://api.example.test/{file:custom" } },
    });
    const failure = await resolveAuth(context).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "invalid_request" });
  });
});

it("migrates local OpenCode keys, replaces by provider and removes the managed key on logout", async () => {
  const context = await makeContext();
  await storeOpenCodeApiKey(context, "openai", "old-fixture-key");
  const store = vault();
  Object.assign(context, { scopes: store.scopes });
  expect(await migrateSecrets(context)).toBe(1);
  expect(await migrateSecrets(context)).toBe(0);
  const filename = createHash("sha256").update("openai").digest("hex") + ".json";
  expect(await Bun.file(join(context.dataDir, "auth", filename)).text()).not.toContain("old-fixture-key");
  expect((await resolveAuth(context, "openai/chat")).providers.openai.apiKey).toBe("old-fixture-key");
  await storeOpenCodeApiKey(context, "openai", "new-fixture-key");
  expect([...store.values.values()]).toEqual(["new-fixture-key"]);
  store.providers.pop();
  await expect(storeOpenCodeApiKey(context, "openai", "fallback")).rejects.toThrow();
  store.providers.push("vault");
  expect((await resolveAuth(context)).providers.openai.apiKey).toBe("new-fixture-key");
  await removeOpenCodeApiKey(context, "openai");
  expect(store.values.size).toBe(0);
});

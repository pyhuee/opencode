import { afterEach, expect, it } from "bun:test";
import { mkdtemp, rm, stat, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InferenceScopeProvider, PluginContext, SettingInput, SettingsItem, SettingsResult, SettingsScopeProvider } from "@windline/sdk";
import { resolveAuth } from "../src/auth.js";
import plugin from "../src/index.js";

const roots: string[] = [];

afterEach(async () => {
  await plugin.unload();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function findInput(items: SettingsItem[], id: string): SettingInput | undefined {
  for (const item of items) {
    if (item.kind === "input" && item.id === id) return item;
    if (item.kind === "group") {
      const found = findInput(item.items, id);
      if (found) return found;
    }
  }
  return undefined;
}

function provider<T extends object>(scope: object): T {
  return new Proxy(Object.create(null), {
    get: (_target, property) => Object.getOwnPropertyDescriptor(scope, property)?.value,
  }) as T;
}

async function testContext(config: Record<string, unknown>): Promise<PluginContext> {
  const root = await mkdtemp(join(tmpdir(), "windline-opencode-settings-"));
  roots.push(root);
  return {
    name: "windline-opencode",
    config,
    dataDir: join(root, "plugin-data"),
    permissions: { check: () => ({ allowed: true }) },
    tokens: { verifyDelegation: () => ({ userId: "settings-test-user", permissions: ["settings.providers.*"] }) },
    scopes: { providers: () => [], call: async () => undefined, as: () => undefined },
    emit: async () => ({ cancelled: false, cancels: [], errors: [] }),
  } as unknown as PluginContext;
}

it("persists configured settings on restart and gates only new inference runs", async () => {
  const context = await testContext({ handoffTokenCap: 24_000, providers: {} });
  await plugin.init(context);

  const call = { caller: "settings-test" };
  const settings = provider<SettingsScopeProvider>(plugin.scopes["settings@1"]!);
  const inference = provider<InferenceScopeProvider>(plugin.scopes["inference@1"]!);
  const opened = await settings.open(call, { delegation: "settings-proof" });
  expect(opened.ok).toBe(true);
  if (!opened.ok) return;

  const staged = await settings.change(call, {
    sessionId: opened.snapshot.sessionId,
    delegation: "settings-proof",
    revision: opened.snapshot.revision,
    inputId: "handoffTokenCap",
    mode: "configured",
    op: "set",
    value: 12_288,
  });
  expect(staged.ok).toBe(true);
  if (!staged.ok) return;
  expect(staged.snapshot.dirty).toEqual(["handoffTokenCap"]);

  const saved = await settings.save(call, {
    sessionId: staged.snapshot.sessionId,
    delegation: "settings-proof",
    revision: staged.snapshot.revision,
  });
  expect(saved.ok).toBe(true);
  if (!saved.ok) return;
  expect(findInput(saved.snapshot.items, "handoffTokenCap")?.value).toBe(12_288);
  expect((await stat(context.dataDir)).mode & 0o777).toBe(0o700);
  expect((await stat(join(context.dataDir, "settings.json"))).mode & 0o777).toBe(0o600);

  const disabled = await settings.change(call, {
    sessionId: saved.snapshot.sessionId,
    delegation: "settings-proof",
    revision: saved.snapshot.revision,
    inputId: "enabled",
    mode: "live",
    op: "set",
    value: false,
  });
  expect(disabled.ok).toBe(true);
  if (!disabled.ok) return;

  expect(findInput(disabled.snapshot.items, "disableOpenCodeTools")?.value).toBe(false);
  const tools = await settings.change(call, {
    sessionId: disabled.snapshot.sessionId, delegation: "settings-proof", revision: disabled.snapshot.revision,
    inputId: "disableOpenCodeTools", mode: "live", op: "set", value: true,
  });
  expect(tools.ok).toBe(true);
  await plugin.unload();
  await plugin.init(context);
  const restored = await settings.open(call, { delegation: "settings-proof" });
  expect(restored.ok).toBe(true);
  if (!restored.ok) return;
  expect(findInput(restored.snapshot.items, "handoffTokenCap")?.value).toBe(12_288);
  expect(findInput(restored.snapshot.items, "disableOpenCodeTools")?.value).toBe(true);
  expect(findInput(restored.snapshot.items, "enabled")?.value).toBe(false);

  const cleared = await settings.change(call, {
    sessionId: restored.snapshot.sessionId,
    delegation: "settings-proof",
    revision: restored.snapshot.revision,
    inputId: "handoffTokenCap",
    mode: "configured",
    op: "clear",
  });
  expect(cleared.ok).toBe(true);
  if (!cleared.ok) return;
  const reset = await settings.save(call, {
    sessionId: cleared.snapshot.sessionId,
    delegation: "settings-proof",
    revision: cleared.snapshot.revision,
  });
  expect(reset.ok).toBe(true);
  if (!reset.ok) return;
  expect(findInput(reset.snapshot.items, "handoffTokenCap")?.value).toBe(24_000);

  expect(await inference.getCapabilities(call)).toMatchObject({ provider: "windline-opencode" });
  const result = await inference.run(call, {
    model: "opencode/deepseek-v4.1-flash-free",
    messages: [{ id: "settings-input", role: "user", parts: [{ type: "text", text: "hello" }] }],
  });
  expect(result.reason).toBe("error");
  expect(result.error?.code).toBe("provider_unavailable");
  const enabledReset = await settings.change(call, {
    sessionId: reset.snapshot.sessionId,
    delegation: "settings-proof",
    revision: reset.snapshot.revision,
    inputId: "enabled",
    mode: "live",
    op: "clear",
  });
  expect(enabledReset.ok).toBe(true);
  if (!enabledReset.ok) return;
  expect(findInput(enabledReset.snapshot.items, "enabled")?.value).toBe(true);
});

it("manages provider logins, cache lifetime and tool exclusions through settings", async () => {
  const context = await testContext({
    providers: { managed: { apiKey: "startup-value" } },
    allowNativeTools: true, disabledTools: ["shell"], sessionCacheTtlDays: 45,
  });
  await plugin.init(context);
  const settings = provider<SettingsScopeProvider>(plugin.scopes["settings@1"]!);
  const call = { caller: "settings-test" };
  const delegation = "settings-proof";
  const checked = (result: SettingsResult) => {
    expect(JSON.stringify(result)).not.toContain("startup-value");
    expect(JSON.stringify(result)).not.toContain("local-value");
    if (!result.ok) throw new Error(result.code);
    return result.snapshot;
  };
  let view = checked(await settings.open(call, { delegation }));
  const edit = () => ({ delegation, revision: view.revision, sessionId: view.sessionId });
  expect(findInput(view.items, "sessionCacheTtlDays")?.value).toBe(45);
  expect(findInput(view.items, "apiKey.managed")).toBeUndefined();
  expect(findInput(view.items, "tool.shell")).toMatchObject({ value: false, disabled: true });
  expect(await settings.change(call, {
    ...edit(), inputId: "tool.shell", mode: "live", op: "set", value: true,
  })).toMatchObject({ ok: false, code: "DISABLED" });
  view = checked(await settings.change(call, {
    ...edit(), inputId: "providerIds", mode: "configured", op: "set", value: "custom-id",
  }));
  view = checked(await settings.change(call, {
    ...edit(), inputId: "sessionCacheTtlDays", mode: "configured", op: "set", value: 7,
  }));
  view = checked(await settings.save(call, edit()));
  expect(findInput(view.items, "apiKey.custom-id")).toMatchObject({ type: "secret", isSet: false });
  expect(await settings.change(call, {
    ...edit(), inputId: "apiKey.custom-id", mode: "live", op: "set", value: "{env:local-value}",
  })).toMatchObject({ ok: false, code: "INVALID" });
  view = checked(await settings.refresh(call, { delegation, sessionId: view.sessionId }));
  view = checked(await settings.change(call, {
    ...edit(), inputId: "apiKey.custom-id", mode: "live", op: "set", value: "local-value",
  }));
  for (const inputId of ["tool.read", "provider.custom-id"]) {
    view = checked(await settings.change(call, { ...edit(), inputId, mode: "live", op: "set", value: false }));
  }
  expect(await readFile(join(context.dataDir, "settings.json"), "utf8")).not.toContain("local-value");
  await plugin.unload();
  await plugin.init(context);
  view = checked(await settings.open(call, { delegation }));
  expect(findInput(view.items, "tool.read")?.value).toBe(false);
  expect(findInput(view.items, "provider.custom-id")?.value).toBe(false);
  expect(findInput(view.items, "sessionCacheTtlDays")?.value).toBe(7);
  expect(findInput(view.items, "apiKey.custom-id")).toMatchObject({ isSet: true });
  expect((await resolveAuth(context, "custom-id/foo")).providers["custom-id"]?.apiKey).toBe("local-value");
  view = checked(await settings.change(call, { ...edit(), inputId: "apiKey.custom-id", mode: "live", op: "clear" }));
  expect(findInput(view.items, "apiKey.custom-id")).toMatchObject({ isSet: false });
  expect((await resolveAuth(context)).providers["custom-id"]).toBeUndefined();
  expect((await resolveAuth(context)).providers.managed?.apiKey).toBe("startup-value");
});

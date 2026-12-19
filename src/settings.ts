import { createSettingsProvider, type PluginContext, type SettingsItem, type SettingsPatch } from "@windline/sdk";
import {
  encodeStoredKey, hasCredentialSource, isOpenCodeProviderId, openCodeAuthInternals, removeOpenCodeApiKey, storeOpenCodeApiKey,
} from "./auth.js";
import { providers } from "./profile.js";
import { nativeToolIds } from "./protocol.js";
import { disabledProviderIds, invalidSetting, providerIds, type RuntimeSettings, type RuntimeSettingsStore } from "./settings-store.js";

const keyPrefix = "apiKey.";

async function settingsItems(context: PluginContext, values: Readonly<RuntimeSettings>): Promise<SettingsItem[]> {
  const config = context.config as {
    handoffTokenCap?: number;
    sessionCacheTtlDays?: number;
    allowNativeTools?: boolean;
    disabledTools?: string[];
    providers?: Record<string, Record<string, unknown>>;
  };
  const cap = config.handoffTokenCap ?? 16_000;
  const ttl = config.sessionCacheTtlDays ?? 30;
  const stored = new Set((await openCodeAuthInternals.listStoredKeyFiles(context)).map(({ providerID }) => providerID));
  const imported = await providers(context.dataDir);
  const ids = new Set([
    "opencode", ...providerIds(values.providerIds), ...Object.keys(config.providers ?? {}), ...Object.keys(imported),
    ...stored, ...disabledProviderIds(values),
  ]);
  const live = { kind: "input", mode: "live" } as const;
  const items: SettingsItem[] = [{
    kind: "group", id: "runtime", label: "Runtime", items: [
      {
        kind: "input", id: "handoffTokenCap", label: "Handoff history token cap", type: "number", mode: "configured",
        description: "Maximum history tokens included in new runs.",
        min: 1_024, max: 64_000, step: 1, unit: "tokens", value: values.handoffTokenCap ?? cap, default: cap,
      },
      {
        kind: "input", id: "sessionCacheTtlDays", label: "Session cache lifetime", type: "number", mode: "configured",
        description: "How long an inactive OpenCode session stays eligible for reuse.",
        min: 1, max: 365, step: 1, unit: "days", value: values.sessionCacheTtlDays ?? ttl, default: ttl,
      },
      {
        ...live, id: "enabled", label: "Accept new inference runs", type: "boolean", value: values.enabled ?? true, default: true,
        description: "Disabling rejects new inference calls. Active runs and model discovery continue.",
      },
    ],
  }, {
    kind: "group", id: "tools", label: "Built-in tools", items: [
      {
        ...live, id: "disableOpenCodeTools", label: "Disable OpenCode Tools", type: "boolean",
        description: "Hide all built-ins from new requests. Some free models may reject requests without them. Windline tools remain available.",
        value: values.disableOpenCodeTools ?? false, default: false,
      },
      ...nativeToolIds.map((name): SettingsItem => {
        const locked = config.allowNativeTools !== true || config.disabledTools?.includes(name);
        return {
          ...live, id: `tool.${name}`, label: name, type: "boolean",
          value: !locked && values[`tool.${name}`] !== false, default: !locked,
          ...(locked ? { disabled: true, disabledReason: "Disabled by startup configuration." } :
            values.disableOpenCodeTools ? { disabled: true, disabledReason: "All built-ins are hidden." } : {}),
        };
      }),
    ],
  }, {
    kind: "group", id: "providers", label: "Providers", items: [{
      kind: "input", id: "providerIds", label: "Additional provider IDs", type: "multiline", mode: "configured",
      description: "Enter one OpenCode provider ID per line, such as openai. Save to manage its key and availability below. Providers with keys, configuration or a disabled switch stay listed.",
      value: values.providerIds ?? "", default: "", maxLength: 4096,
    }],
  }];
  for (const id of [...ids].filter(isOpenCodeProviderId).sort()) {
    const entry = config.providers?.[id];
    const managed = entry && hasCredentialSource(entry);
    items.push({
      kind: "group", id: `account.${id}`, label: id, items: [
        {
          ...live, id: `provider.${id}`, label: "Enable provider", type: "boolean",
          description: "Allow model discovery, new requests and compaction for this provider.",
          value: values[`provider.${id}`] !== false, default: true,
        },
        managed ? {
          kind: "display", id: `source.${id}`, label: "API key", type: "text", text: "Managed by startup configuration.",
        } : {
          ...live, id: keyPrefix + id, label: "API key", type: "secret", isSet: stored.has(id),
          description: `Uses Windline secret storage when available, otherwise a private plaintext file. ${entry?.baseURL || Object.hasOwn(imported, id)
            ? "Verify the custom endpoint before saving." : "Clear to remove the stored login."}`,
        },
      ],
    });
  }
  return items;
}

function validateSettings(patch: SettingsPatch) {
  const issues = [];
  for (const [inputId, value] of Object.entries(patch)) {
    if (inputId.startsWith(keyPrefix)) {
      if (value === undefined) continue;
      const providerID = inputId.slice(keyPrefix.length);
      try {
        encodeStoredKey(providerID, value);
      } catch {
        issues.push({ inputId, message: "Enter a valid API key without control characters or config substitutions." });
      }
    } else {
      const message = invalidSetting(inputId, value);
      if (message) issues.push({ inputId, message });
    }
  }
  return issues;
}

export function openSettings(context: PluginContext, store: RuntimeSettingsStore) {
  return createSettingsProvider(context, {
    title: "OpenCode",
    items: () => settingsItems(context, store.current()),
    validate: validateSettings,
    commit: async (patch) => {
      // Live secret changes arrive individually. Use the same credential store as login and logout.
      const id = Object.keys(patch).find((key) => key.startsWith(keyPrefix));
      if (!id) return store.apply(patch);
      if (Object.keys(patch).length !== 1) throw new Error("Update one credential at a time.");
      const provider = id.slice(keyPrefix.length);
      if (patch[id] === undefined) await removeOpenCodeApiKey(context, provider);
      else await storeOpenCodeApiKey(context, provider, patch[id]);
    },
  });
}

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PluginContext } from "@windline/sdk";
import { isOpenCodeProviderId, storeOpenCodeApiKey, validateOpenCodeBaseURL } from "./auth.js";

export type Provider = {
  npm: string;
  name: string;
  options: { baseURL: string };
  models: Record<string, { name: string }>;
};

function path(data: string) {
  return join(data, "config", "opencode.json");
}

export async function providers(data: string): Promise<Record<string, Provider>> {
  try {
    return JSON.parse(await readFile(path(data), "utf8")).provider;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

// Import only compatible model definitions. Never execute plugins or inherit host permissions.
export async function importProvider(context: PluginContext, file: string, id: string) {
  if (!isOpenCodeProviderId(id)) throw new Error("Invalid provider");
  const raw = JSON.parse(await readFile(file, "utf8")).provider?.[id];
  if (raw?.npm !== "@ai-sdk/openai-compatible") throw new Error("Unsupported adapter");
  const baseURL = validateOpenCodeBaseURL(raw.options?.baseURL, id);
  if (!baseURL) throw new Error("Missing endpoint");
  const models = Object.fromEntries(
    Object.entries(raw.models ?? {}).map(([key, value]) => {
      if (!/^[\w./:-]+$/.test(key)) throw new Error("Invalid model");
      const name = (value as { name?: string })?.name;
      return [key, { name: typeof name === "string" ? name : key }];
    }),
  );
  if (!Object.keys(models).length) throw new Error("No models");
  const entry = {
    npm: raw.npm,
    name: typeof raw.name === "string" ? raw.name : id,
    options: { baseURL },
    models,
  };
  if (/\{(env|file):/.test(JSON.stringify(entry))) throw new Error("Unsupported interpolation");
  const provider = { ...(await providers(context.dataDir)), [id]: entry };
  const target = path(context.dataDir);
  await mkdir(join(context.dataDir, "config"), { recursive: true, mode: 0o700 });
  const tmp = target + "." + crypto.randomUUID();
  const key = raw.options.apiKey;
  if (key && !Object.hasOwn(Object(context.config.providers), id)) {
    if (typeof key !== "string" || key.includes("{")) throw new Error("Expected literal key");
    await storeOpenCodeApiKey(context, id, key);
  }
  await writeFile(tmp, JSON.stringify({ provider }, null, 2), { mode: 0o600, flag: "wx" });
  await rename(tmp, target);
}

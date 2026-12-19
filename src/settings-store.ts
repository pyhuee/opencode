import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SettingsPatch } from "@windline/sdk";
import { isOpenCodeProviderId } from "./auth.js";
import { nativeToolIds } from "./protocol.js";

export type RuntimeSettings = {
  handoffTokenCap?: number;
  sessionCacheTtlDays?: number;
  providerIds?: string;
  [key: `provider.${string}`]: boolean | undefined;
  [key: `tool.${string}`]: boolean | undefined;
  enabled?: boolean;
  disableOpenCodeTools?: boolean;
};

const SETTINGS_FILE = "settings.json";
const MAX_SETTINGS_BYTES = 65_536;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function providerIds(text = ""): string[] {
  return text.split(/\r?\n/).map((id) => id.trim()).filter(Boolean);
}

export function disabledProviderIds(values: Readonly<RuntimeSettings>): Set<string> {
  const disabled = new Set<string>();
  for (const [key, value] of Object.entries(values)) {
    if (key.startsWith("provider.") && value === false) disabled.add(key.slice("provider.".length));
  }
  return disabled;
}

export function invalidSetting(id: string, value: unknown): string | undefined {
  if (value === undefined) return;
  if (id === "handoffTokenCap" || id === "sessionCacheTtlDays") {
    const [min, max] = id === "handoffTokenCap" ? [1_024, 64_000] : [1, 365];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max) return;
    return `Use an integer from ${min} to ${max}.`;
  }
  if (id === "providerIds") {
    if (typeof value === "string" && value.length <= 4096) {
      const ids = providerIds(value);
      if (ids.every(isOpenCodeProviderId) && new Set(ids).size === ids.length) return;
    }
    return "Enter unique provider IDs, one per line. Start with a letter or digit and use letters, digits, dots, underscores or hyphens.";
  }
  if (id === "enabled" || id === "disableOpenCodeTools" ||
      (id.startsWith("tool.") && nativeToolIds.includes(id.slice("tool.".length))) ||
      (id.startsWith("provider.") && isOpenCodeProviderId(id.slice("provider.".length)))) {
    return typeof value === "boolean" ? undefined : "Choose true or false.";
  }
  return "Unsupported setting.";
}

function parseSettings(value: unknown): RuntimeSettings {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.values) ||
      Object.entries(value.values).some(([id, setting]) => invalidSetting(id, setting))) {
    throw new Error("Runtime settings file is invalid.");
  }
  return value.values as RuntimeSettings;
}

export class RuntimeSettingsStore {
  private values: RuntimeSettings;
  private pending: Promise<void> = Promise.resolve();

  private constructor(private readonly dataDir: string, values: RuntimeSettings) {
    this.values = values;
  }

  static async open(dataDir: string): Promise<RuntimeSettingsStore> {
    return new RuntimeSettingsStore(dataDir, await readSettings(join(dataDir, SETTINGS_FILE)));
  }

  current(): Readonly<RuntimeSettings> {
    return this.values;
  }

  async apply(patch: SettingsPatch): Promise<void> {
    const update = this.pending.then(async () => {
      if (Object.keys(patch).length === 0) return;
      const values: Record<string, unknown> = { ...this.values };
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined || (key.startsWith("provider.") && value === true)) delete values[key];
        else values[key] = value;
      }
      const next = parseSettings({ version: 1, values });
      await writeSettings(join(this.dataDir, SETTINGS_FILE), next);
      this.values = next;
    });
    this.pending = update.catch(() => undefined);
    await update;
  }
}

async function readSettings(path: string): Promise<RuntimeSettings> {
  await ensurePrivateDirectory(dirname(path));
  let handle;
  try {
    handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | (fsConstants.O_NOFOLLOW ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_SETTINGS_BYTES || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
      throw new Error("Runtime settings file is invalid.");
    }
    return parseSettings(JSON.parse(await handle.readFile({ encoding: "utf8" })) as unknown);
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return {};
    throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function writeSettings(path: string, values: RuntimeSettings): Promise<void> {
  const content = JSON.stringify({ version: 1, values });
  if (Buffer.byteLength(content) > MAX_SETTINGS_BYTES) throw new Error("Runtime settings are too large.");
  const directory = dirname(path);
  await ensurePrivateDirectory(directory);

  const temporaryPath = join(directory, `.settings-${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await open(temporaryPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0),
      0o600);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporaryPath, path);
    const directoryHandle = await open(directory, fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0));
    try { await directoryHandle.sync(); } finally { await directoryHandle.close(); }
  } finally {
    await handle?.close().catch(() => undefined);
    await unlink(temporaryPath).catch(() => undefined);
  }
}

async function ensurePrivateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const directoryStat = await lstat(directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
    throw new Error("Runtime settings directory must be a real directory.");
  }
  await chmod(directory, 0o700);
}

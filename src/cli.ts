import { importProvider } from "./profile.js";
import { createInterface } from "node:readline";
import type { ModelInfo, PluginContext, PluginRunInvocation } from "@windline/sdk";
import {
  hasCredentialSource,
  migrateSecrets,
  isOpenCodeProviderId,
  openCodeAuthInternals,
  removeOpenCodeApiKey,
  resolveAuth,
  storeOpenCodeApiKey,
} from "./auth.js";

const USAGE = `Usage
  windline plugin opencode migrate-secrets
  windline plugin opencode import <provider-id> <opencode.json>
  windline plugin opencode login <provider-id>
  windline plugin opencode logout [provider-id] [--json]
  windline plugin opencode status [provider-id] [--json]
  windline plugin opencode models [--json]
  windline plugin opencode --help`;

type Output = { stdout: string[]; stderr: string[] };
function configProviderIDs(context: PluginContext): string[] {
  const configured = context.config.get().providers;
  if (typeof configured !== "object" || configured === null || Array.isArray(configured)) return [];
  return Object.keys(configured).filter(isOpenCodeProviderId);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
}

function isConfiguredCredential(context: PluginContext, providerID: string): boolean {
  const providers = context.config.get().providers;
  if (!isObject(providers)) return false;
  const provider = providers[providerID];
  if (!isObject(provider)) return false;
  return hasCredentialSource(provider);
}

function errorCode(error: unknown): string | undefined {
  return isObject(error) && typeof error.code === "string" ? error.code : undefined;
}

function safeErrorMessage(error: unknown): string {
  switch (errorCode(error)) {
    case "auth": return "OpenCode authentication failed.";
    case "permission_denied": return "The secret store denied this operation.";
    case "provider_unavailable": return "The isolated OpenCode runtime is unavailable.";
    case "rate_limit": return "OpenCode provider rate limit reached.";
    case "model_not_found": return "The requested OpenCode model was not found.";
    case "invalid_request": return "The OpenCode command input or configuration is invalid.";
    default: return "OpenCode command failed.";
  }
}

function printHelp(command?: string): void {
  if (command === "login") console.log("Usage\n  windline plugin opencode login <provider-id>");
  else if (command === "logout") console.log("Usage\n  windline plugin opencode logout [provider-id] [--json]");
  else if (command === "status") console.log("Usage\n  windline plugin opencode status [provider-id] [--json]");
  else if (command === "models") console.log("Usage\n  windline plugin opencode models [--json]");
  else console.log(USAGE);
}

function parseProviderAndJson(args: readonly string[], allowProvider: boolean): { providerID?: string; json: boolean } {
  let json = false;
  const positional: string[] = [];
  for (const arg of args) {
    if (arg === "--json" && !json) json = true;
    else if (arg.startsWith("--")) throw new Error("usage");
    else positional.push(arg);
  }
  if (positional.length > (allowProvider ? 1 : 0)) throw new Error("usage");
  const providerID = positional[0];
  if (providerID !== undefined && !isOpenCodeProviderId(providerID)) throw new Error("usage");
  return { ...(providerID ? { providerID } : {}), json };
}

async function readSecretInput(): Promise<string> {
  process.stdout.write("API key: ");
  const input = process.stdin as typeof process.stdin & { setRawMode?: (enabled: boolean) => void };
  if (input.isTTY) {
    if (typeof input.setRawMode !== "function") throw new Error("private_input_unavailable");
    return await new Promise<string>((resolve, reject) => {
      let value = "";
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        input.off("data", onData);
        try { input.setRawMode!(false); } catch { /* Restore best effort after terminal input. */ }
        input.pause();
        process.stdout.write("\n");
        if (error) reject(error);
        else resolve(value);
      };
      const onData = (chunk: Buffer | string) => {
        for (const character of chunk.toString()) {
          if (character === "\u0003" || character === "\u0004") {
            finish(new Error("cancelled"));
            return;
          }
          if (character === "\r" || character === "\n") {
            finish();
            return;
          }
          if (character === "\u007f" || character === "\b") value = value.slice(0, -1);
          else if (character >= " " && character !== "\u007f") value += character;
          if (value.length > 8_192) {
            finish(new Error("invalid_input"));
            return;
          }
        }
      };
      try {
        input.setRawMode!(true);
        input.resume();
        input.on("data", onData);
      } catch {
        finish(new Error("private_input_unavailable"));
      }
    });
  }

  const lines = createInterface({ input, crlfDelay: Infinity, terminal: false });
  try {
    const result = await lines[Symbol.asyncIterator]().next();
    if (result.done) throw new Error("cancelled");
    if (result.value.length > 8_192) throw new Error("invalid_input");
    return result.value;
  } finally {
    lines.close();
  }
}

function secretScope(context: PluginContext) {
  return { kind: "plugin", plugin: context.name };
}

async function logoutAll(context: PluginContext): Promise<number> {
  const stored = await openCodeAuthInternals.listStoredKeyFiles(context);
  let removed = 0;
  for (const secret of stored) {
    if (await removeOpenCodeApiKey(context, secret.providerID)) removed++;
  }
  return removed;
}

function printStatus(rows: Array<{ providerID: string; configured: boolean }>, json: boolean): void {
  const cleanRows = rows.map((row) => ({ provider: row.providerID, configured: row.configured }));
  if (json) {
    console.log(JSON.stringify({ providers: cleanRows }));
    return;
  }
  if (!cleanRows.length) {
    console.log("No OpenCode provider credentials are configured.");
    return;
  }
  for (const row of cleanRows) {
    console.log(`${cleanText(row.provider)}\t${row.configured ? "configured" : "not configured"}`);
  }
}

function printModels(models: ModelInfo[], json: boolean): void {
  if (json) {
    console.log(JSON.stringify(models));
    return;
  }
  if (!models.length) {
    console.log("No models returned.");
    return;
  }
  for (const model of models) console.log(`${cleanText(model.id)}\t${cleanText(model.label)}`);
}

/** Implements the provider's login, logout, status, and catalog commands. API keys are read from stdin only. */
export async function runCli(
  invocation: PluginRunInvocation,
  models: () => Promise<ModelInfo[]>,
): Promise<number> {
  const context = invocation.context;
  const [command, ...rest] = invocation.args;
  if (!command || (command === "--help" && rest.length === 0)) {
    printHelp();
    return 0;
  }
  if (rest.length === 1 && rest[0] === "--help" && ["login", "logout", "status", "models"].includes(command)) {
    printHelp(command);
    return 0;
  }

  if (command === "migrate-secrets") {
    if (rest.length) return 2;
    try {
      console.log("Migrated credentials:", await migrateSecrets(context));
      return 0;
    } catch {
      console.error("Could not migrate OpenCode keys. Check secret provider access and retry.");
      return 1;
    }
  }
  if (command === "import") {
    if (rest.length !== 2) return 2;
    try {
      await importProvider(context, rest[1]!, rest[0]!, invocation.token);
      console.log("Imported OpenCode provider.");
      return 0;
    } catch {
      console.error("Could not import provider. Check the JSON, adapter, endpoint and key.");
      return 1;
    }
  }
  if (command === "login") {
    if (rest.length !== 1 || !isOpenCodeProviderId(rest[0]!)) {
      console.error(USAGE);
      return 2;
    }
    const providerID = rest[0]!;
    if (isConfiguredCredential(context, providerID)) {
      console.error("This provider's API key is managed by Windline configuration.");
      return 1;
    }
    let key: string | undefined;
    try {
      key = await readSecretInput();
      if (!key) {
        console.error("No API key was provided.");
        return 1;
      }
      await storeOpenCodeApiKey(context, providerID, key);
      console.log(`Stored an API key for ${cleanText(providerID)}.`);
      return 0;
    } catch (error) {
      if (error instanceof Error && error.message === "cancelled") console.error("OpenCode login was cancelled.");
      else if (error instanceof Error && error.message === "private_input_unavailable") {
        console.error("Use a private terminal prompt or pipe the API key to stdin.");
      } else if (error instanceof Error && error.message === "invalid_input") {
        console.error("The API key input is invalid.");
      } else {
        console.error("Could not store the OpenCode API key.");
      }
      return 1;
    } finally {
      key = undefined;
    }
  }

  if (command === "status") {
    let parsed: ReturnType<typeof parseProviderAndJson>;
    try { parsed = parseProviderAndJson(rest, true); }
    catch { console.error(USAGE); return 2; }
    try {
      const auth = await resolveAuth(context);
      const providerIDs = parsed.providerID
        ? [parsed.providerID]
        : [...new Set([...configProviderIDs(context), ...Object.keys(auth.providers)])].sort();
      printStatus(providerIDs.map((providerID) => ({
        providerID,
        configured: Object.hasOwn(auth.providers, providerID),
      })), parsed.json);
      return 0;
    } catch (error) {
      console.error(safeErrorMessage(error));
      return 1;
    }
  }

  if (command === "logout") {
    let parsed: ReturnType<typeof parseProviderAndJson>;
    try { parsed = parseProviderAndJson(rest, true); }
    catch { console.error(USAGE); return 2; }
    try {
      if (parsed.providerID) {
        const deleted = await removeOpenCodeApiKey(context, parsed.providerID);
        if (parsed.json) console.log(JSON.stringify({ provider: parsed.providerID, loggedOut: true, deleted }));
        else console.log(deleted
          ? `Removed the stored OpenCode API key for ${cleanText(parsed.providerID)}.`
          : `No stored OpenCode API key was found for ${cleanText(parsed.providerID)}.`);
      } else {
        const removed = await logoutAll(context);
        if (parsed.json) console.log(JSON.stringify({ loggedOut: true, removed }));
        else console.log(`Removed ${removed} stored OpenCode API key${removed === 1 ? "" : "s"}.`);
      }
      return 0;
    } catch {
      console.error("Could not remove the OpenCode API key.");
      return 1;
    }
  }

  if (command === "models") {
    let parsed: ReturnType<typeof parseProviderAndJson>;
    try { parsed = parseProviderAndJson(rest, false); }
    catch { console.error(USAGE); return 2; }
    try {
      printModels(await models(), parsed.json);
      return 0;
    } catch (error) {
      console.error(safeErrorMessage(error));
      return 1;
    }
  }

  console.error(USAGE);
  return 2;
}

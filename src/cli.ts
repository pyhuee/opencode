import { importProvider } from "./profile.js";
import { createInterface } from "node:readline";
import type { CliDocSpec, ModelInfo, PluginCliHost, PluginContext, PluginRunInvocation } from "@windline/sdk";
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

export const opencodeCliDoc: CliDocSpec = {
  title: "Windline OpenCode",
  command: "windline plugin opencode",
  sections: [
    { title: "Account", commands: [
      { name: "status", hint: "Show configured provider credentials", args: "[provider-id] [--json]" },
      { name: "login", hint: "Store an API key for an OpenCode provider", args: "<provider-id>" },
      { name: "logout", hint: "Remove stored OpenCode API keys", args: "[provider-id] [--json]" },
      { name: "migrate-secrets", hint: "Migrate stored provider keys to secret storage" },
    ] },
    { title: "Provider setup", commands: [
      { name: "import", hint: "Import a provider from opencode.json", args: "<provider-id> <opencode.json>" },
      { name: "models", hint: "List available OpenCode models", args: "[--json]" },
    ] },
  ],
};

function out(cli: PluginCliHost | undefined, text: string): void { if (cli) cli.io.out(text); else console.log(text); }
function err(cli: PluginCliHost | undefined, text: string): void { if (cli) cli.io.err(text); else console.error(text); }
function configProviderIDs(context: PluginContext): string[] {
  const configured = context.config.get().providers;
  if (typeof configured !== "object" || configured === null || Array.isArray(configured)) return [];
  return Object.keys(configured).filter(isOpenCodeProviderId);
}
function isObject(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function cleanText(value: string): string { return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim(); }
function isConfiguredCredential(context: PluginContext, providerID: string): boolean {
  const providers = context.config.get().providers;
  if (!isObject(providers)) return false;
  const provider = providers[providerID];
  return isObject(provider) && hasCredentialSource(provider);
}
function errorCode(error: unknown): string | undefined { return isObject(error) && typeof error.code === "string" ? error.code : undefined; }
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
function usageFailure(cli: PluginCliHost | undefined, message: string, topic?: readonly string[]): number {
  if (cli?.interactive) return cli.printUsageError(message, opencodeCliDoc, topic);
  err(cli, USAGE); return 2;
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
async function readSecretInput(cli?: PluginCliHost): Promise<string> {
  if (cli?.interactive) return cli.prompts.password("API key", {
    validate: (value) => value.length > 8_192 ? "The API key input is invalid." : undefined,
  });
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
        input.pause(); process.stdout.write("\n");
        if (error) reject(error); else resolve(value);
      };
      const onData = (chunk: Buffer | string) => {
        for (const character of chunk.toString()) {
          if (character === "\u0003" || character === "\u0004") { finish(new Error("cancelled")); return; }
          if (character === "\r" || character === "\n") { finish(); return; }
          if (character === "\u007f" || character === "\b") value = value.slice(0, -1);
          else if (character >= " " && character !== "\u007f") value += character;
          if (value.length > 8_192) { finish(new Error("invalid_input")); return; }
        }
      };
      try { input.setRawMode!(true); input.resume(); input.on("data", onData); }
      catch { finish(new Error("private_input_unavailable")); }
    });
  }
  const lines = createInterface({ input, crlfDelay: Infinity, terminal: false });
  try {
    const result = await lines[Symbol.asyncIterator]().next();
    if (result.done) throw new Error("cancelled");
    if (result.value.length > 8_192) throw new Error("invalid_input");
    return result.value;
  } finally { lines.close(); }
}
async function logoutAll(context: PluginContext): Promise<number> {
  const stored = await openCodeAuthInternals.listStoredKeyFiles(context);
  let removed = 0;
  for (const secret of stored) if (await removeOpenCodeApiKey(context, secret.providerID)) removed++;
  return removed;
}
function printStatus(rows: Array<{ providerID: string; configured: boolean }>, json: boolean, cli?: PluginCliHost): void {
  const cleanRows = rows.map((row) => ({ provider: row.providerID, configured: row.configured }));
  if (json) { out(cli, JSON.stringify({ providers: cleanRows })); return; }
  if (!cleanRows.length) { out(cli, cli?.ui.color ? cli.emptyHint("No OpenCode provider credentials are configured.") : "No OpenCode provider credentials are configured."); return; }
  if (cli?.ui.color) out(cli, cli.table(["Provider", "Status"], cleanRows.map((row) => [cleanText(row.provider), row.configured ? "configured" : "not configured"])));
  else for (const row of cleanRows) out(cli, `${cleanText(row.provider)}\t${row.configured ? "configured" : "not configured"}`);
}
function printModels(models: ModelInfo[], json: boolean, cli?: PluginCliHost): void {
  if (json) { out(cli, JSON.stringify(models)); return; }
  if (!models.length) { out(cli, cli?.ui.color ? cli.emptyHint("No models returned.") : "No models returned."); return; }
  if (cli?.ui.color) out(cli, cli.table(["ID", "Label"], models.map((model) => [cleanText(model.id), cleanText(model.label)])));
  else for (const model of models) out(cli, `${cleanText(model.id)}\t${cleanText(model.label)}`);
}
async function promptProvider(cli: PluginCliHost): Promise<string> {
  return cli.prompts.text("OpenCode provider ID", { validate: (value) => isOpenCodeProviderId(value) ? undefined : "Enter a valid provider ID." });
}

/** Implements the provider's login, logout, status, and catalog commands. API keys are read from stdin unless interactive. */
export async function runCli(invocation: PluginRunInvocation, models: () => Promise<ModelInfo[]>): Promise<number> {
  const context = invocation.context;
  const cli = invocation.cli;
  let args = [...invocation.args];
  const topic = cli ? cli.parseHelpTopic(args, opencodeCliDoc)
    : args[0] === "help" ? args.slice(1)
      : args.length === 1 && ["--help", "-h"].includes(args[0]!) ? []
        : args.length === 2 && ["--help", "-h"].includes(args[1]!) ? [args[0]!] : undefined;
  if (topic) {
    if (cli) {
      const rendered = cli.renderHelp(opencodeCliDoc, topic);
      if (rendered) { out(cli, rendered); return 0; }
      return usageFailure(cli, "Unknown help topic.", []);
    }
    out(cli, USAGE); return 0;
  }
  try {
    if (!args.length && cli?.interactive) {
      const selected = await cli.browseMenu(opencodeCliDoc);
      if (!selected) return 0;
      args = [...selected];
    }
    const [command, ...rest] = args;
    if (!command) { out(cli, USAGE); return 0; }
    if (command === "migrate-secrets") {
      if (rest.length) return usageFailure(cli, "Check the arguments for migrate-secrets.", ["migrate-secrets"]);
      try { out(cli, `Migrated credentials: ${await migrateSecrets(context)}`); return 0; }
      catch { err(cli, "Could not migrate OpenCode keys. Check secret provider access and retry."); return 1; }
    }
    if (command === "import") {
      let importArgs = rest;
      if (cli?.interactive && importArgs.length < 2) {
        const providerID = importArgs[0] ?? await promptProvider(cli);
        const path = importArgs[1] ?? await cli.prompts.text("Path to opencode.json", { validate: (value) => value.trim() ? undefined : "Enter a path." });
        importArgs = [providerID, path];
      }
      if (importArgs.length !== 2 || !isOpenCodeProviderId(importArgs[0]!)) return usageFailure(cli, "Check the arguments for import.", ["import"]);
      try { await importProvider(context, importArgs[1]!, importArgs[0]!, invocation.token); const text = "Imported OpenCode provider."; out(cli, cli?.ui.color ? cli.ui.pc.green(text) : text); return 0; }
      catch { err(cli, "Could not import provider. Check the JSON, adapter, endpoint and key."); return 1; }
    }
    if (command === "login") {
      let providerID = rest[0];
      if (!providerID && cli?.interactive) providerID = await promptProvider(cli);
      if (rest.length > 1 || !providerID || !isOpenCodeProviderId(providerID)) return usageFailure(cli, "Check the arguments for login.", ["login"]);
      if (isConfiguredCredential(context, providerID)) { err(cli, "This provider's API key is managed by Windline configuration."); return 1; }
      let key: string | undefined;
      try {
        key = await readSecretInput(cli);
        if (!key) { err(cli, "No API key was provided."); return 1; }
        await storeOpenCodeApiKey(context, providerID, key);
        const text = `Stored an API key for ${cleanText(providerID)}.`; out(cli, cli?.ui.color ? cli.ui.pc.green(text) : text); return 0;
      } catch (error) {
        if (cli?.isCancelled(error)) return cli.printError(error);
        if (error instanceof Error && error.message === "cancelled") err(cli, "OpenCode login was cancelled.");
        else if (error instanceof Error && error.message === "private_input_unavailable") err(cli, "Use a private terminal prompt or pipe the API key to stdin.");
        else if (error instanceof Error && error.message === "invalid_input") err(cli, "The API key input is invalid.");
        else err(cli, "Could not store the OpenCode API key.");
        return 1;
      } finally { key = undefined; }
    }
    if (command === "status") {
      let parsed: ReturnType<typeof parseProviderAndJson>;
      try { parsed = parseProviderAndJson(rest, true); }
      catch { return usageFailure(cli, "Check the arguments for status.", ["status"]); }
      try {
        const auth = await resolveAuth(context);
        const providerIDs = parsed.providerID ? [parsed.providerID] : [...new Set([...configProviderIDs(context), ...Object.keys(auth.providers)])].sort();
        printStatus(providerIDs.map((providerID) => ({ providerID, configured: Object.hasOwn(auth.providers, providerID) })), parsed.json, cli); return 0;
      } catch (error) { err(cli, safeErrorMessage(error)); return 1; }
    }
    if (command === "logout") {
      let parsed: ReturnType<typeof parseProviderAndJson>;
      try { parsed = parseProviderAndJson(rest, true); }
      catch { return usageFailure(cli, "Check the arguments for logout.", ["logout"]); }
      try {
        if (parsed.providerID) {
          const deleted = await removeOpenCodeApiKey(context, parsed.providerID);
          if (parsed.json) out(cli, JSON.stringify({ provider: parsed.providerID, loggedOut: true, deleted }));
          else out(cli, deleted ? `Removed the stored OpenCode API key for ${cleanText(parsed.providerID)}.` : `No stored OpenCode API key was found for ${cleanText(parsed.providerID)}.`);
        } else {
          const removed = await logoutAll(context);
          if (parsed.json) out(cli, JSON.stringify({ loggedOut: true, removed }));
          else out(cli, `Removed ${removed} stored OpenCode API key${removed === 1 ? "" : "s"}.`);
        }
        return 0;
      } catch { err(cli, "Could not remove the OpenCode API key."); return 1; }
    }
    if (command === "models") {
      let parsed: ReturnType<typeof parseProviderAndJson>;
      try { parsed = parseProviderAndJson(rest, false); }
      catch { return usageFailure(cli, "Check the arguments for models.", ["models"]); }
      try { printModels(await models(), parsed.json, cli); return 0; }
      catch (error) { err(cli, safeErrorMessage(error)); return 1; }
    }
    return usageFailure(cli, `Unknown OpenCode command "${command}".`, []);
  } catch (error) {
    if (cli?.isCancelled(error)) return cli.printError(error);
    err(cli, safeErrorMessage(error)); return 1;
  }
}

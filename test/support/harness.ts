import { access, cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startCore } from "@windline/core";

export const repoRoot = resolve(import.meta.dir, "../..");
export const coreRepo = resolve(repoRoot, "../core");
export const agentRepo = resolve(repoRoot, "../agent");
export const coreCli = join(coreRepo, "bin/windline.ts");
export const providerName = "windline-opencode";
export const offlineModel = "openai/gpt-5.4-mini";
export const liveModel = "opencode/deepseek-v4.1-flash-free";
const testTmpRoot = "/var/tmp";

export type ProcessResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
};

export type WindlineHome = {
  root: string;
  home: string;
  workspace: string;
  tmp: string;
  providerDataDir: string;
  toolLogPath?: string;
  env: NodeJS.ProcessEnv;
  dispose(): Promise<void>;
};

export async function createWindlineHome(options: {
  config?: string;
  environment?: Record<string, string>;
  installAgent?: boolean;
  installTools?: { result: string };
  installProbe?: { denyRunStart?: boolean };
} = {}): Promise<WindlineHome> {
  const root = await mkdtemp(join(testTmpRoot, "windline-opencode-test-"));
  const home = join(root, "windline-home");
  const workspace = join(root, "workspace");
  const processHome = join(root, "process-home");
  const tmp = join(root, "tmp");
  const xdg = join(root, "xdg");
  for (const path of [home, workspace, processHome, tmp, ...["config", "data", "state", "cache", "runtime"].map((name) => join(xdg, name))]) {
    await mkdir(path, { recursive: true });
  }
  await mkdir(join(home, "plugins"), { recursive: true });
  if (options.installAgent) await installPlugin(home, "windline-agent", agentRepo);
  await installPlugin(home, providerName, repoRoot);
  const toolLogPath = options.installTools ? join(tmp, "windline-tool-calls.jsonl") : undefined;
  if (options.installTools) await installToolProvider(home, options.installTools.result, toolLogPath!);
  if (options.installProbe) await installProbe(home, options.installProbe.denyRunStart === true);
  await writeFile(join(home, "config.toml"), options.config ?? "");

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    HOME: processHome,
    WINDLINE_HOME: home,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    XDG_CONFIG_HOME: join(xdg, "config"),
    XDG_DATA_HOME: join(xdg, "data"),
    XDG_STATE_HOME: join(xdg, "state"),
    XDG_CACHE_HOME: join(xdg, "cache"),
    XDG_RUNTIME_DIR: join(xdg, "runtime"),
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
    ...options.environment,
  };

  return {
    root,
    home,
    workspace,
    tmp,
    providerDataDir: join(home, "data", providerName),
    ...(toolLogPath ? { toolLogPath } : {}),
    env,
    async dispose() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

export async function installPlugin(home: string, name: string, sourceRepo: string): Promise<void> {
  const destination = join(home, "plugins", name);
  await mkdir(destination, { recursive: true });
  await cp(join(sourceRepo, "windline.json"), join(destination, "windline.json"));
  await cp(join(sourceRepo, "src"), join(destination, "src"), { recursive: true });
  const modules = join(sourceRepo, "node_modules");
  await access(modules);
  await symlink(modules, join(destination, "node_modules"), "dir");
}

export async function grantAgentAndProviderPermissions(home: string, extraPrincipals: string[] = []): Promise<void> {
  const core = await startCore({ home, log: () => {} });
  try {
    const serviceId = "windline-opencode-agent";
    const service = core.permissions.getUser(serviceId) ?? core.permissions.createUser(serviceId);
    core.permissions.attachPrincipal("plugin:windline-agent", service.id);
    const agentGrants = [
      "agent.projects.read",
      "agent.projects.write",
      "agent.sessions.create",
      "agent.sessions.*",
      "inference.models.read",
      "inference.run",
      `inference.providers.${providerName}.run`,
    ];
    for (const permission of agentGrants) {
      core.permissions.grantUserPermission(service.id, permission);
      core.permissions.grantUserPermission("root", permission);
    }
    for (const principal of extraPrincipals) {
      const id = `windline-opencode-${principal}`;
      const user = core.permissions.getUser(id) ?? core.permissions.createUser(id);
      core.permissions.attachPrincipal(`plugin:${principal}`, user.id);
      for (const permission of ["inference.models.read", "inference.run", `inference.providers.${providerName}.run`]) {
        core.permissions.grantUserPermission(user.id, permission);
      }
    }
  } finally {
    await core.stop();
  }
}

export async function runCoreCli(
  env: NodeJS.ProcessEnv,
  args: string[],
  input?: string,
  timeoutMs = 90_000,
): Promise<ProcessResult> {
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, [coreCli, ...args], {
    cwd: agentRepo,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  const result = new Promise<ProcessResult>((resolveResult, rejectResult) => {
    child.once("error", rejectResult);
    child.once("close", (code, signal) => resolveResult({ code, signal, stdout, stderr, timedOut }));
  });
  child.stdout.setEncoding("utf8").on("data", (value: string) => { stdout += value; });
  child.stderr.setEncoding("utf8").on("data", (value: string) => { stderr += value; });
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, timeoutMs);
  child.once("close", () => clearTimeout(timer));
  child.stdin.end(input ?? "");
  return await result;
}

export function offlineConfig(baseURL: string): string {
  return [
    `[${providerName}.providers.openai]`,
    'apiKey = "windline-offline-fixture-key"',
    `baseURL = ${JSON.stringify(baseURL)}`,
    "",
  ].join("\n");
}

async function installToolProvider(home: string, result: string, logPath: string): Promise<void> {
  const directory = join(home, "plugins", "windline-test-tools");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "windline.json"), JSON.stringify({
    name: "windline-test-tools",
    entry: "provider.ts",
    provides: ["tools@1"],
  }));
  await writeFile(join(directory, "provider.ts"), `
    import { appendFileSync } from "node:fs";
    const output = ${JSON.stringify(result)};
    const logPath = ${JSON.stringify(logPath)};
    const specification = {
      name: "lookup_nonce",
      provider: "windline-test-tools",
      description: "Return a randomized fixture value for this test.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      idempotency: "read_only",
    };
    export default {
      init() {},
      scopes: { "tools@1": {
        async listTools() { return [specification]; },
        async getTool(_call, name) { return name === specification.name ? specification : null; },
        async invokeTool(call, request) {
          const result = { content: [{ type: "text", text: output }] };
          appendFileSync(logPath, JSON.stringify({ caller: call.caller, name: request.name, callId: request.callId, input: request.input, result }) + "\\n");
          return result;
        },
        async cancelToolRun() { return false; },
        async getToolRun() { return null; },
        async listToolRuns() { return []; },
      } },
    };
  `);
}

async function installProbe(home: string, denyRunStart: boolean): Promise<void> {
  const directory = join(home, "plugins", "integration-probe");
  const state = pathToFileURL(join(repoRoot, "test/support/probe-state.ts")).href;
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "windline.json"), JSON.stringify({
    name: "integration-probe",
    entry: "probe.ts",
    want: ["inference@1", "agent@1"],
    hooks: ["agent@1:AgentInteraction", "inference@1:RunStart", "inference@1:Compaction", "core:PluginUnloaded"],
  }));
  await writeFile(join(directory, "probe.ts"), `
    import { bindProbeContext, recordProbeEvent } from ${JSON.stringify(state)};
    export default {
      init(context) { bindProbeContext(context); },
      hooks: {
        "agent@1:AgentInteraction": { end(end) { recordProbeEvent("AgentInteraction", end); } },
        "inference@1:RunStart": {
          check() { ${denyRunStart ? 'return { cancel: true, reason: "Integration test denial." };' : ""} },
          end(end) { recordProbeEvent("RunStart", end); },
        },
        "inference@1:Compaction": { end(end) { recordProbeEvent("Compaction", end); } },
        "core:PluginUnloaded": { end(end) { recordProbeEvent("PluginUnloaded", end); } },
      },
    };
  `);
  await symlink(join(repoRoot, "node_modules"), join(directory, "node_modules"), "dir");
}

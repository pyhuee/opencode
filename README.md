# @windline/opencode

`windline-opencode` provides Windline's `inference@1` scope through the Promise API in `@opencode/sdk` 2.5.1. It embeds OpenCode in a private Bun child for each provider job. It does not launch the `opencode` CLI or connect to a shared OpenCode server.

## Local setup

This checkout expects the sibling `../core` and `../agent` repositories. Build the Core SDK and install the three checkouts:

```sh
(cd ../core && bun install && bun run build:sdk)
(cd ../agent && bun install)
bun install
```

Copy both plugins into a Windline home and link their installed dependencies. Run these commands from this repository root:

```sh
export WINDLINE_HOME="$(mktemp -d /var/tmp/windline-opencode-home.XXXXXX)"
mkdir -p "$WINDLINE_HOME/plugins/windline-agent" "$WINDLINE_HOME/plugins/windline-opencode"
cp -R ../agent/windline.json ../agent/src "$WINDLINE_HOME/plugins/windline-agent/"
cp -R windline.json src "$WINDLINE_HOME/plugins/windline-opencode/"
ln -s "$(cd ../agent && pwd)/node_modules" "$WINDLINE_HOME/plugins/windline-agent/node_modules"
ln -s "$(pwd)/node_modules" "$WINDLINE_HOME/plugins/windline-opencode/node_modules"
```

Core discovers plugins from directories under `plugins/`. The links let those copied plugin directories use the dependencies installed in the sibling checkouts.

Validate the isolated Windline home and confirm Core loads the provider:

```sh
bun ../core/bin/windline.ts config validate
bun ../core/bin/windline.ts plugin list
```

## Provider configuration and credentials

The plugin config is under `[windline-opencode]` in `$WINDLINE_HOME/config.toml`. `handoffTokenCap` defaults to 16,000 tokens and accepts 1,024 to 64,000. `sessionCacheTtlDays` defaults to 30 days and accepts 1 to 365.

Credentials are configured per OpenCode provider ID. For example:

```toml
[windline-opencode]
handoffTokenCap = 16000
sessionCacheTtlDays = 30

[windline-opencode.providers.openai]
apiKeyEnv = "OPENAI_API_KEY"
# Instead of apiKeyEnv, use one of:
# apiKey = "..."
# apiKeySecret = "secret:openai-key" # Secret managed through secret@1.
# baseURL = "https://gateway.example/v1"
```

Set the value of `OPENAI_API_KEY` in the environment that starts Core. `apiKeyEnv` names a variable; it is not the credential itself. `apiKeySecret` uses `secret:<id>` or `secret:<id>:<secret-provider>` to name a Windline secret. `apiKey` is accepted, but puts the key in Windline config. Use an environment variable or secret when possible. `baseURL` applies to that provider entry; use HTTPS, or HTTP only for a loopback host.

The plugin uses only credentials explicitly configured for the selected OpenCode provider or a Windline secret scoped to this plugin and provider. It does not import the host OpenCode account database, CLI login, or credentials from another configured provider. The built-in `opencode` provider can expose free models without a key, subject to its current availability and usage limits.

## OpenCode provider commands

Core dispatches the plugin's CLI commands by its short name:

```sh
bun ../core/bin/windline.ts plugin opencode status
bun ../core/bin/windline.ts plugin opencode models
bun ../core/bin/windline.ts plugin opencode login
bun ../core/bin/windline.ts plugin opencode logout
```

Check `models` before selecting a model. The exact free model used in the local OpenCode 2.5.1 capture was `opencode/deepseek-v4.1-flash-free`. Model catalogs and free usage limits can change. Select that exact ID only if `models` currently lists it. If it is missing or unavailable, choose another model explicitly; the provider must not silently substitute a model. `status`, `login`, and `logout` are intended to manage API keys stored as plugin-scoped Windline secrets, not the host CLI profile or OpenCode OAuth state.

**Follow-up verification:** the plugin entrypoint and CLI implementation are not present in this checkout yet. Confirm whether `login` needs a provider ID, how it collects and stores a key, what `status` reports, and the commands' JSON output and exit codes against the finished implementation.

## Agent CLI and permissions

Core checks permissions at call time. Manifest declarations do not grant access. The Agent CLI runs under Core's `root` user and delegates Agent and inference calls through the `plugin:windline-agent` principal. Attach that principal to a service user in this Windline home, then grant both the service user and `root` the permissions needed by the CLI flow:

```text
agent.projects.read
agent.projects.write
agent.sessions.create
agent.sessions.*
inference.models.read
inference.run
inference.providers.windline-opencode.run
```

`inference.native_tools.use` is not needed for the default configuration because OpenCode's native tools are disabled. Do not grant it unless a later provider configuration explicitly enables unmediated native tools.

The following example provisions the service principal in the selected Windline home. Run it from this checkout after installing the sibling Core package:

```sh
bun - <<'TS'
import { startCore } from "@windline/core";

const home = process.env.WINDLINE_HOME;
if (!home) throw new Error("Set WINDLINE_HOME before granting plugin permissions.");
const core = await startCore({ home });
try {
  const serviceId = "windline-agent-service";
  const service = core.permissions.getUser(serviceId) ?? core.permissions.createUser(serviceId);
  if (core.permissions.resolvePrincipal("plugin:windline-agent") !== service.id) {
    core.permissions.attachPrincipal("plugin:windline-agent", service.id);
  }

  const grants = [
    "agent.projects.read",
    "agent.projects.write",
    "agent.sessions.create",
    "agent.sessions.*",
    "inference.models.read",
    "inference.run",
    "inference.providers.windline-opencode.run",
  ];
  for (const permission of grants) {
    core.permissions.grantUserPermission(service.id, permission);
    core.permissions.grantUserPermission("root", permission);
  }
} finally {
  await core.stop();
}
TS
```

List the provider's models first, then create a project and session with the provider and model explicitly selected. Each command below is a separate Core process; `send` adds one turn and `resume` reads later turns from stdin:

```sh
bun ../core/bin/windline.ts plugin opencode models
bun ../core/bin/windline.ts plugin agent project create \
  --name demo --workspace "$PWD" \
  --provider windline-opencode --model opencode/deepseek-v4.1-flash-free --json
# Use the project ID printed above.
bun ../core/bin/windline.ts plugin agent session create \
  --project PROJECT_ID --title "OpenCode conversation" --json
# Use the session ID printed above.
bun ../core/bin/windline.ts plugin agent session send SESSION_ID "Summarize this workspace"
bun ../core/bin/windline.ts plugin agent session resume SESSION_ID <<'EOF'
Continue from the previous answer.
EOF
```

The Agent CLI does not pick a provider or model when none is configured. Set the exact model on the project or session, or use `--provider` and `--model` during creation. `session resume` reads one follow-up message per line and exits on EOF.

## Session handoff, tools, and compaction

The adapter keeps a private OpenCode session cache per Windline session under the plugin data directory. It checks the handoff history, model, workspace, prompt, tools, and compaction boundary before resuming. On a cache miss or a changed transcript, it creates a new OpenCode session and mechanically includes the whole prior entries that fit the handoff budget. The default history cap is 16,000 tokens; it can be changed with `handoffTokenCap`. Untrusted history is marked as quoted content. Earlier binary attachments are represented by labels; binary data is resolved only for the current turn.

Each provider job runs in its own Bun IPC child with a private SQLite database for its OpenCode session. OpenCode's automatic and background compaction are disabled and its retained-message setting is zero. Explicit `inference@1` compaction runs against the cached session; OpenCode's readable summary is returned when available. If a compaction result is opaque, the report keeps an opaque boundary and a later cross-provider handoff falls back to Windline's canonical transcript. Same-provider calls can keep using the compacted native session.

Windline tools are registered as job-scoped OpenCode plugin tools. Their plugin callbacks call Windline's `tools@1` bridge directly. The adapter does not expose shell, file, or other OpenCode native tools, including the built-in `code` agent/mode. Windline tool calls continue through Core's tool permissions and mediation.

Current intended capabilities include streamed text and reasoning, Windline tool calls, structured JSON Schema output, and current-turn file or image attachments. Attachment bytes are resolved through the `inference@1` attachment callback only when needed; the OpenCode SDK receives them as data URLs. A model or upstream provider must support structured output or a given attachment format for the request to succeed.

## Tests and isolation

The intended local checks are:

```sh
(cd ../core && bun run build:sdk)
bun run typecheck
bun test
```

Run provider tests with a scratch home and temporary directory under `/var/tmp`, and point every XDG path at that scratch area. For example:

```sh
scratch="$(mktemp -d /var/tmp/windline-opencode.XXXXXX)"
mkdir -p "$scratch"/{home,tmp,config,data,cache,state,runtime,config-dirs,data-dirs}
chmod 700 "$scratch/runtime"
env \
  HOME="$scratch/home" TMPDIR="$scratch/tmp" \
  XDG_CONFIG_HOME="$scratch/config" XDG_DATA_HOME="$scratch/data" \
  XDG_CACHE_HOME="$scratch/cache" XDG_STATE_HOME="$scratch/state" \
  XDG_RUNTIME_DIR="$scratch/runtime" \
  XDG_CONFIG_DIRS="$scratch/config-dirs" XDG_DATA_DIRS="$scratch/data-dirs" \
  bun test
```

Do not run the OpenCode CLI or a live model request against a regular user home for these checks. The SDK is embedded in-process inside the private child and does not need a shared OpenCode service. The adapter must not read, write, or migrate the host `opencode.db` or global OpenCode config.

**Follow-up verification:** this checkout has test support fixtures but no test cases yet. Test coverage, whether tests spawn the provider child, and the final test command are unverified. Add and verify isolated coverage for plugin load, model listing, configured credentials, streaming, tool callbacks, structured output, attachments, compaction, handoff/resume, and Agent CLI send/resume before treating this section as final.

## Limits

- The OpenCode model catalog and free tier are upstream services and may change or rate-limit requests. The provider does not choose a replacement model on failure.
- Native OpenCode tools and the `code` agent/mode are disabled. OpenCode's own interactive permission UI is not part of Windline's flow.
- Provider credentials are supplied only through the plugin's explicit per-provider config or Windline secret lookup. Host OpenCode CLI login and shared service state are outside the adapter.
- This adapter embeds the OpenCode 2.5.1 Promise SDK. It does not implement ACP or shell out to the OpenCode CLI.

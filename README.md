# @windline/opencode

`windline-opencode` provides Windline's `inference@1` scope through the Promise API in `@opencode/sdk` 2.5.1. Each job runs OpenCode in an isolated Bun child with a private database under the plugin data directory. The adapter does not launch the OpenCode CLI or use its account database, global config, or shared server.

## Local setup

This checkout expects sibling `../core` and `../agent` repositories. Build the Core SDK and install the three checkouts:

```sh
(cd ../core && bun install && bun run build:sdk)
(cd ../agent && bun install)
bun install
```

Install both plugins in a separate Windline home. Run from this repository root:

```sh
export WINDLINE_HOME="$(mktemp -d /var/tmp/windline-opencode-home.XXXXXX)"
mkdir -p "$WINDLINE_HOME/plugins/windline-agent" "$WINDLINE_HOME/plugins/windline-opencode"
touch "$WINDLINE_HOME/config.toml"
cp -R ../agent/windline.json ../agent/src "$WINDLINE_HOME/plugins/windline-agent/"
cp -R windline.json src "$WINDLINE_HOME/plugins/windline-opencode/"
ln -s "$(cd ../agent && pwd)/node_modules" "$WINDLINE_HOME/plugins/windline-agent/node_modules"
ln -s "$(pwd)/node_modules" "$WINDLINE_HOME/plugins/windline-opencode/node_modules"
```

Core discovers plugins under `plugins/`. The links let each copied plugin use dependencies from its checkout. Validate the new home:

```sh
bun ../core/bin/windline.ts config validate
bun ../core/bin/windline.ts plugin list
```

## Provider configuration and credentials

Plugin settings go under `[windline-opencode]` in `$WINDLINE_HOME/config.toml`. `handoffTokenCap` defaults to 16,000 tokens (range 1,024–64,000); `sessionCacheTtlDays` defaults to 30 days (range 1–365).

Credentials are configured per OpenCode provider ID. Use at most one key source per provider:

```toml
[windline-opencode]
handoffTokenCap = 16000
sessionCacheTtlDays = 30

[windline-opencode.providers.openai]
apiKeyEnv = "OPENAI_API_KEY"
# Optional: uncomment only when intentionally routing this provider to an endpoint you trust.
# baseURL = "https://gateway.example/v1"
# Instead of apiKeyEnv, you may use one of these:
# apiKey = "<provider-api-key>"
# apiKeySecret = "secret:<id>" # Or secret:<id>:<secret-provider> through secret@1.
```

`apiKeyEnv` names a variable in the process that starts Core. `apiKey` is stored literally in Windline config. `apiKeySecret` refers to a Windline secret as `secret:<id>` or `secret:<id>:<secret-provider>`. A configured `baseURL` must use HTTPS (or HTTP on loopback) and cannot contain credentials, a query, or a fragment. When set, the provider key is sent to that endpoint.

## Runtime settings

The provider exposes `settings@1` with a configured handoff history token cap and a live switch for accepting new inference runs. Saving the cap applies it to subsequent runs. Turning off new runs rejects new inference calls while active runs and model discovery continue. Only these two non-secret overrides persist across plugin and Core restarts in `data/windline-opencode/settings.json`; the directory is mode `0700` and the file is mode `0600`. Clearing the cap restores its startup config value or the 16,000-token default; clearing the live switch re-enables inference. Runtime settings do not rewrite `config.toml`. Settings clients need `settings.providers.windline-opencode.read` and `settings.providers.windline-opencode.write`, delegated to this provider. API keys, provider auth settings, and isolation paths are not exposed by `settings@1`.

The pinned free model, `opencode/deepseek-v4.1-flash-free`, needs no login. For a provider that requires a key, `login` is an alternative to configuring a key source. The plugin uses only the selected provider's configured key or its own stored key; it does not import host OpenCode credentials. `secret@1` is used only for `apiKeySecret`.

The `login` command reads the key from hidden terminal input or stdin, never from an argument. It stores plaintext JSON in the plugin data directory's `auth/` folder. The folder uses mode `0700` and the key file `0600`; the stored key is not encrypted. A literal `apiKey` in `config.toml` is also plaintext. Use `apiKeyEnv` or `apiKeySecret` when you do not want the key in config.

## OpenCode provider commands and model selection

Core dispatches provider commands by the short name `opencode`:

```sh
bun ../core/bin/windline.ts plugin opencode models
bun ../core/bin/windline.ts plugin opencode status openai --json
bun ../core/bin/windline.ts plugin opencode logout openai --json
# Alternative to configuring a key source for this provider:
bun ../core/bin/windline.ts plugin opencode login openai
```

`models` returns the SDK 2.5.1 bundled catalog after provider plugins activate. The SDK is created with `models.fetch: false`, so discovery does not refresh the catalog over the network. A listed model may still need credentials, be unavailable, or have no remaining quota. Free catalog entries and their upstream limits can change.

Model IDs use the exact form `provider/model` or `provider/model#variant`, with provider and model IDs from `models`. For example, the pinned free model is `opencode/deepseek-v4.1-flash-free`. An explicit `#variant` selects that catalog variant and cannot be combined with a reasoning effort. When an effort is requested, the adapter chooses the next supported level at or above it; if the request exceeds the model's highest supported level, it uses that highest level. If the catalog exposes no recognized effort variants, the request has no effect and the result omits `effortUsed`.

Windline's `fast` flag is accepted but does not select a paid tier or otherwise alter the OpenCode request. To use another tier, select that model explicitly and configure the provider's credentials.

`status [provider-id] --json` reports whether a configured or locally stored credential is available without exposing key material:

```json
{"providers":[{"provider":"openai","configured":true}]}
```

`logout [provider-id] --json` removes only plugin-local keys. Without a provider ID, it removes all locally stored keys. Configured keys and secrets are not changed.

## Agent CLI and permissions

Core checks permissions at call time; manifest declarations do not grant access. Agent CLI operations run as Core's `root` user and inference calls use the `plugin:windline-agent` principal. Attach that principal to a service user and grant both the service user and `root`:

```text
agent.projects.read
agent.projects.write
agent.sessions.create
agent.sessions.*
inference.models.read
inference.run
inference.providers.windline-opencode.run
```

This provisions those grants in the selected Windline home:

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
    "agent.projects.read", "agent.projects.write", "agent.sessions.create", "agent.sessions.*",
    "inference.models.read", "inference.run", "inference.providers.windline-opencode.run",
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

List models, then create a project and session with the provider and exact model. A workspace path is metadata; it does not grant the model filesystem access. This example needs no workspace tools:

```sh
bun ../core/bin/windline.ts plugin opencode models
bun ../core/bin/windline.ts plugin agent project create \
  --name demo --workspace "$PWD" \
  --provider windline-opencode --model opencode/deepseek-v4.1-flash-free --json
# Use the project ID printed above.
bun ../core/bin/windline.ts plugin agent session create \
  --project PROJECT_ID --title "OpenCode conversation" \
  --provider windline-opencode --model opencode/deepseek-v4.1-flash-free --json
# Use the session ID printed above.
bun ../core/bin/windline.ts plugin agent session send SESSION_ID "Reply with exactly READY."
bun ../core/bin/windline.ts plugin agent session resume SESSION_ID <<'EOF'
Reply with exactly READY again.
EOF
```

`session resume` reads one follow-up per line and exits on EOF. Agent asks before each registered Windline tool call. OpenCode built-ins are disabled by default.

## Built-in tools

To enable OpenCode built-ins, grant `inference.native_tools.use` to both the session user and the Agent service user. Enable both settings below in the Windline home configuration. This example excludes shell access and file changes.

```toml
[windline-agent]
allowUnmediatedNativeTools = true

[windline-opencode]
allowNativeTools = true
disabledTools = ["shell", "write", "edit", "patch", "opencode_worktree_create", "opencode_worktree_remove"]
```

Windline reads the built-in tool registry from the installed OpenCode SDK in an isolated worker. With native tools enabled, an omitted or empty `disabledTools` list makes **every registered built-in eligible**, including tools added by later SDK versions. The provider reports enabled names through `getCapabilities`. Use exact tool IDs to exclude individual built-ins. Unknown names have no effect. Model and provider support can further limit what is available.

The installed SDK reported the following IDs during testing.

| Category | Built-ins |
| --- | --- |
| Files and commands | `read`, `glob`, `grep`, `shell`, `edit`, `write`, `patch` |
| Web and skills | `webfetch`, `websearch`, `skill` |
| Questions, delegation and models | `question`, `subagent`, `opencode_models`, `classify` |
| Media | `generate_image`, `generate_video` |
| Sessions | `opencode_session_rename`, `opencode_session_move`, `opencode_session_interrupt` |
| Worktrees | `opencode_worktree_create`, `opencode_worktree_list`, `opencode_worktree_remove` |
| MCP | `opencode_list_mcp_events`, `opencode_list_mcp_resources`, `opencode_read_mcp_resource` |

Windline removes disabled tools before the model request. Each remaining built-in waits for an `AgentInteraction` approval before execution. An approved `question` also asks for the user's answer through Agent. Direct inference callers supply `allowNativeTools: true` and `requestApproval` to expose built-ins, plus `requestUserInput` to answer questions. The adapter dismisses unanswered questions. OpenCode still operates in its private workspace and uses the configured provider. Model-specific tools may need compatible models, credentials or a Git workspace.

## Sessions, media, and compaction

The adapter resumes an OpenCode session only when its model, workspace, system prompt, tool definitions, and Windline handoff still match. Otherwise it starts a new native session and imports selected whole handoff entries in transcript order. The history cap defaults to 16,000 tokens and is bounded by the model context window, leaving room for new input. Omitted entry IDs are listed in the handoff header; imported history is marked untrusted. Earlier attachment bytes are not replayed and appear only as labels.

Current-turn image and file attachments are forwarded as MIME-typed data URIs. Each attachment is limited to 20 MiB. The model and provider must support the attachment's media type; `supportsImages` reflects image input advertised in the catalog. Only current-turn media bytes are sent.

OpenCode project discovery, instruction files, automations and automatic/background compaction are disabled. The provider supports structured output by asking for JSON matching the supplied schema, then parsing and validating the response with JSON Schema 2020. Invalid JSON or schema mismatches return a provider error; the schema does not guarantee upstream model compliance.

Explicit native compaction uses a compatible cached session and a built-in instruction to summarize earlier conversation. It reports `owner: "harness"`, provider `windline-opencode`, and the last seen handoff entry as its boundary. If OpenCode returns no readable summary, the report has `summary: null`; the adapter does not make a second summarization request. Caller-supplied compaction instructions are unsupported and make compaction unavailable. A matching Windline compaction can continue in the same native session; an incompatible one rebuilds from the handoff under the history budget.

## Testing

The offline suite uses temporary Windline homes and a loopback OpenAI-compatible fixture. It does not need a provider account or contact an external model endpoint. Set the home, temporary directory, and XDG paths to scratch locations; Core also requires `config.toml` in the selected home:

```sh
scratch="$(mktemp -d /var/tmp/windline-opencode-tests.XXXXXX)"
mkdir -p "$scratch"/{home,windline,tmp,config,data,cache,state,runtime,config-dirs,data-dirs}
chmod 700 "$scratch/runtime"
touch "$scratch/windline/config.toml"
export HOME="$scratch/home"
export WINDLINE_HOME="$scratch/windline"
export TMPDIR="$scratch/tmp"
export XDG_CONFIG_HOME="$scratch/config"
export XDG_DATA_HOME="$scratch/data"
export XDG_CACHE_HOME="$scratch/cache"
export XDG_STATE_HOME="$scratch/state"
export XDG_RUNTIME_DIR="$scratch/runtime"
export XDG_CONFIG_DIRS="$scratch/config-dirs"
export XDG_DATA_DIRS="$scratch/data-dirs"

(cd ../core && bun run build:sdk)
bun run typecheck
bun test
```

Live tests are opt-in and send requests to the pinned free model. They require that the model appears in the catalog and that its upstream service is reachable; listing it does not establish quota or availability. No login is needed for this pinned model. The live compaction case needs both flags:

```sh
WINDLINE_OPENCODE_LIVE=1 bun test test/live.test.ts
WINDLINE_OPENCODE_LIVE=1 WINDLINE_OPENCODE_LIVE_COMPACT=1 bun test test/live.test.ts
```

Free usage can be rate-limited. A provider `429` is returned as a rate-limit error; the adapter does not automatically retry it.

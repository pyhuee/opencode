# @windline/opencode

`windline-opencode` provides Windline's `inference@1` scope through the Promise API in `@opencode/sdk` 2.5.1. Each provider job runs OpenCode in an isolated Bun child with a private database under the plugin data directory. The adapter does not launch the OpenCode CLI, use its account database, or connect to a shared OpenCode server.

## Local setup

This checkout expects the sibling `../core` and `../agent` repositories. Build the Core SDK and install the three checkouts:

```sh
(cd ../core && bun install && bun run build:sdk)
(cd ../agent && bun install)
bun install
```

Install both plugins in a separate Windline home. Run these commands from this repository root:

```sh
export WINDLINE_HOME="$(mktemp -d /var/tmp/windline-opencode-home.XXXXXX)"
mkdir -p "$WINDLINE_HOME/plugins/windline-agent" "$WINDLINE_HOME/plugins/windline-opencode"
touch "$WINDLINE_HOME/config.toml"
cp -R ../agent/windline.json ../agent/src "$WINDLINE_HOME/plugins/windline-agent/"
cp -R windline.json src "$WINDLINE_HOME/plugins/windline-opencode/"
ln -s "$(cd ../agent && pwd)/node_modules" "$WINDLINE_HOME/plugins/windline-agent/node_modules"
ln -s "$(pwd)/node_modules" "$WINDLINE_HOME/plugins/windline-opencode/node_modules"
```

Core discovers plugins in directories under `plugins/`. The links let each copied plugin use dependencies installed in its sibling checkout. Create `config.toml` before validating a new home.

```sh
bun ../core/bin/windline.ts config validate
bun ../core/bin/windline.ts plugin list
```

## Provider configuration and credentials

The plugin config is under `[windline-opencode]` in `$WINDLINE_HOME/config.toml`. `handoffTokenCap` defaults to 16,000 tokens and accepts values from 1,024 to 64,000. `sessionCacheTtlDays` defaults to 30 days and accepts values from 1 to 365.

Credentials are configured per OpenCode provider ID. Choose at most one key source for each provider:

```toml
[windline-opencode]
handoffTokenCap = 16000
sessionCacheTtlDays = 30

[windline-opencode.providers.openai]
apiKeyEnv = "OPENAI_API_KEY"
baseURL = "https://gateway.example/v1"
# Use one of these instead of apiKeyEnv when appropriate:
# apiKey = "<provider-api-key>"
# apiKeySecret = "secret:<id>" # Or secret:<id>:<secret-provider> through secret@1.
```

`apiKeyEnv` names an environment variable in the process that starts Core. It does not contain the key. `apiKeySecret` refers to a Windline secret using `secret:<id>` or `secret:<id>:<secret-provider>`. `apiKey` places the key in Windline config. `baseURL` applies to that provider; it must use HTTPS, or HTTP on loopback, and cannot include credentials, a query, or a fragment.

The plugin uses only the credential configured for the selected provider or a key stored by its own `login` command. It does not import credentials from the host OpenCode account, the OpenCode CLI, or another configured provider. `secret@1` is used only when `apiKeySecret` is configured. `login` stores a local key directly and does not require `secret@1` or OAuth.

## OpenCode provider commands

Core dispatches provider commands by the plugin short name `opencode`:

```sh
bun ../core/bin/windline.ts plugin opencode models
bun ../core/bin/windline.ts plugin opencode login openai
bun ../core/bin/windline.ts plugin opencode status openai --json
bun ../core/bin/windline.ts plugin opencode logout openai --json
```

`login` requires a provider ID. It reads the key from stdin. In a terminal, input is hidden; when stdin is piped, it reads the first line. A key passed as a command argument is rejected. The key is stored under the plugin data directory in `auth/`; the directory has mode `0700` and the key file has mode `0600`. If config already defines a key source for that provider, `login` refuses to replace it.

`status [provider-id] --json` reports whether each selected provider has a usable configured or locally stored credential. It never includes key material:

```json
{"providers":[{"provider":"openai","configured":true}]}
```

`logout [provider-id] --json` removes only locally stored keys. With a provider ID, the result is `{"provider":"openai","loggedOut":true,"deleted":true}`. Without one, it removes all locally stored keys and returns `{"loggedOut":true,"removed":1}`. Configured keys and secrets are not changed; a provider can remain configured after logout if its config credential still resolves.

Check `models` before selecting a model. The free model pinned in the live test and observed in the OpenCode 2.5.1 capture is `opencode/deepseek-v4.1-flash-free`. The model list and free usage limits are controlled upstream and can change. The adapter does not silently select a replacement when a requested model is missing or unavailable.

## Agent CLI and permissions

Core checks permissions at call time; manifest declarations do not grant access. The Agent CLI runs as Core's `root` user and signs a delegation for `plugin:windline-agent`. Attach that plugin principal to a service user. Grant the permissions below to both `root` and the service user: Agent operations check the delegated user and calling plugin, and inference calls from Agent use the plugin principal.

```text
agent.projects.read
agent.projects.write
agent.sessions.create
agent.sessions.*
inference.models.read
inference.run
inference.providers.windline-opencode.run
```

The following example provisions those grants in the selected Windline home. Run it from this checkout after installing the sibling Core package:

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

List the models, then create a project and session with the provider and exact model selected. A project workspace path is metadata; it does not give the model file access. This example asks a prompt that needs no workspace tools:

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

`session resume` reads one follow-up message per line and exits on EOF. The OpenCode native shell, filesystem, and Code agent tools are disabled. Repository inspection requires Windline tools to be registered for the Agent run; the Agent passes their specifications and calls to inference in `opts.tools`, and this adapter routes them through Windline's tool bridge.

## Session history, tools, and compaction

OpenCode's native session is an internal cache under the plugin data directory. The adapter reuses it only when the model, workspace, system prompt, tool definitions, and handoff transcript still match. A compatible session continues with OpenCode's native history. If the cache is missing, expired, or incompatible, the adapter creates a new session and imports selected whole entries from the Windline handoff in transcript order. The default history cap is 16,000 tokens, configurable with `handoffTokenCap` from 1,024 to 64,000. Selection also respects the model context window and leaves room for the new input. Omitted entry IDs are listed in the handoff header. Earlier content is labeled as untrusted history; old attachment bytes are not replayed, and prior attachments are represented by labels. Current-turn attachment bytes are resolved only when needed.

Each provider job runs in its own Bun IPC child with a private SQLite database. OpenCode project discovery, instruction files, automations, built-in tools, and automatic and background compaction are disabled. Windline tools are exposed only when the caller supplies them through `opts.tools`; calls continue through Core and the `tools@1` provider's permissions. The provider reports `canDisableNativeTools: true`, `nativeToolsDisabled: true`, and an empty `unmediatedNativeTools` list. It does not offer OpenCode shell, file, or `code` agent tools.

The provider supports structured output by adding a JSON-only instruction and the requested schema to the prompt. It parses the response as JSON and validates the value against the schema with JSON Schema 2020 validation. Invalid JSON or a value that does not match the schema returns a provider error. This checks model output; it does not make an upstream model follow the schema.

The provider advertises native compaction support and disables OpenCode's automatic compaction. An explicit compaction runs on the cached native session and reports `owner: "harness"`, provider `windline-opencode`, and the last seen handoff entry as its boundary. When OpenCode returns readable summary text, that text is included in the report. If the native compaction is opaque, the report uses `summary: null` and does not trigger a second summarization request. A matching `windline-opencode` compaction lets the same native session continue; a different or incompatible compaction cannot be used as a cache match, so the adapter rebuilds from the caller's handoff under the history budget.

## Tests

The offline suite uses temporary Windline homes and a loopback OpenAI-compatible fixture. Set the default home, temporary directory, and all XDG locations to scratch paths before running it. Core requires a `config.toml` file in the selected home:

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

# The live test is opt-in and uses the pinned free model if it is in the catalog.
WINDLINE_OPENCODE_LIVE=1 bun test test/live.test.ts
# Set both flags to include the additional native compaction case.
WINDLINE_OPENCODE_LIVE=1 WINDLINE_OPENCODE_LIVE_COMPACT=1 bun test test/live.test.ts
```

The live test may use upstream free quota.

The adapter must not read, write, or migrate the host OpenCode database or global OpenCode config.

## Limits

- OpenCode's model catalog and free usage limits can change or be rate-limited. The adapter does not choose a fallback model.
- Native OpenCode shell, filesystem, and Code agent tools are disabled. Tool access must be supplied and mediated by Windline.
- Provider credentials come only from the selected provider's explicit config, its configured environment variable or secret reference, or the plugin-local `login` file. Host OpenCode login and shared service state are not used.
- This adapter embeds the OpenCode 2.5.1 Promise SDK. It does not implement ACP or shell out to the OpenCode CLI.

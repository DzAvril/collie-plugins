# Microsoft FreeHand (`freehand`)

Run [Microsoft FreeHand](https://github.com/microsoft/FreeHand) (`freehand-ai`) as a Collie ACP worker. The plugin wraps `freehand acp` over stdio with:

- **Direct Collie Web UI configuration** (zero local proxy, zero manual shell env vars): enter your Base URL, API key (`0600` `~/.collie/secrets.json`), and default model ID right inside Collie's plugin settings panel.
- Standard upstream provider support (Anthropic, OpenAI, OpenRouter, and custom OpenAI-compatible or Anthropic-compatible gateways).
- Native model-family protocol routing to keep prompt KV prefix caches intact.
- Automatic `/models` discovery (3s timeout with graceful fallback) for Collie's model and reasoning-effort picker, including native `none` (thinking disabled) on Anthropic/Chat endpoints.
- A lightweight workspace guardrail to prevent per-turn `/undo` snapshot timeouts in large non-git aggregation directories.
- Isolated runtime and state installation under the Collie plugin directory with traceless uninstall.

> **Security notice — no interactive approvals or sandbox:** FreeHand executes shell commands directly with your local user permissions and has no ACP permission-request prompt or built-in sandbox (`permissions.write_confirmation: "none"`). Collie's **Ask permissions** setting does **not** gate FreeHand's `bash` tool. Run FreeHand workers in a dedicated `git worktree`, a container/VM, or read-only review tasks rather than broad or untrusted workspaces.

## Requirements

- Collie v0.4.4+ (`collie plugin` schema v2 with `config_schema`, `type: "secret"`, `models_command`, `model_flag`, `effort_flag`, and `send_config_set_model: false`).
- Linux or macOS (or Linux under WSL2; upstream FreeHand does not support native Windows).
- Python >= 3.10 (and `uv`, `python3 -m venv`, or `pipx` for isolated installation of `freehand-ai`).

## Install & Uninstall

### Via Collie plugin pack (recommended)

```bash
collie plugin add https://github.com/lihuanyu0w0/collie-plugins --id freehand
```

Or from a local checkout:

```bash
collie plugin validate --strict ./plugins/freehand
collie plugin add ./plugins/freehand
```

`collie plugin add` previews permissions and lifecycle commands, then runs `scripts/install.sh` to:

1. Create an isolated virtual environment under `~/.collie/plugins/freehand/.state/venv` (using `uv` when available, or `python3 -m venv`; `--installer pipx` uses an isolated `PIPX_HOME` under `.state/pipx`).
2. Install `freehand-ai` without modifying system Python or global `~/.freehand`.
3. Isolate `FREEHAND_HOME` at `~/.collie/plugins/freehand/.state/home` (`0700`).
4. Write a managed launcher shim at `~/.local/bin/collie-freehand-acp`.

Check status with:

```bash
collie plugin doctor freehand
collie-freehand-acp --models --json
```

### Standalone scripts

```bash
./plugins/freehand/scripts/install.sh
./plugins/freehand/scripts/uninstall.sh
```

Both scripts accept `--state-dir DIR`, `--bin-dir DIR`, and `--dry-run`. `install.sh` also accepts `--installer auto|uv|venv|pipx`, `--package SPEC`, `--python BIN`, and `--upgrade`. `uninstall.sh` also accepts `--keep-state` and `--purge`.

### Traceless uninstall

```bash
collie plugin remove freehand --purge
```

`collie plugin remove freehand --purge` removes the isolated `.state/` directory, the managed `collie-freehand-acp` shim (carrying the `# managed-by: collie-plugin-freehand` marker), `~/.collie/freehand/config.json`, and the `plugin:freehand` entry in `~/.collie/secrets.json`. Without `--purge`, your saved config is preserved for future reinstalls. Uninstall never touches global `~/.freehand`, system Python, or unrelated binaries.

## Quick Setup (Zero Proxy, Zero Manual Env Vars)

### Option 1: Direct setup in Collie Web UI (3 fields)

Open **Collie Web UI -> Integrations -> Local Plugins -> FreeHand -> Config** and fill in:

1. **API Base URL (`api_base`)**: your gateway or provider base URL, e.g. `https://api.example.com/v1` (or `https://api.example.com`).
   - Trailing `/v1` is stripped automatically when routing to Anthropic Messages (the official Anthropic SDK appends `/v1/messages`).
   - Trailing `/v1` is added/preserved automatically when routing to OpenAI Responses or OpenAI-Compatible Chat.
   - Leave blank to use direct official upstream endpoints (`api.anthropic.com` / `api.openai.com`).
2. **API Key (`api_key`)**: your provider or gateway key.
   - Stored strictly in `0600` `~/.collie/secrets.json` under `plugin:freehand`.
   - Never written to `~/.collie/freehand/config.json`, never printed to logs/stdout/stderr, and never passed in CLI `argv` (injected only as child-process env `FREEHAND_API_KEY`).
3. **Default Model ID (`default_model`)**: any upstream or gateway model ID, e.g. `claude-opus-5-5`, `gpt-6.1-sol`, or `provider/model-id`.

Optional fields in the same form:

- **Protocol Mode (`provider`)**: `auto` (default, routes by model family), `anthropic`, `openai-responses`, `openai-chat`, `openrouter`, or `gateway`.
- **Default Reasoning Effort (`default_effort`)**: `high` (default), `medium`, `low`, `none` (natively disable thinking on Anthropic/Chat endpoints), `xhigh`, or `max`.
- **API Key Env Var (`api_key_env`)**: optional host env var name (e.g. `GATEWAY_API_KEY`) to reuse without re-entering a secret above.
- **Auto-Discover Models (`discover_models`)**: enabled by default; queries `/models` (supporting both `Bearer` and `x-api-key`, 3s timeout with graceful fallback) whenever a custom `api_base` and credentials are ready.
- **Workspace Snapshot Guardrail (`workspace_guard`)**: `strict` (default), `warn`, or `off`.

Click **Save**, then run `collie plugin doctor freehand` or spawn a FreeHand worker directly.

### Option 2: Hand off setup to a Collie agent (copy-paste prompt)

If you prefer not to edit files or forms manually, send this generic prompt to any Collie agent (replace the `<...>` placeholders with your own endpoint details):

```text
Please configure the open-source Collie `freehand` plugin for my custom model endpoint:

- Base URL: <YOUR_BASE_URL>           # e.g. https://api.example.com/v1
- API Key: <YOUR_API_KEY>             # store ONLY in ~/.collie/secrets.json (plugin:freehand.api_key)
- Default Model: <YOUR_MODEL_ID>      # e.g. claude-opus-5-5, gpt-6.1-sol, or provider/model-id
- Protocol Mode (optional): <auto|anthropic|openai-responses|openai-chat|openrouter|gateway>
- Default Effort (optional): <high|medium|low|none|xhigh|max>

Steps:
1. Check whether `freehand` is installed (`collie plugin info freehand`); if not, install it with:
   `collie plugin add https://github.com/lihuanyu0w0/collie-plugins --id freehand`
2. Save non-secret fields (`api_base`, `default_model`, `provider`, `default_effort`, `discover_models`, `workspace_guard`) to `~/.collie/freehand/config.json` (mode `0600`) and store `api_key` ONLY in `~/.collie/secrets.json` (mode `0600`) under `"plugin:freehand": {"api_key": "..."}` — never write the key into `config.json`, shell history, or logs.
3. Verify with `collie-freehand-acp --doctor` and `collie-freehand-acp --models --json`, and confirm the API key does not appear in any output.
```

## Configuration Precedence & Environment Variables

Settings are merged in strict priority order:

```text
CLI flags (--model, --effort)
  > explicit environment variables (FREEHAND_*)
    > ~/.collie/freehand/config.json + ~/.collie/secrets.json (plugin:freehand)
      > standard provider env vars (ANTHROPIC_API_KEY / OPENAI_API_KEY / OPENROUTER_API_KEY)
        > built-in defaults
```

Environment variables (useful for one-off overrides or headless setups):

| Variable | Purpose |
| --- | --- |
| `FREEHAND_API_KEY` | Direct API key override (also the env var injected from `secrets.json` `plugin:freehand.api_key`). |
| `FREEHAND_API_KEY_ENV` | Custom env var name holding a gateway key (e.g. `GATEWAY_API_KEY`). Overrides `secrets.json` and `config.json`. |
| `FREEHAND_PROVIDER` | Routing mode: `auto` (default), `anthropic`, `openai-responses`, `openai-chat`, `openrouter`, or `gateway`. |
| `FREEHAND_API_BASE` | Custom OpenAI-compatible or unified gateway base URL (e.g. `https://api.example.com/v1`, `http://127.0.0.1:4000/v1`, `http://127.0.0.1:11434/v1`). |
| `FREEHAND_ANTHROPIC_API_BASE` | Optional Anthropic Messages base URL override (also honors `ANTHROPIC_BASE_URL` when no custom `api_base` is set). |
| `FREEHAND_MODEL` | Default model ID when Collie does not pass `--model`. |
| `FREEHAND_EFFORT` | Default reasoning effort (`none`, `low`, `medium`, `high`, `xhigh`, `max`; `off` maps to `none`). |
| `FREEHAND_MODELS` | Optional comma-separated model IDs to advertise in `--models --json`. |
| `FREEHAND_DISCOVER_MODELS` | `1` / `0` override for `/models` probing (defaults to enabled when custom `api_base` + credentials are configured). |
| `FREEHAND_CONFIG_FILE` | Override path to plugin `config.json` (default: `${COLLIE_DIR}/freehand/config.json`). |
| `ANTHROPIC_API_KEY` | Direct Anthropic API key (fallback when no plugin secret or `FREEHAND_API_KEY*` is set). |
| `OPENAI_API_KEY` | Direct OpenAI API key (fallback when no plugin secret or `FREEHAND_API_KEY*` is set). |
| `OPENROUTER_API_KEY` | OpenRouter API key (fallback when no plugin secret or `FREEHAND_API_KEY*` is set). |

### CLI Examples

Anthropic direct:

```bash
export ANTHROPIC_API_KEY="sk-ant-..."
collie spawn --kind freehand --model claude-opus-5-5 --effort high "Review the latest commit."
```

OpenAI direct:

```bash
export OPENAI_API_KEY="sk-..."
collie spawn --kind freehand --model gpt-6.1-sol --effort high "Run the test suite and summarize failures."
```

OpenRouter:

```bash
export OPENROUTER_API_KEY="sk-or-..."
collie spawn --kind freehand --model anthropic/claude-opus-5.5 "Audit error handling in src/."
```

Unified multi-protocol gateway (e.g. LiteLLM serving Claude on Messages API and GPT on Responses API):

```bash
export FREEHAND_PROVIDER="gateway"
export FREEHAND_API_BASE="http://127.0.0.1:4000/v1"
export FREEHAND_API_KEY_ENV="GATEWAY_API_KEY"
export GATEWAY_API_KEY="..."
```

Anthropic-compatible gateway with thinking natively disabled (`effort=none`):

```bash
export FREEHAND_PROVIDER="anthropic"
export FREEHAND_API_BASE="https://api.example.com/v1"
export FREEHAND_MODEL="claude-opus-5-5"
export FREEHAND_EFFORT="none"
```

Local OpenAI-compatible server (e.g. Ollama or vLLM):

```bash
export FREEHAND_PROVIDER="openai-chat"
export FREEHAND_API_BASE="http://127.0.0.1:11434/v1"
export FREEHAND_MODEL="qwen3:32b"
export FREEHAND_MODELS="qwen3:32b"
```

## Native Protocol Routing & Prompt Cache Hygiene

In `auto` and `gateway` modes, `collie-freehand-acp` selects FreeHand's native wire protocol based on the model family:

- **Claude models (`claude-*`, `anthropic/*` on non-OpenRouter endpoints)** -> `--provider anthropic` (Anthropic Messages API). Trailing `/v1` on `api_base` is stripped automatically because the official `anthropic` SDK appends `/v1/messages`.
- **OpenAI models (`gpt-*`, `o1`, `o3`, `o4`, `codex-*`)** -> `--provider openai-responses` (OpenAI Responses API). Base URLs without a versioned path segment are normalized with `/v1`.
- **OpenRouter and third-party models (`gemini-*`, `deepseek-*`, `qwen*`, `kimi-*`, local servers)** -> `--provider openai-chat` (Chat Completions API), normalized with `/v1` when needed.

**Why this matters for KV prefix caching:** FreeHand appends periodic mid-conversation harness status updates (context meter, token count, elapsed time). Under `openai-responses`, FreeHand emits those notes with `role: "developer"`.

- Native OpenAI Responses keeps mid-conversation `developer` items inline in `input` alongside `prompt_cache_key`, preserving the cached prefix and encrypted reasoning items.
- Routing **Claude** through an OpenAI-to-Anthropic translation proxy instead of native Anthropic Messages commonly hoists every `developer` / `system` message out of the conversation stream and merges it into Anthropic's top-level `system` prompt. Mutating the top-level `system` prompt on each turn **invalidates the entire Anthropic KV prefix cache from token 0** and drops native ephemeral `cache_control` breakpoints and thinking signatures.
- Using `--provider anthropic` keeps `system` immutable, appends notes inside `messages`, and lets FreeHand place explicit `cache_control` breakpoints where earlier requests ended.

## Workspace Guardrail (`/undo` Snapshot Protection)

Before every turn, FreeHand records a private git checkpoint under `$FREEHAND_HOME/snapshots/` (`git add -A`, 30-second timeout) to power `/undo`. Inside a git repository or `git worktree`, FreeHand borrows objects via `objects/info/alternates` and respects `.gitignore`, so checkpoints are fast. In a large non-git aggregation workspace containing many subdirectories or nested repositories, however, FreeHand scans the entire tree and stalls waiting for the snapshot timeout.

Before launching `freehand acp`, `collie-freehand-acp` performs a fast bounded scan of `cwd` (O(limit), non-recursive):

1. If `cwd` is inside a git repository or `git worktree` (`.git` directory or worktree `.git` file), or is a small non-git directory, FreeHand starts immediately with zero extra overhead.
2. If `cwd` looks like a large non-git aggregation workspace (no root `.git`, and >= 3 nested git repos, >= 25 top-level subdirectories, or >= 60 top-level entries):
   - The wrapper first checks whether the installed `freehand` CLI advertises `--no-undo` and enables it automatically if available.
   - Otherwise, under the default `workspace_guard=strict`, it refuses to launch with an actionable message recommending a single repository or dedicated `git worktree`.

Guardrail controls:

- `workspace_guard` in Web UI / `FREEHAND_WORKSPACE_GUARD`: `strict` (default), `warn`, or `off`.
- `FREEHAND_ALLOW_LARGE_WORKSPACE=1`: downgrade a strict block to a warning for the current run.
- `FREEHAND_WORKSPACE_MAX_SUBDIRS` (default `25`), `FREEHAND_WORKSPACE_MAX_ENTRIES` (default `60`), `FREEHAND_WORKSPACE_MAX_NESTED_REPOS` (default `3`).
- `FREEHAND_NO_UNDO`: `auto` (default), `1` (request `--no-undo` when CLI supports it), or `0`.

## Dynamic Models (`--models [--json]`)

`agent.json` declares `"models_command": ["--models", "--json"]` and `"send_config_set_model": false` (because `freehand acp` applies model and reasoning effort via CLI flags at launch rather than ACP `session/set_config_option`).

Collie probes `collie-freehand-acp --models --json` to populate available models, per-model reasoning efforts (including `none` for Anthropic and Chat protocols), context windows, and the default model/effort from your Web UI config or environment overrides.

## Development & Tests

Run the offline automated test suite from this directory:

```bash
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s tests -v
# or: PYTHONDONTWRITEBYTECODE=1 pytest -o cache_dir=/tmp/pytest-freehand tests
```

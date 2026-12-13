# Microsoft FreeHand (`freehand`)

Run [Microsoft FreeHand](https://github.com/microsoft/FreeHand) (`freehand-ai`) as a Collie ACP worker. The plugin wraps `freehand acp` over stdio with:

- Standard upstream provider support (Anthropic, OpenAI, OpenRouter, custom OpenAI-compatible and Anthropic-compatible gateways).
- Native model-family protocol routing to keep prompt KV prefix caches intact.
- Dynamic `--models [--json]` discovery for Collie's model and reasoning-effort picker.
- A lightweight workspace guardrail to prevent per-turn `/undo` snapshot timeouts in large non-git aggregation directories.
- Isolated runtime and state installation under the Collie plugin directory with traceless uninstall.

> **Security notice — no interactive approvals or sandbox:** FreeHand executes shell commands directly with your local user permissions and has no ACP permission-request prompt or built-in sandbox (`permissions.write_confirmation: "none"`). Collie's **Ask permissions** setting does **not** gate FreeHand's `bash` tool. Run FreeHand workers in a dedicated `git worktree`, a container/VM, or read-only review tasks rather than broad or untrusted workspaces.

## Requirements

- Collie v0.4.4+ (`collie plugin` schema v2 with `models_command`, `model_flag`, `effort_flag`, and `send_config_set_model: false`).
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

Both scripts accept `--state-dir DIR`, `--bin-dir DIR`, and `--dry-run`. `install.sh` also accepts `--installer auto|uv|venv|pipx`, `--package SPEC`, `--python BIN`, and `--upgrade`.

### Traceless uninstall

```bash
collie plugin remove freehand --purge
```

Or run `./plugins/freehand/scripts/uninstall.sh` directly (pass `--keep-state` if you want to retain isolated session history in `.state/home`). Uninstall removes only the isolated `.state/` directory and the managed `collie-freehand-acp` shim carrying the `# managed-by: collie-plugin-freehand` marker; it never touches global `~/.freehand`, system Python, or unrelated binaries.

## Upstream Provider Configuration

Configure credentials and endpoints with standard environment variables on the Collie node that launches the worker. Never embed real API keys in `plugin.json` or `agent.json`.

| Variable | Purpose |
| --- | --- |
| `ANTHROPIC_API_KEY` | Direct Anthropic API key (or Anthropic-compatible gateway key). |
| `OPENAI_API_KEY` | Direct OpenAI API key (or shared OpenAI-compatible gateway key). |
| `OPENROUTER_API_KEY` | OpenRouter API key. |
| `FREEHAND_PROVIDER` | Routing mode: `auto` (default), `anthropic`, `openai-responses`, `openai-chat`, `openrouter`, or `gateway`. |
| `FREEHAND_API_BASE` | Custom OpenAI-compatible or unified gateway base URL (for example `http://127.0.0.1:4000/v1`, `https://openrouter.ai/api/v1`, `http://127.0.0.1:11434/v1`). |
| `FREEHAND_ANTHROPIC_API_BASE` | Optional Anthropic Messages base URL override (also honors `ANTHROPIC_BASE_URL`). |
| `FREEHAND_API_KEY_ENV` | Custom env var name holding a gateway key (for example `GATEWAY_API_KEY`). |
| `FREEHAND_MODEL` | Default model ID when Collie does not pass `--model`. |
| `FREEHAND_EFFORT` | Default reasoning effort (`none`, `low`, `medium`, `high`, `xhigh`, `max`; `off` maps to `none`). |
| `FREEHAND_MODELS` | Optional comma-separated model IDs to advertise in `--models --json`. |
| `FREEHAND_DISCOVER_MODELS` | Set to `1` to query `<api_base>/models` (3s timeout) when building `--models --json`. |

### Examples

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

Unified multi-protocol gateway (for example LiteLLM serving Claude on Messages API and GPT on Responses API):

```bash
export FREEHAND_PROVIDER="gateway"
export FREEHAND_API_BASE="http://127.0.0.1:4000/v1"
export FREEHAND_API_KEY_ENV="GATEWAY_API_KEY"
export GATEWAY_API_KEY="..."
```

Local OpenAI-compatible server (for example Ollama or vLLM):

```bash
export FREEHAND_PROVIDER="openai-chat"
export FREEHAND_API_BASE="http://127.0.0.1:11434/v1"
export FREEHAND_MODEL="qwen3:32b"
export FREEHAND_MODELS="qwen3:32b"
```

## Native Protocol Routing & Prompt Cache Hygiene

In `auto` and `gateway` modes, `collie-freehand-acp` selects FreeHand's native wire protocol based on the model family:

- **Claude models (`claude-*`, `anthropic/*` on non-OpenRouter endpoints)** -> `--provider anthropic` (Anthropic Messages API). Trailing `/v1` on a shared `FREEHAND_API_BASE` is stripped automatically because the official `anthropic` SDK appends `/v1/messages`.
- **OpenAI models (`gpt-*`, `o1`, `o3`, `o4`, `codex-*`)** -> `--provider openai-responses` (OpenAI Responses API).
- **OpenRouter and third-party models (`gemini-*`, `deepseek-*`, `qwen*`, `kimi-*`, local servers)** -> `--provider openai-chat` (Chat Completions API).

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
   - Otherwise, under the default `FREEHAND_WORKSPACE_GUARD=strict`, it refuses to launch with an actionable message recommending a single repository or dedicated `git worktree`.

Guardrail controls:

- `FREEHAND_WORKSPACE_GUARD`: `strict` (default), `warn`, or `off`.
- `FREEHAND_ALLOW_LARGE_WORKSPACE=1`: downgrade a strict block to a warning for the current run.
- `FREEHAND_WORKSPACE_MAX_SUBDIRS` (default `25`), `FREEHAND_WORKSPACE_MAX_ENTRIES` (default `60`), `FREEHAND_WORKSPACE_MAX_NESTED_REPOS` (default `3`).
- `FREEHAND_NO_UNDO`: `auto` (default), `1` (request `--no-undo` when CLI supports it), or `0`.

## Dynamic Models (`--models [--json]`)

`agent.json` declares `"models_command": ["--models", "--json"]` and `"send_config_set_model": false` (because `freehand acp` applies model and reasoning effort via CLI flags at launch rather than ACP `session/set_config_option`).

Collie probes `collie-freehand-acp --models --json` to populate available models, per-model reasoning efforts, context windows, and the default model tailored to your active credentials or `FREEHAND_MODELS` / `FREEHAND_MODEL`.

## Development & Tests

Run the offline automated test suite from this directory:

```bash
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s tests -v
# or: PYTHONDONTWRITEBYTECODE=1 pytest -o cache_dir=/tmp/pytest-freehand tests
```

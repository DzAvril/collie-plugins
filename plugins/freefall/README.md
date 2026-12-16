# Freefall (`freefall`)

Thin, on-demand desktop screen and voice agent plugin for [Collie](https://github.com/lihuanyu0w0/collie), wrapping the MIT-licensed [`walidboulanouar/freefall`](https://github.com/walidboulanouar/freefall) over MCP.

> **中文概要**：面向 Mac Node / 桌面端的极薄按需 Freefall 接入插件（纯 Python 3 标准库包装 + 独立 venv/uv 隔离安装 Python brain，不动 Collie 本体）。通过 `collie-freefall-mcp --emit-mcp-config` 产出单次临时 MCP 配置供 `claude --mcp-config <tmp>` 按需挂载，**绝不修改**全局 `~/.claude/settings.json`、`~/.codex/config.toml` 或全局 Python 环境；默认严格尊重 Freefall 自身安全门禁（`background` / `dry-run`、危险确认与密码隔离）。

## Why This Plugin Exists (适用场景)

- **High-level screen & voice desktop agent on demand**: exposes Freefall's planner, fast decision model, safety gate, and all 9 upstream MCP tools (`freefall_observe`, `freefall_run_task`, `freefall_task_status`, `freefall_tasks`, `freefall_act`, `freefall_point`, `freefall_decide`, `freefall_stop`, `freefall_set_mode`) only when a session explicitly mounts it.
- **Zero global pollution**: installs the Python brain strictly inside `~/.collie/freefall/.state/venv` (via `uv` or `python3 -m venv`) and mounts per-session via `--emit-mcp-config`.
- **Honest offline & headless diagnostics**: `status.py` checks CLI readiness, local brain WebSocket (`ws://127.0.0.1:8765/v1/session`), control socket (`~/.freefall/control-8765.sock`), desktop client connection state (`ready` vs `dry_run_only`), macOS permissions/Gatekeeper notes, and Windows/Linux preview status.

## Requirements

- Collie v0.4.4+ (`collie plugin` schema v2).
- Plugin wrapper scripts: Python >= 3.10 (standard library only).
- Upstream Freefall Python brain: **Python >= 3.11** (or [`uv`](https://docs.astral.sh/uv/) which can provision Python >= 3.11 into the plugin's isolated venv).
- Desktop platforms:
  - **macOS 14+ (primary)**: native `Freefall.app` (Apple Silicon DMG / Homebrew / source) with full ScreenCaptureKit, Accessibility, Background/Guide/Drive modes, and on-screen drawing.
  - **Windows (preview)**: `Freefall-windows-x64.msi` (unsigned yet — Windows SmartScreen warns on first open; drawing is macOS-only).
  - **Linux x86_64 (preview)**: `Freefall-linux-x86_64.AppImage` (X11/Wayland portals + AT-SPI; drawing is macOS-only; headless Linux cannot run live capture).

> **Important PyPI warning**: The package named `freefall` on PyPI is an **unrelated physics simulation package**. Never run `pip install freefall`. This plugin installs strictly from `git+https://github.com/walidboulanouar/freefall.git` (or a local checkout path) and blocks bare `freefall` package specs.

## Install & Uninstall

### 1. Add the plugin via Collie

From the plugin pack:

```bash
collie plugin add https://github.com/lihuanyu0w0/collie-plugins --id freefall
```

Or from a local checkout:

```bash
collie plugin validate --strict ./plugins/freefall
collie plugin add ./plugins/freefall
```

`install.py` performs these safe, reversible steps without running unexpected network downloads by default:

1. Initializes `~/.collie/freefall/config.json` with safe defaults (`0600`, never overwrites an existing config).
2. Installs the managed launcher shim at `~/.local/bin/collie-freefall-mcp` (`0755`, carrying `# managed-by: collie-plugin-freefall`).
3. Installs the companion Skill at `~/.collie/skills/freefall/SKILL.md`.
4. Auto-detects any existing `freefall` CLI (isolated plugin venv, `PATH`, `~/Library/Application Support/Freefall/brain.json`, or `Freefall.app` bundled runtime).
5. **Never touches** `~/.claude/settings.json`, `~/.codex/config.toml`, or global Python packages.

### 2. Install the isolated Freefall Python brain (opt-in)

Preview or run isolated installation into `~/.collie/freefall/.state/venv` (prefers `uv`, falls back to `python3 -m venv`):

```bash
# Preview planned commands without writing files
./plugins/freefall/install.py --dry-run --install-brain

# Install upstream walidboulanouar/freefall into isolated venv (Python >= 3.11)
./plugins/freefall/install.py --install-brain

# Optional: include microphone voice extra or pin a release tag
./plugins/freefall/install.py --install-brain --package git+https://github.com/walidboulanouar/freefall.git@v0.2.0 --extra voice
```

Upgrade later without overwriting `config.json`:

```bash
./plugins/freefall/update.py --dry-run --update-brain
./plugins/freefall/update.py --update-brain
```

### 3. Desktop Client & macOS Setup (Live Modes vs Dry-Run Only)

`freefall mcp` connects to a running local brain (`ws://127.0.0.1:8765/v1/session` + `~/.freefall/control-8765.sock`) with **one connected desktop client**:

- **With `Freefall.app` (or preview desktop client) connected**: MCP drives the desktop client in `background` (default), `guide`, `dry-run`, or `drive` (requires explicit Drive opt-in in `Freefall.app`).
- **Without a desktop client connected**: `freefall mcp` automatically falls back to local screen capture in **`dry-run` only** (plans and previews without posting input).

Install the desktop app on macOS 14+:

```bash
# SHA-256-verified one-liner (checks SHA256SUMS before clearing quarantine on Freefall.app; no sudo)
curl -fsSL https://walidboulanouar.github.io/freefall/install.sh | sh

# Or via Homebrew Cask:
brew install --cask walidboulanouar/freefall/freefall
```

- **Unsigned DMG / Gatekeeper**: `Freefall-macOS.dmg` is not yet signed with an Apple Developer ID. If downloading the DMG manually from [GitHub Releases](https://github.com/walidboulanouar/freefall/releases), drag `Freefall.app` to `/Applications`, open it once, then click **Open Anyway** in **System Settings > Privacy & Security** (or right-click > Open on macOS 14).
- **macOS permissions**: grant **Screen Recording**, **Accessibility**, and **Input Monitoring** (plus **Microphone** if using push-to-talk), then quit and reopen the terminal / `Freefall.app`.
- **Windows / Linux preview**: grab `Freefall-windows-x64.msi` (unsigned, SmartScreen warning expected) or `Freefall-linux-x86_64.AppImage` from [GitHub Releases](https://github.com/walidboulanouar/freefall/releases).

Verify readiness (read-only):

```bash
collie plugin doctor freefall
# or full JSON diagnostics:
./plugins/freefall/status.py
# upstream permission/key check:
freefall doctor
```

### 4. Traceless Uninstall

```bash
collie plugin remove freefall
# Keep the isolated venv:
./plugins/freefall/uninstall.py --keep-venv
# Also remove ~/.collie/freefall/config.json:
./plugins/freefall/uninstall.py --purge
```

Only files carrying this plugin's managed markers (`~/.local/bin/collie-freefall-mcp`, `~/.collie/skills/freefall/SKILL.md`, and the marked `~/.collie/freefall/.state` venv) are removed. Global agent configs, `~/.freefall`, `~/.config/freefall/config.toml`, and `Freefall.app` remain untouched.

## On-Demand Usage (`--emit-mcp-config`)

### Stdio (Recommended — Single-Session Mount)

```bash
# Export only the provider key(s) you use (or use Ollama / `chatgpt:` / `fake:demo`)
export OPENROUTER_API_KEY="..."

tmp_mcp="$(mktemp -t collie-freefall-mcp.XXXXXX.json)"
collie-freefall-mcp --emit-mcp-config --output "$tmp_mcp"
claude --mcp-config "$tmp_mcp" "Observe the current screen and list open tasks."
rm -f "$tmp_mcp"
```

### Streamable HTTP (`127.0.0.1` Only)

Set `"transport": "http"` in `~/.collie/freefall/config.json`, export a 32+ char ASCII token, and launch locally:

```bash
export FREEFALL_MCP_TOKEN="$(openssl rand -hex 32)"
collie-freefall-mcp
# Serves http://127.0.0.1:8766/mcp with Authorization: Bearer <token>
```

Preview the exact resolved `freefall mcp` argv and enforced env vars without starting:

```bash
collie-freefall-mcp --dry-run
```

## Configuration (`~/.collie/freefall/config.json`)

Managed via Collie Web UI (`config_schema`) or directly in `0600` `~/.collie/freefall/config.json`. Never store API keys in `config.json` — export provider keys in the environment (`OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `DEEPSEEK_API_KEY`, `AI_GATEWAY_API_KEY`).

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `transport` | `select` | `"stdio"` | `"stdio"` (default `freefall mcp`) or `"http"` (`freefall mcp --http 127.0.0.1:<http_port>`, requires `FREEFALL_MCP_TOKEN`). |
| `default_mode` | `select` | `"background"` | Advisory default (`dry-run` / `background` / `guide` / `drive`) surfaced in diagnostics and skills. Without a desktop client, Freefall always stays in `dry-run` only. |
| `brain_port` | `string` | `"8765"` | Local brain WebSocket port (`FREEFALL_PORT`), matching `ws://127.0.0.1:<port>/v1/session` and `~/.freefall/control-<port>.sock`. |
| `http_port` | `string` | `"8766"` | Loopback HTTP MCP port when `transport == "http"`. Non-loopback bindings are never allowed. |
| `provider` | `string` | `""` | Optional `FREEFALL_PROVIDER` override (`vendor:model`, e.g. `openrouter:google/gemini-3.1-flash-lite`, `ollama:<model>`, `chatgpt:`, `fake:demo`). |
| `decider` | `string` | `""` | Optional `FREEFALL_DECIDER` override (`local`, `openai:gpt-6-luna`, `structured:<provider>`, `jev`, `nemotron`). |
| `binary_path` | `string` | `""` | Optional explicit path to `freefall`; auto-detects isolated venv, `PATH`, `brain.json`, and `Freefall.app` when blank. |

## Safety Boundaries

- **Enforced safety gate**: `collie-freefall-mcp` always sets `FREEFALL_CONFIRMATIONS=true` and `FREEFALL_RISK_CHECK=mutating` in the child process and rejects safety-bypass CLI flags (`--no-confirm`, `--live`, `--yes-live`, `--no-tap`, `--allow-cleartext`).
- **Four Freefall modes**: `dry-run` (posts nothing), `background` (acts inside target app, pointer stays put), `guide` (explains/draws only, refuses actions), and `drive` (real mouse/keyboard, requires explicit consent in `Freefall.app`).
- **Passwords & kill switch**: password/secure fields are never read or sent; pressing **Esc twice** within 1 second stops everything immediately.

## Comparison with `cua-driver`

- Use **`freefall`** when you want a model-agnostic desktop screen/voice agent with high-level task planning (`freefall_run_task`), a fast decision safety gate with on-screen confirmation pills, or macOS Guide visual pointing/drawing overlays.
- Use **[`cua-driver`](../cua-driver/README.md)** when you want deterministic low-level GUI primitives over MCP with strict YAML `bounded` capability manifests or multi-worker VM/gVisor sandboxes (`lume` / `cua sb`).

## Development & Tests

Run the offline test suite (pure Python 3 stdlib, zero network or desktop popups):

```bash
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s plugins/freefall/tests -v
collie plugin validate --strict ./plugins/freefall
```

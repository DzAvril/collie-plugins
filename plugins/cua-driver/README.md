# Cua Driver (`cua-driver`)

Thin, on-demand desktop GUI control plugin for [Collie](https://github.com/lihuanyu0w0/collie), wrapping the MIT-licensed [`cua-driver`](https://github.com/trycua/cua) MCP server from `trycua/cua`.

> **中文概要**：面向 Mac Node / 桌面端的极薄按需 GUI 操控插件（纯 Python 3 标准库 + 轻量包装器，不造常驻重服务）。通过 `collie-cua-mcp --emit-mcp-config` 产出单次临时 MCP 配置供 `claude --mcp-config <tmp>` 按需挂载，**绝不修改** Collie 本体、**绝不修改**全局 `~/.claude/settings.json` 或 `~/.codex/config.toml`，日常编码 worker 零负担。

## Why This Plugin Exists (适用场景)

- **Use on Mac Nodes / desktop Linux nodes** when a worker must interact with native GUI applications, visual dashboards, or desktop workflows that lack CLI/API interfaces.
- **Keep daily coding workers lightweight**: `cua-driver` is **not** injected globally and does **not** run as a background Collie service daemon. Mount it strictly per-session with `--emit-mcp-config`.
- **Headless Linux safe**: `status.py` degrades gracefully on headless Linux servers with clear JSON guidance to deploy on a Mac/desktop node (or sandbox) rather than crashing.

## Requirements

- Collie v0.4.4+ (`collie plugin` schema v2).
- Python >= 3.10 (standard library only; zero third-party Python dependencies).
- For actual GUI control: macOS (Apple Silicon / Intel desktop session) or desktop Linux (X11 / Wayland) with upstream [`cua-driver`](https://github.com/trycua/cua) installed.

## Install & Uninstall

### 1. Add the plugin via Collie

From the plugin pack:

```bash
collie plugin add https://github.com/lihuanyu0w0/collie-plugins --id cua-driver
```

Or from a local checkout:

```bash
collie plugin validate --strict ./plugins/cua-driver
collie plugin add ./plugins/cua-driver
```

`install.py` performs the following safe, reversible steps:

1. Detects OS/GUI session, `cua-driver`, optional `cua` / `lume`, and warns if deprecated `cuabot` is present.
2. Initializes `~/.collie/cua-driver/config.json` with safe defaults (`permission_mode: "standard"`, `text_only: false`, `allow_existing_profile: false`) and strict `0600` permissions (never overwrites an existing config).
3. Installs the managed launcher shim at `~/.local/bin/collie-cua-mcp` (`0755`, carrying `# managed-by: collie-plugin-cua-driver`).
4. Installs the companion Skill at `~/.collie/skills/cua-driver/SKILL.md`.
5. **Never touches** `~/.claude/settings.json` or `~/.codex/config.toml`.

### 2. Install upstream `cua-driver` (on your Mac / desktop node)

By default `install.py` does not run external network installers automatically. Preview or opt in explicitly:

```bash
# Preview planned actions without writing files or running network commands
./plugins/cua-driver/install.py --dry-run --install-driver

# Opt-in install via official trycua/cua script (passes --no-connect --no-modify-path --no-test
# so ~/.claude/settings.json, ~/.codex/config.toml, and shell rc files stay untouched)
./plugins/cua-driver/install.py --install-driver

# Or run the official upstream installer directly without touching global agent configs:
curl -fsSL https://cua.ai/driver/install.sh | bash -s -- --no-connect --no-modify-path
```

Update later without clobbering your `config.json`:

```bash
./plugins/cua-driver/update.py --dry-run --update-driver
./plugins/cua-driver/update.py --update-driver
```

### 3. macOS Permissions Authorization (macOS 辅助功能与录屏权限)

On macOS, run the official permission grant flow **from a local logged-in Mac desktop session** so macOS binds **Accessibility (辅助功能)** and **Screen Recording (屏幕录制)** to the exact `cua-driver` binary path:

```bash
cua-driver permissions grant
cua-driver doctor
```

Then run read-only plugin diagnostics:

```bash
collie plugin doctor cua-driver
# or directly:
./plugins/cua-driver/status.py
```

### 4. Traceless Uninstall

```bash
collie plugin remove cua-driver
# Or remove ~/.collie/cua-driver/config.json as well:
./plugins/cua-driver/uninstall.py --purge
```

Only files carrying this plugin's managed markers (`~/.local/bin/collie-cua-mcp` and `~/.collie/skills/cua-driver/SKILL.md`) are removed. Global agent settings and system binaries are untouched.

## On-Demand Usage (`--emit-mcp-config`)

Mount `cua-driver` for a single GUI task without modifying any global Claude/Codex config:

```bash
tmp_mcp="$(mktemp -t collie-cua-mcp.XXXXXX.json)"
collie-cua-mcp --emit-mcp-config --output "$tmp_mcp"
claude --mcp-config "$tmp_mcp" "Open Calculator and compute 42 * 1337."
rm -f "$tmp_mcp"
```

Preview the exact resolved `cua-driver mcp` command and environment diff without launching:

```bash
collie-cua-mcp --dry-run
```

## Configuration (`~/.collie/cua-driver/config.json`)

Managed via Collie Web UI (`config_schema`) or directly in `0600` `~/.collie/cua-driver/config.json`:

| Key | Type | Default | Mapping & Security Notes |
| --- | --- | --- | --- |
| `permission_mode` | `select` | `"standard"` | Sets `CUA_DRIVER_PERMISSION_MODE` (`standard` recommended / `bounded` / `unrestricted`). **`unrestricted` also sets `CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS=1` (required by `cua-driver`) and removes runtime guardrails — high risk!** Outside `unrestricted`, `CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS` is explicitly cleared. |
| `text_only` | `boolean` | `false` | Appends `--text-only` to `cua-driver mcp` (returns accessibility tree / text snapshots instead of images for non-vision models). |
| `allow_existing_profile` | `boolean` | `false` | Explicitly appends `--grant existing-profile` only when `true`. Keep `false` unless you intend to expose logged-in browser profiles/cookies. |
| `capability_manifest_file` | `string` | `""` | Optional path to a reviewed YAML manifest. Required in `bounded` mode (sets `CUA_DRIVER_CAPABILITY_MANIFEST_FILE` and `CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED=1`; fails closed if missing). |
| `binary_path` | `string` | `""` | Optional explicit path to `cua-driver`; auto-detects when blank. Rejects deprecated `cuabot`. |

Example minimal capability manifest YAML for `bounded` mode:

```yaml
version: 1
mode: bounded
expires_after: 10m
idle_timeout: 5m
allow:
  tools:
    - list_apps
    - list_windows
    - get_window_state
```

**Privilege-escalation defense**: `collie-cua-mcp` rejects unauthorized CLI flags (such as `--grant existing-profile`, `--permission-mode unrestricted`, `--dangerously-bypass-approvals`, or `--approve-capability-manifest`) and explicitly overwrites/clears `CUA_DRIVER_*` authorization env vars from the caller's environment so runtime privileges come strictly from `~/.collie/cua-driver/config.json`.

## Single-Host Background Mode vs Multi-Worker Sandboxes

### 单机后台不抢焦点模式 vs 多 Worker 隔离沙盒路线

| Architecture | Engine / Stack | Best For | Isolation Level |
| --- | --- | --- | --- |
| **Single-Host Background Mode** (单机后台不抢焦点模式) | `cua-driver` directly on Mac / Desktop Node | 1 supervised desktop session; native apps; minimal overhead without stealing active focus/cursor where supported | OS user + `standard` / `bounded` runtime mode |
| **Apple Silicon VM Isolation** (Mac 轻量虚拟机隔离) | `lume` VM + `cua` CLI (MIT) | Multiple parallel macOS/Linux GUI workers on Apple Silicon via Apple `Virtualization.framework` | Full per-worker VM isolation |
| **Linux Container Sandbox** (Linux gVisor 沙盒隔离) | `cua` CLI (`cua sb`) + **gVisor** (MIT) | Multi-worker Linux desktop automation or untrusted tasks | User-space kernel syscall isolation (gVisor) |

`status.py` automatically reports whether optional `cua` and `lume` binaries are available on the host alongside `cua-driver`.

## License Boundaries & Pitfalls (协议边界与避坑提醒)

1. **MIT vs FSL-1.1-MIT License Boundary (开源协议边界)**:
   - **MIT Licensed** (permissive open source): `trycua/cua` core components — **`cua-driver`**, **`cua` CLI/SDK**, and **`lume`**. This plugin wraps only the MIT-licensed `cua-driver` path.
   - **FSL-1.1-MIT Licensed** (Functional Source License, source-available with a 2-year non-compete restriction before converting to MIT): **Cua Spaces** (`cua-spacesd` / multi-tenant shared Spaces orchestration). **Not** required or bundled by this plugin; review FSL-1.1-MIT separately before any commercial/hosted Spaces usage.
2. **Do NOT Install `cuabot` (切勿安装 `cuabot`)**:
   - The legacy `cuabot` package (along with legacy `cua-agent` / `cua-computer`) is **deprecated** by upstream `trycua/cua` and has **known security vulnerabilities**.
   - Both `install.py` and `status.py` detect `cuabot` on `PATH` and emit a security warning, and `cua_driver_lib.py` refuses to execute `cuabot` if configured in `binary_path`.

## Development & Tests

Run the offline test suite (pure Python 3 stdlib, no network required):

```bash
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s plugins/cua-driver/tests -v
collie plugin validate --strict ./plugins/cua-driver
```

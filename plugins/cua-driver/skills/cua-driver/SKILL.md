---
name: cua-driver
description: On-demand desktop GUI automation via trycua/cua `cua-driver` MCP on Mac/Desktop nodes. Mount per-session with `collie-cua-mcp --emit-mcp-config`; never mutate global `~/.claude/settings.json` or `~/.codex/config.toml`.
---

# Cua Driver (`cua-driver`) — On-Demand Desktop GUI Skill

Use this skill **only** when a task genuinely requires controlling native desktop GUI applications on a **Mac Node or desktop Linux node** (e.g., native macOS apps, UI verification, visual workflows without CLI/API equivalents).

> **适用场景（中英速览）**：仅在需要操作 **Mac Node / 桌面端原生 GUI 应用** 时按需挂载本能力；日常编码、Shell、Git、API 任务请勿加载 `cua-driver` MCP，保持日常 worker 零负担。

## 1. Pre-Flight Check (Read-Only)

Before launching a GUI session, verify desktop readiness and active permission tier:

```bash
collie plugin doctor cua-driver
# or directly:
python3 ~/.collie/plugins/cua-driver/status.py
```

- Check `ready_for_gui`, `platform.has_gui_session`, `driver.doctor.ok`, and `effective_config.permission_mode`.
- If running on **headless Linux** (`platform.headless: true`), do **not** try to force GUI actions locally — route the task to a **Mac Node / desktop node** or an isolated desktop sandbox (`cua` / `lume` / Linux gVisor).

## 2. On-Demand Per-Session Mount (Zero Global Config Mutation)

**NEVER** edit `~/.claude/settings.json` or `~/.codex/config.toml` to enable `cua-driver` globally. Always emit a temporary single-session MCP config and mount it per invocation:

```bash
tmp_mcp="$(mktemp -t collie-cua-mcp.XXXXXX.json)"
collie-cua-mcp --emit-mcp-config --output "$tmp_mcp"
claude --mcp-config "$tmp_mcp" "<your desktop GUI task>"
rm -f "$tmp_mcp"
```

> 严禁修改全局 `~/.claude/settings.json` 或 `~/.codex/config.toml`。通过 `collie-cua-mcp --emit-mcp-config` 产出单次临时 JSON 供 `claude --mcp-config <tmp>` 按需挂载，任务结束后清理临时文件。

## 3. macOS Permissions Setup (辅助功能与录屏授权)

On macOS, `cua-driver` requires **Accessibility (辅助功能)** and **Screen Recording (屏幕录制)** permissions bound to the exact binary path:

```bash
cua-driver permissions grant
cua-driver doctor
```

Run `cua-driver permissions grant` inside the local Mac desktop session (not an isolated headless SSH shell), then confirm both permissions are green via `cua-driver doctor`.

## 4. Permission Modes & Safe Defaults (权限档位与安全红线)

All runtime controls live exclusively in `0600` `~/.collie/cua-driver/config.json` (the wrapper rejects privilege-escalating CLI flags):

| Mode / Option | Default | Behavior & Risk |
| --- | --- | --- |
| `permission_mode: "standard"` | **Default (Recommended)** | Runtime guardrails active (`CUA_DRIVER_PERMISSION_MODE=standard`). |
| `permission_mode: "bounded"` | Opt-in | Strict YAML allowlist via `capability_manifest_file` (`CUA_DRIVER_CAPABILITY_MANIFEST_FILE` + `CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED=1`). Fails closed if file is missing. |
| `permission_mode: "unrestricted"` | Opt-in (**HIGH RISK**) | Removes runtime guardrails over host desktop (sets `CUA_DRIVER_PERMISSION_MODE=unrestricted` + `CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS=1`). Use only inside an isolated VM/sandbox or under direct owner supervision. |
| `text_only: true` | `false` | Passes `--text-only` to `cua-driver mcp` (accessibility tree & text snapshots instead of images — ideal for non-vision models). |
| `allow_existing_profile: true` | `false` | Explicitly passes `--grant existing-profile` to attach to a logged-in browser profile (exposes active cookies/sessions). Keep `false` unless explicitly needed. |

## 5. Architecture Choice: Single-Host Background vs Multi-Worker Sandbox

- **Single-Host Background / Non-Focus-Stealing Mode (`cua-driver`) / 单机后台不抢焦点模式**:
  - Best for **1 supervised worker** on a personal Mac/Desktop Node interacting with native apps with minimal overhead and without stealing mouse/focus where supported.
- **Multi-Worker or Untrusted Isolation / 多 Worker 隔离沙盒路线**:
  - **Apple Silicon macOS (`lume` VM, MIT)**: Lightweight near-native macOS/Linux VMs via Apple `Virtualization.framework`; isolate each parallel GUI worker in its own VM.
  - **Linux / Containerized GUI (`cua` CLI + gVisor, MIT)**: Isolated Linux desktop sandboxes backed by gVisor user-space kernel syscall filtering for multi-worker or untrusted automation.

## 6. License Boundaries & Pitfalls (协议边界与避坑)

- **MIT License (Permissive Open Source)**: `trycua/cua` core (`cua-driver`, `cua` CLI/SDK, `lume`) — used by this plugin.
- **FSL-1.1-MIT (Source-Available, Non-Compete for 2 Years)**: **Cua Spaces** (`cua-spacesd` / multi-tenant shared Spaces) is licensed under **FSL-1.1-MIT**, **not** MIT. This plugin does not bundle or depend on Cua Spaces; evaluate FSL-1.1-MIT separately before commercial or hosted deployment.
- **NEVER install `cuabot` (切勿安装 `cuabot`)**: Legacy `cuabot` (and `cua-agent` / `cua-computer`) packages are deprecated with **known security vulnerabilities**. Always use `cua-driver` (plus modern `cua` / `lume`) instead.

<!-- managed-by: collie-plugin-cua-driver -->

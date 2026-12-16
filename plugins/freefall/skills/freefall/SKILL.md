---
name: freefall
description: On-demand desktop screen & voice automation via walidboulanouar/freefall MCP. Always check `status.py` / `freefall doctor` and active mode (`dry-run` vs `background`/`guide`/`drive`) before acting; mount per-session via `collie-freefall-mcp --emit-mcp-config` without touching global agent configs.
---

# Freefall (`freefall`) — On-Demand Desktop Screen & Voice Skill

Use this skill **only** when a task requires observing or driving a live desktop session through **Freefall** (`walidboulanouar/freefall`, MIT) — especially high-level natural-language screen tasks, continuous screen/voice workflows, Guide-mode visual pointing/drawing overlays on macOS, or safety-gated multi-step desktop actions.

> **适用场景（中英速览）**：仅在需要借助 Freefall 进行桌面视觉规划、多步骤自然语言 GUI 任务、语音/连续画面交互或 macOS Guide 标注引导时按需挂载；日常编码、Shell、Git、API 任务切勿加载本 MCP。

## 1. Pre-Flight Check First (Always Read-Only)

Before calling any mutating Freefall tool, check plugin status, OS permissions, brain availability (`127.0.0.1:8765`), and whether a desktop client is connected:

```bash
collie plugin doctor freefall
# or full JSON diagnostics:
python3 ~/.collie/plugins/freefall/status.py
# and upstream read-only check (do not add --ping unless explicitly testing paid provider APIs):
freefall doctor
```

Check these fields before acting:
- `status`: `"ready"` (desktop client connected on `:8765`) vs `"dry_run_only"` (no desktop client connected) vs `"degraded"` / `"missing_binary"`.
- `dry_run_only`: if `true`, **no desktop app is connected** (`freefall mcp` falls back to local capture in **`dry-run` only** — it plans and previews without clicking or typing, and switching to `background`/`guide`/`drive` will fail). Ask the user to start `Freefall.app` (or `freefall serve` + desktop client) if live actions are required.
- `platform.headless`: if `true` (e.g., headless Linux server), stop and route the task to a Mac Node or desktop node instead of attempting local capture.
- `freefall_cli.doctor.missing_permissions`: on macOS, verify **Screen Recording**, **Accessibility**, and **Input Monitoring** are granted before expecting live control.

## 2. On-Demand Per-Session Mount (Zero Global Config Mutation)

**NEVER** edit `~/.claude/settings.json` or `~/.codex/config.toml` to enable `freefall` globally. Always emit a single-session MCP config and clean it up afterward:

```bash
tmp_mcp="$(mktemp -t collie-freefall-mcp.XXXXXX.json)"
collie-freefall-mcp --emit-mcp-config --output "$tmp_mcp"
claude --mcp-config "$tmp_mcp" "<your desktop task>"
rm -f "$tmp_mcp"
```

When using HTTP transport (`transport: "http"` in `~/.collie/freefall/config.json`), start `collie-freefall-mcp` locally with `FREEFALL_MCP_TOKEN` exported (`openssl rand -hex 32`) — the server binds strictly to `127.0.0.1:<http_port>/mcp` and requires `Authorization: Bearer <token>`.

## 3. Verified MCP Tools & Safe Workflow

Start read-only, check the current mode, then act conservatively:

1. **Observe & check mode first**:
   - `freefall_observe`: returns the latest JPEG screenshot plus `{seq, label, mode, tasks}`. Always inspect `mode` before issuing actions.
   - `freefall_decide`: ask typed `predicate` / `choice` / `score` questions about the current screen without taking any action.
2. **Choose the safest mode** via `freefall_set_mode` (only while idle):
   - `dry-run`: plans and previews only; injects nothing (also the automatic fallback when no desktop app is connected).
   - `background` (**recommended app default**): acts inside the target app through Accessibility / app-targeted input while the user's pointer stays put.
   - `guide`: explains, points, and draws annotations on macOS without ever clicking or typing.
   - `drive` (**HIGH RISK**): moves the real mouse and keyboard; **only** available when explicitly consented in `Freefall.app` Settings. Never ask the user to weaken confirmations or leave `drive` on unnecessarily.
3. **Run tasks or gated actions**:
   - `freefall_run_task(text, mode=..., provider=..., decider=...)`: delegates a multi-step natural-language task to Freefall's planner + safety gate, then poll `freefall_task_status(id)` or list with `freefall_tasks()`.
   - `freefall_act(lines)`: sends validated Freefall command lines (`click`, `type`, `press`, `press #N`, `type #N`, `open`, etc.) through the same safety gate in the current mode.
   - `freefall_point(instruction)`: hands one mouse step to the optional Dexter-1 pointer lane (only when `FREEFALL_POINTER=dexter` and single-target-app Private capture is active).
   - `freefall_stop`: immediately cancels the current task and pending commands.

## 4. Safety Boundaries (Never Bypass)

- `collie-freefall-mcp` locks `FREEFALL_CONFIRMATIONS=true` and `FREEFALL_RISK_CHECK=mutating` in the child environment — **never** try to bypass confirmation prompts for sending, deleting, paying, or entering credentials.
- **Passwords stay out**: Freefall never reads password/secure fields; never ask it to read or type credentials blindly.
- **Human kill switch**: **Esc twice** within 1 second stops everything and releases held keys/buttons; moving the mouse or typing interrupts Drive/Dry-run.
- **No PyPI `freefall`**: the PyPI package named `freefall` is an unrelated physics library — always install from `walidboulanouar/freefall` (`install.py --install-brain`).

## 5. Freefall vs `cua-driver` (Division of Labor / 选型分工)

| Need | Prefer **`freefall`** | Prefer **`cua-driver`** |
| --- | --- | --- |
| High-level natural-language multi-step screen planning (`freefall_run_task`) with built-in decider + safety confirmation pills | **Yes** | No (low-level primitives) |
| Voice / continuous screen streaming / macOS Guide visual pointing & drawing overlays | **Yes** | No |
| Low-level deterministic GUI primitives (direct AX tree inspection, click/type/screenshot tools) with zero external planner LLM needed | No | **Yes** |
| Strict YAML allowlist (`bounded` mode) or multi-worker VM/gVisor sandboxes (`lume` / `cua sb`) | No | **Yes** |
| Headless Linux / pure CLI / coding tasks | **Neither** — use normal shell/coding tools | **Neither** |

<!-- managed-by: collie-plugin-freefall -->

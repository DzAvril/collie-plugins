# collie-plugins

Optional and early-stage plugins for [Collie](https://github.com/lihuanyu0w0/collie).

Collie itself stays small. This repository hosts community plugins and starter templates for ACP engines, channels, and other extensions that do not belong in the core tree.

## Install

Requires a Collie CLI build that supports `collie plugin` (schema v2).

Install the ACP agent template from this repository:

```bash
collie plugin add https://github.com/lihuanyu0w0/collie-plugins --id acp-agent
```

Or install from a local checkout:

```bash
git clone https://github.com/lihuanyu0w0/collie-plugins.git
collie plugin add ./collie-plugins/templates/acp-agent
```

Useful follow-ups:

```bash
collie plugin ls
collie plugin info acp-agent
collie plugin validate --strict ./collie-plugins/templates/acp-agent
```

## Community plugins

- [DeepSeek Harness (`dsh`)](plugins/dsh/README.md) — native ACP worker (requires Collie v0.4.4+).
- [Microsoft FreeHand (`freehand`)](plugins/freehand/README.md) — minimalist ACP worker with model-aware protocol routing, dynamic `--models` discovery, workspace snapshot guardrails, and isolated install/uninstall (requires Collie v0.4.4+).
- [Cua Driver (`cua-driver`)](plugins/cua-driver/README.md) — thin on-demand desktop GUI control provider wrapping `trycua/cua` (`cua-driver`) over MCP with safe permission modes, per-session `--emit-mcp-config` mounting, and headless-safe diagnostics (requires Collie v0.4.4+).
- [Freefall (`freefall`)](plugins/freefall/README.md) — thin on-demand desktop screen and voice agent provider wrapping `walidboulanouar/freefall` (MIT) over MCP with isolated venv/uv Python brain management, enforced safety gate defaults, per-session `--emit-mcp-config` mounting, and dry-run/desktop-client diagnostics (requires Collie v0.4.4+).
- [Flock Overview (`task-radar`)](plugins/task-radar/README.md) — **Linux & macOS** (`v0.10.0`); zero-dependency, loopback-only transparent reverse proxy combining a collapsible left-sidebar situation radar (Border Collie ink-line meadow canvas, real-time runtime pulse strip, and Subagent/Swarm status drawers) with synchronized 16-hue Topic Lanes pastel ribbons, 3-row bottom capsule bar, dual-layer draft cache, and `?native=1` instant bypass (requires Collie v0.4.4+).
- [Collie Pasture / 青青草原 (`collie-pasture`)](plugins/collie-pasture/README.md) — **Linux & macOS** (`v0.10.0`); standalone Topic-first 2.5D interactive herding meadow with 2× wide panoramic map (`2784×1566`, cover `minScale` clamp + minimap jump + organic front-to-back 2.5D depth scatter + full wide-ground roam/drag + per-topic character pinning), **Auto-Zoning & Today (`今日`) space** (centered segmented Zone Bar, `T` & `Cmd+0..9` shortcuts, sticky auto-zone locks & cross-zone badges), **zero-chrome macOS Stage Manager left strip (`台前调度`)** (6-tier priority, adaptive card sizing, configurable card count & drawer/camera linkage), symmetric 3-anchor HUD & bottom dock, **Zen focus mode** (independent watchlist, quiet outside-attention badge, locate halo & auto-enroll for newly created topics), **1:1 Collie `#super-composer` alignment** (dynamic machine/model selector, 3-dot typing indicator, `entry.suggest` Tab-accept pill, `.src-badge` & inline `.msg-workers`), **pinnable multi-open side-by-side topic drawers**, inline fenced `svg` & `mermaid` rendering + interactive output document preview/copy/download lightbox, **bidirectional Hub read-cursor sync & incremental SSE delta merge**, unified extensible `⚙️` settings modal, native-aligned `/` & `Cmd+K` full-text search palette, inline collapsible topic Agent output viewer, main Agent & selection quote reply, 2 built-in original themes (`水彩草原` + `中国山水画` with 4 selectable ink-wash heroes) & hot-discovered external DIY skin packs (see [Skin SDK](plugins/collie-pasture/docs/SKIN_SDK.md)), 3 live-meadow pure-frontend mini-games (`牧羊赶圈` / `跳山羊` / `草原数羊眼力王`), wind-coupled weather & mountain foreground occlusion, Barn archive release, visiting paired peer dogs, and loopback-only local backend (requires Linux or macOS, Python 3.9+, & Collie v0.4.14+).
- [Collie Wrapped (`collie-wrapped`)](plugins/collie-wrapped/README.md) — **Linux & macOS** (`v0.1.0`); strictly read-only (`SQLite mode=ro`), zero-dependency, loopback-only annual collaboration review with Story & Scroll dual reading modes, 7×24 activity rhythm heatmap, Top topics & worker/engine MVP rankings, conditional scheduled routines & paired peers chapters, one-click **Privacy Mode** redaction for public sharing, pure Canvas 2D 2× retina PNG share card export (Chrome + Safari/WebKit compatible), and standalone CLI static HTML / terminal summary (requires Linux or macOS, Python 3.9+, & Collie v0.4.14+).
- [Swarm Workbench (`agy-swarm-viewer`)](plugins/agy-swarm-viewer/README.md) — **Linux & macOS** (`v0.3.1`); loopback-only Team Agent / Swarm collaboration workbench reusing the unmodified local Antigravity builtin `swarm_board` (Overview / Board / Members / Graph / Raw) for interactive Managed Team Swarms (shared board, `@mention` auto-wake with anti-loop breaker, cross-machine Hub + paired remote nodes, `no_turn_end_wake: true` silent turn-end, SHA-256 verified `swarm_ctl.py` remote bootstrap, HMAC member-scoped auth, safe `closing` drain/compensation, and automatic Collie Router wake webhook on archive) alongside read-only inspection of native Antigravity Swarms and SQLite `mode=ro` Collie topic projections (requires Linux or macOS, Python 3.10+, Node.js, Antigravity CLI `agy`, & Collie v0.5.1+).
- [iOS Shortcuts (`collie-shortcuts`)](plugins/collie-shortcuts/README.md) — **Linux & macOS** (`v0.9.5`); zero-dependency Python 3.9+ loopback-only service plugin for sending text, hands-free Siri voice Q&A, screenshots/images, and Apple Health daily briefings from iPhone / iPad / Apple Watch via Collie Hub reverse proxy; ships 4 official Apple-signed zero-secret shortcuts (`collie-send.shortcut`, `collie-siri.shortcut`, `collie-screenshot.shortcut`, `collie-health.shortcut`) with shared iCloud config, browser-side token verification, token-free shortcut updates, 20-metric Apple Health yesterday-sync with daily anomaly alerts & 7-day weekly report API, and fail-closed per-plugin token auth (requires Linux or macOS, Python 3.9+, & Collie v0.4.14+).
- [Workflow Runner (`workflow-runner`)](plugins/workflow-runner/README.md) — **Linux & macOS** (`v0.4.0`); loopback-only declarative DAG workflow orchestration plugin with a left-sidebar visual DAG/YAML editor & live run dashboard (`/plugins/workflow-runner/`), autonomous `shell`/`http`/`agent` step dispatcher with stall/liveness detection and bounded `reopen_on` self-healing loops, Router-first draft & semantic diff review workbench, human approval gates, per-attempt isolated artifacts, `collie-wf` CLI, and 6 built-in templates (requires Linux or macOS, Python 3.10+ with `PyYAML`, & Collie v0.5.1+).
- [XiaoAI Speaker & MiHome (`collie-xiaoai`)](plugins/collie-xiaoai/README.md) — **Linux & macOS** (`v0.1.0`); zero-dependency Python 3.9+ loopback-only service plugin for connecting XiaoAI smart speakers and Mi Home appliances without flashing firmware; features in-browser Xiaomi account & OTP login with `0600` credential storage (no plaintext passwords), multi-speaker voice Q&A with prefix/always-on modes, natural spoken-text cleaning & chunked TTS, long-task background announcements with nighttime DND, manual TTS broadcast, silent MIoT native commands with anti-loop cache, room-grouped Mi Home appliance direct control (plus automatic silent routing for IR virtual devices and read-only safety for locks/cameras/sensors), and a local `cli.py` helper (requires Linux or macOS, Python 3.9+, & Collie v0.4.14+).

## Layout

```text
collie-plugins.json          # pack index for git installs
templates/acp-agent/         # minimal ACP engine bridge template
plugins/dsh/                 # DeepSeek Harness ACP bridge
plugins/freehand/            # Microsoft FreeHand ACP bridge
plugins/cua-driver/          # Cua Driver on-demand desktop GUI MCP provider
plugins/freefall/            # Freefall on-demand desktop screen & voice MCP provider
plugins/task-radar/          # Flock Overview loopback reverse proxy & situation radar sidebar
plugins/collie-pasture/      # Collie Pasture 2.5D Topic-first interactive meadow & weather UI
plugins/collie-wrapped/      # Collie Wrapped local-only annual collaboration review & HD card export
plugins/agy-swarm-viewer/    # Managed Team Swarm workbench, Antigravity native viewer & Collie topic projection
plugins/collie-shortcuts/    # iOS Shortcuts & Siri / Apple Health bridge with 4 Apple-signed shortcuts
plugins/workflow-runner/     # Declarative DAG workflow editor, autonomous dispatcher, human gates & collie-wf CLI
plugins/collie-xiaoai/       # XiaoAI smart speaker voice bridge, TTS broadcast, silent commands & Mi Home control panel
```

## Contribute

See [CONTRIBUTING.md](CONTRIBUTING.md) for the `plugin.json` v2 contract, directory rules, and the acceptance checklist.

## License

[MIT](LICENSE)

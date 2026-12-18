# 牧群总览 (`task-radar`)

A zero-dependency, loopback-only (`127.0.0.1:17799`) transparent reverse proxy and collapsible left-sidebar situation radar plugin for [Collie](https://github.com/lihuanyu0w0/collie-plugins).

When collapsed, it inserts a single lightweight status toggle row inside Collie's left rail without disturbing native navigation. When expanded, it folds only the middle rail list (keeping `#nav-collie`, `#nav-auto`, `#side-plugins`, and `footer.side-foot` permanently visible) and renders:

- **Editorial Ink-Line Meadow Canvas**: 3-zone weather sky, 1:1 cloud-sheep counts (`Pending` / `Running` / `Done`), real-time Border Collie herding animations on live topic transitions, and full `prefers-reduced-motion` support.
- **Read-Only Runtime Pulse Strip**: active running tasks (`pulse.running_tasks_count`, covering both live Subagents/workers and active Router turns) + longest elapsed time, next scheduled timer (or blocked alert), and today's completed count.
- **One-Click Topic Rows & Subagent/Swarm Status Drawer**: clicking any topic row immediately opens Collie's native right-side topic drawer with bucket-colored semantic locate pulse & active-topic highlight (`Pending` ochre / `Running` cobalt / `Done` moss). Topics with active/recent Subagents, an active Router turn, timers, or dependencies show a right-edge aligned 24×24 SVG `[⌄]` chevron toggling a compact Subagent/Swarm status drawer (with remote machine aliases, durations, and clickable dependency jump chips — zero truncated text walls).
- **Automatic Theme Sync**: automatically follows Collie Hub's native light/dark theme and coat palette (`warm-light`, `cool-light`, `warm-dark`, `cool-dark`).

### 3-Rule Anti-Miss Retention & Reverse-Chronological Archive (v0.9.6)

`collector.py` is the single authoritative source of truth for topic buckets, using a 3-rule anti-miss retention policy:

1. **Active Dependency Pin**: Any `done`/`waiting` topic depended on by an active (`Pending` or `Running`) topic stays pinned in **Done** (with its `×` archive action protected) until active dependents finish.
2. **12-Hour Cooldown + Unread Highlight**: Recent `chat:main` topics stay in **Done** for a 12-hour cooldown window (never auto-archived solely because global `last_read_entry_id` advances), highlighting unread Collie replies with a subtle `未读` badge, alongside retention for `pinned_topics`, active one-shot timers, and non-parked open tasks.
3. **Explicit Closure**: Topics closed via `memory/tasks/done/*.md` archive cleanly unless pinned by Rule 1 or `pinned_topics`.

Any eligible completed row can also be dismissed locally via its hover/focus-revealed `×` button (`localStorage['taskRadar.archivedTopics.v1']`, zero server writes) into the clean reverse-chronological bottom archive drawer, restored manually via `恢复`, auto-restored on new activity or reactivation, and pruned automatically after 30 days or backend archival.

## Requirements

- Collie `>= 0.4.4`
- Python `>= 3.9` (standard library only; runs under `python3 -I` isolated mode)
- OS: Linux or macOS (`darwin`)

## Installation & Quick Start

```bash
# Install from the Collie plugin registry
collie plugin add https://github.com/lihuanyu0w0/collie-plugins --id task-radar

# Start the local loopback service (listens on 127.0.0.1:17799)
collie plugin start task-radar

# Optional: set task-radar as Collie's default web UI entrypoint
collie plugin default-web task-radar
```

Once running, open the proxy at `http://127.0.0.1:17799/` or click **Open ↗** on the plugin card in Collie Hub.

### Native Bypass (`?native=1`)

Append `?native=1` to any root URL (for example, `http://127.0.0.1:17799/?native=1`) to bypass script injection completely and pass upstream Collie Hub responses through untouched.

## Configuration

Configuration is stored at `${COLLIE_DIR}/task-radar/config.json` (defaults to `~/.collie/task-radar/config.json`). See [`config.example.json`](./config.example.json):

| Key | Default | Description |
| --- | --- | --- |
| `listen_port` | `17799` | Loopback port on `127.0.0.1` (`1024–65535`). |
| `upstream_url` | `auto` | `"auto"` (or empty) automatically chains with any running loopback Collie UI proxy plugin (preferring Collie's `default_web_plugin`, skipping standalone dashboards and non-loopback URLs) and falls back to `http://127.0.0.1:7788`. Explicit loopback HTTP URLs (e.g., `http://127.0.0.1:7788`) are honored verbatim. |
| `fallback_upstream_url` | `http://127.0.0.1:7788` | Pre-connect failover and loop-breaker fallback upstream (native local Collie Hub). |
| `lookback_days` | `7` | Read-only lookback window for recent `herd.db` topics (`1–90`). |
| `sse_active_interval_sec` | `1.5` | Shared snapshot cache poll interval while state changes are active (`0.5–15`). |
| `sse_idle_interval_sec` | `5.0` | Backoff poll interval when idle (`1–30`). |

Optional advanced key: `allowed_origin_ports` (default `[]`, same-origin only; if explicitly configured with loopback ports, enables exact-port loopback CORS and `frame-ancestors`).

Note: `upstream_url="auto"` probes running loopback peers once at startup (restart `task-radar` after installing or starting a peer UI proxy), and setups running Collie Hub on a non-default port or IPv6-only loopback address should configure `fallback_upstream_url` explicitly.

After editing `config.json`, apply changes with:

```bash
collie plugin restart task-radar
```

## Security & Permissions Model

- **Transparent Proxy Permissions (`access: "read_write"`, `write_confirmation: "none"`)**: Because `server.py` acts as a transparent reverse proxy in front of local Collie Hub, it forwards authenticated HTTP methods (`GET`, `POST`, `PUT`, `DELETE`, `PATCH`) and WebSocket streams to the loopback upstream and injects the collapsible sidebar loader into root HTML responses (unless `?native=1` is set).
- **Strictly Read-Only Data Collector**: `collector.py` never writes to Collie state. It opens `${COLLIE_DIR}/herd.db` exclusively with SQLite URI `mode=ro` + `PRAGMA query_only=ON`, scans only `${COLLIE_DIR}/router/memory/tasks/*.md`, and restricts `os.stat` worker activity probes strictly inside `${COLLIE_DIR}` (`transcripts/` and `panes/`). It never reads outside `${COLLIE_DIR}` and never reads `secrets.json`, `token`, `peer_card_secret`, or raw `approval_tokens.token`.
- **Loopback-Only & Host/Origin Enforcement**: Binds strictly to `127.0.0.1`, accepts only loopback upstreams (`127.0.0.1`, `localhost`, `::1`), validates `Host` on every request (in both proxy and standalone modes), and emits zero cross-origin CORS headers by default (same-origin only). In `"auto"` mode, candidate discovery strictly enforces `http://` loopback-only URLs (never probing non-loopback hosts, `listen_port`, or `fallback_upstream_url`), verifies Collie Hub HTML root markers via a short-timeout (`<= 0.5s`) read-only `GET /` probe so standalone non-Collie dashboards are skipped, and protects against proxy cycles via `X-Task-Radar-Hop`, `X-Task-Radar-Origin`, and `X-Task-Radar-Self` (immediately falling back to `fallback_upstream_url` on any detected loop).
- **Pre-Connect-Only Failover**: Upstream failover happens strictly if TCP `connect()` fails before any request bytes are written; mutating methods (`POST`, `PUT`, `DELETE`, `PATCH`) are never replayed after connect.
- **Strict CSP & Same-Origin `postMessage`**: All `/_task_radar/` HTML responses send a full strict `Content-Security-Policy` (`default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'`). Parent/iframe `postMessage` traffic verifies exact `ev.origin === window.location.origin` and exact `ev.source` with zero `"*"` wildcards.
- **Fail-Closed Status Probe**: `plugin.json` intentionally omits a static `web_url`. `status.py` emits `web_url` dynamically only after verifying real process UID, script path, `runtime.json` `instance_id`, and live `/_task_radar/health` checks.

## License

MIT (see repository root `LICENSE`).

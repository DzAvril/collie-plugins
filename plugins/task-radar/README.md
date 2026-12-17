# task-radar (`Flock Overview`)

A zero-dependency, loopback-only (`127.0.0.1:17799`) transparent reverse proxy and collapsible left-sidebar situation radar plugin for [Collie](https://github.com/lihuanyu0w0/collie-plugins).

When collapsed, it inserts a single lightweight status toggle row inside Collie's left rail without disturbing native navigation. When expanded, it folds only the middle rail list (keeping `#nav-collie`, `#nav-auto`, `#side-plugins`, and `footer.side-foot` permanently visible) and renders:

- **Editorial Ink-Line Meadow Canvas**: 3-zone weather sky, 1:1 cloud-sheep counts (`Pending` / `Running` / `Done`), real-time Border Collie herding animations on live topic transitions, and full `prefers-reduced-motion` support.
- **Read-Only Runtime Pulse Strip**: active running workers + longest elapsed time, next scheduled timer (or blocked alert), and today's completed count.
- **Warm Paper Topic Notebooks**: structured cards with pending approvals, goals, checklists, active workers/timers, cross-topic dependency jumps, and quick return to the main chat.
- **Automatic Theme Sync**: automatically follows Collie Hub's native light/dark theme and coat palette.

### Active 24h Window & Independent Local Archive (v0.9.5)

Completed `chat:main` topics stay in the unarchived **Done** bucket for a rolling 24-hour window with `collector.py` as the single authoritative source of truth. Any non-depended completed card can be dismissed locally via its `×` button (`localStorage['taskRadar.archivedTopics.v1']`, zero server writes); dismissed cards can be restored manually from the bottom archive drawer, auto-restore on new activity or reactivation, and prune automatically after 30 days or backend archival.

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
| `upstream_url` | `http://127.0.0.1:7788` | Primary loopback upstream (standard Collie Hub, or another local loopback proxy). |
| `fallback_upstream_url` | `http://127.0.0.1:7788` | Pre-connect failover upstream used only when TCP connect to `upstream_url` fails before bytes are written. |
| `lookback_days` | `7` | Read-only lookback window for recent `herd.db` topics (`1–90`). |
| `sse_active_interval_sec` | `1.5` | Shared snapshot cache poll interval while state changes are active (`0.5–15`). |
| `sse_idle_interval_sec` | `5.0` | Backoff poll interval when idle (`1–30`). |

Optional advanced key: `allowed_origin_ports` (default `[]`, same-origin only; if explicitly configured with loopback ports, enables exact-port loopback CORS and `frame-ancestors`).

After editing `config.json`, apply changes with:

```bash
collie plugin restart task-radar
```

## Security & Permissions Model

- **Transparent Proxy Permissions (`access: "read_write"`, `write_confirmation: "none"`)**: Because `server.py` acts as a transparent reverse proxy in front of local Collie Hub, it forwards authenticated HTTP methods (`GET`, `POST`, `PUT`, `DELETE`, `PATCH`) and WebSocket streams to the loopback upstream and injects the collapsible sidebar loader into root HTML responses (unless `?native=1` is set).
- **Strictly Read-Only Data Collector**: `collector.py` never writes to Collie state. It opens `${COLLIE_DIR}/herd.db` exclusively with SQLite URI `mode=ro` + `PRAGMA query_only=ON`, scans only `${COLLIE_DIR}/router/memory/tasks/*.md`, and restricts `os.stat` worker activity probes strictly inside `${COLLIE_DIR}` (`transcripts/` and `panes/`). It never reads outside `${COLLIE_DIR}` and never reads `secrets.json`, `token`, `peer_card_secret`, or raw `approval_tokens.token`.
- **Loopback-Only & Host/Origin Enforcement**: Binds strictly to `127.0.0.1`, accepts only loopback upstreams (`127.0.0.1`, `localhost`, `::1`), validates `Host` on every request (in both proxy and standalone modes), and emits zero cross-origin CORS headers by default (same-origin only).
- **Pre-Connect-Only Failover**: Upstream failover happens strictly if TCP `connect()` fails before any request bytes are written; mutating methods (`POST`, `PUT`, `DELETE`, `PATCH`) are never replayed after connect.
- **Strict CSP & Same-Origin `postMessage`**: All `/_task_radar/` HTML responses send a full strict `Content-Security-Policy` (`default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'`). Parent/iframe `postMessage` traffic verifies exact `ev.origin === window.location.origin` and exact `ev.source` with zero `"*"` wildcards.
- **Fail-Closed Status Probe**: `plugin.json` intentionally omits a static `web_url`. `status.py` emits `web_url` dynamically only after verifying real process UID, script path, `runtime.json` `instance_id`, and live `/_task_radar/health` checks.

## License

MIT (see repository root `LICENSE`).

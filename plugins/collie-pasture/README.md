# Collie Pasture / 青青草原 (`collie-pasture`)

> **Platform support:** **Linux & macOS (`darwin`)** (uses Linux `pidfd` / `/proc` or macOS `kqueue` / `libproc` for lifecycle control and reverse-proxy verification; requires Collie `v0.4.14+` and Python `3.9+`).

Standalone, zero-external-dependency Topic-first 2.5D interactive meadow plugin for [Collie](https://github.com/lihuanyu0w0/collie) on **Linux** and **macOS**.

Each sheep on the sunlit 2.5D meadow represents an active Collie topic, while the Border Collie patrols the hub, the Windmill tracks scheduled timers, the Mailbox highlights pending decisions, the Barn (`羊圈`) archives idle topics, and the Silo summarizes native Collie Hub token usage & rolling quota.

Collie Topic-first 2.5D 可视化交互草原插件（支持 **Linux** 与 **macOS**）：每只羊代表一个活跃话题，边牧居中巡场，风车承载定时任务，信箱提示待拍板决策，羊圈归档全库历史话题，谷仓与狗粮盆呈现 Collie Hub 原生单机 Token 与滚动额度水位，并可选在草原边缘展示已配对狗友与手动双人私信。浏览与控制不唤醒 Router，不上传对话、代码或工作区数据。

## Screenshots / 演示截图

| Daytime Panoramic Meadow / 白天全景草原 | Dynamic Weather & Pinned City / 动态天气与固定城市 |
| --- | --- |
| ![Daytime Meadow](docs/screenshots/01-meadow-day.webp) | ![Weather & Pinned City](docs/screenshots/02-weather-rain-popover.webp) |

| Widened Topic Popover & Decision Card / 加宽对话弹窗与待拍板 | Barn & Auto-Pen Threshold / 羊圈与自动回圈配置 |
| --- | --- |
| ![Widened Decision Popover](docs/screenshots/03-topic-popover-decision.webp) | ![Barn Auto-Pen Config](docs/screenshots/04-barn-autopen-config.webp) |

## Key Features / 核心特性

- **Topic-First 2.5D Meadow (`话题羊群` ↔ `机器分布`)**:
  - 1 sheep = 1 active topic (parallel workers roll up cleanly with badge counts), with 4-direction walk cycles, ground shadows, and anti-overlap layout.
  - Press `V` (or toggle in the top bar) to switch between **Topic Flock** and **Machine Camps**.
- **Real-Time Location & Dynamic Weather Atmosphere**:
  - Automatically adapts sky, lighting, clouds, rain, snow, fog, thunder, and wind to your local time of day and weather via HTTPS public weather/geocoding APIs (gracefully falls back to local system clock offline).
  - Supports **Pinned City** search & server-side persistence (`location.json` in `${COLLIE_DIR}/collie-pasture/`, never committed), plus 9 one-click weather/time-of-day preview presets and an Eco Mode toggle.
  - Browser geolocation (`navigator.geolocation`) is **never** prompted automatically on page load — it is only requested when you explicitly click the locate/refresh button in the weather popover.
- **Widenable Topic Popover, Selection-Quote Reply & In-Place Decisions**:
  - Click any sheep to open a nearby non-overlapping chat & decision popover with full GFM Markdown (tables, code blocks, callouts, image attachments), one-click **Widen / Restore** & edge drag-resize, auto-scroll to latest message, and multi-option decision approval cards.
  - **Native-Parity Selection Quote Reply**: Select any text inside a topic message bubble to reveal a floating `引用回复` button; sends structured `re` + `quote_text` fields via Collie Hub `/api/super/say` (matching Collie's native quote reply protocol rather than prepending `> quote` to the message text).
- **Full-DB Historical Search & Configurable Auto-Pen Barn (`羊圈`)**:
  - Idle completed topics automatically return to the Barn after a configurable threshold (hours, days, or custom duration), while active/open-dialog topics are shielded; release any archived topic back to the meadow in one click.
  - The Barn default list loads full historical topics via Collie Hub native `GET /api/super/topics?limit=1000` with time-range filter pills (`全部` / `24小时` / `7天` / `30天` / `更早`) and client-side pagination, without polluting the active meadow flock.
  - Both the top-bar meadow search and the Barn search automatically fall back to Collie Hub native `GET /api/super/search` (debounced, race-safe) so cold historical topics outside the active SSE window remain searchable and openable with on-demand conversation hydration.
- **Visiting Paired Peer Dogs & Manual-Only DM Popover (`在线狗友串门`)**:
  - Paired Collie peers (`GET /api/super/peers`) appear as visiting dogs at the pasture edge with online/offline indicators, unread badges, and zero-overlap positioning (unapproved/revoked peers are excluded and never pollute local sheep counts).
  - Click a visiting peer dog to inspect recent DM history and send a direct message via native Collie peer APIs — strictly **manual-only** (explicit user submission with `event.isTrusted` guard; never auto-sends messages).
- **Native Appearance & Coat Sync**:
  - Syncs with Collie's light/dark theme and all 6 native coats (Border Collie, Shiba, Husky, Blue Cat, Ragdoll, Black Cat).
- **Loopback-Only Local Backend & Zero Router Wake**:
  - Backend binds strictly to `127.0.0.1:<ephemeral-port>` with OS-native `proxy_guard` verification (Linux `/proc` & `TCP_INFO`, macOS `libproc` & `TCP_CONNECTION_INFO`), never writes `herd.db`, and never wakes the Router during browsing.
  - All interactive mutations go through same-origin Collie Hub APIs (`../../api/...`) gated on real user clicks (`event.isTrusted`).

## Network & Privacy / 网络与隐私说明

All network hosts are explicitly declared in `plugin.json` (`permissions.network`):

- **Local loopback (`127.0.0.1`)**: Local health probes and Collie Hub plugin cache refresh.
- **Same-origin Collie Hub peer APIs (`/api/super/peers*`, optional & manual-only)**: When paired peers are configured on your Collie Hub, the frontend reads `GET /api/super/peers` and `GET /api/super/peers/:id/messages` over the same-origin Hub connection, and only invokes `POST /api/super/peers/:id/send` on an explicit, user-trusted (`event.isTrusted`) send action. Unapproved/revoked peers are excluded, local topics are never shared, and the plugin never contacts external peer hosts directly.
- **Live weather & geocoding (HTTPS-only, redirects disabled, zero API keys)**:
  - `api.open-meteo.com` & `wttr.in` — live weather and sunrise/sunset window for the active or pinned coordinates.
  - `geocoding-api.open-meteo.com` — city search in the Pinned City picker (with built-in offline city fallback).
  - `ipwho.is` & `wttr.in` — coarse IP geolocation fallback when no city is pinned and browser location is not used.
  - `api.bigdatacloud.net` & `nominatim.openstreetmap.org` — reverse geocoding of rounded (2-decimal) coordinates only when you click the locate button.

**What is never sent:** Collie conversations, topic titles, worker prompts/logs, workspace files, credentials, or usage telemetry are never transmitted outside your machine. Setting a **Pinned City** bypasses IP geolocation and reverse geocoding completely.

## Install / 安装

Requires **Linux** or **macOS**, Collie `v0.4.14+`, and Python `3.9+` (standard library only, zero pip/npm runtime dependencies).

```bash
collie plugin add https://github.com/lihuanyu0w0/collie-plugins --id collie-pasture
collie plugin start collie-pasture
```

Or validate & install from a local checkout:

```bash
collie plugin validate --strict ./plugins/collie-pasture
collie plugin add ./plugins/collie-pasture
```

Once started, open **青青草原** from the Collie sidebar or visit `/plugins/collie-pasture/` on your Collie Hub.

## Uninstall / 卸载

```bash
collie plugin stop collie-pasture
collie plugin rm collie-pasture
```

Uninstalling runs `service.py uninstall`, which stops any running backend process and removes ephemeral runtime files (`runtime.json`, `instance.lock`, `control.lock`, `service.log`). User preferences under `${COLLIE_DIR}/collie-pasture/` (default `~/.collie/collie-pasture/`, containing `config.json` and optional `location.json`) are preserved so reinstalls keep your settings; remove the directory manually if you want a full cleanup:

```bash
rm -rf "${COLLIE_DIR:-$HOME/.collie}/collie-pasture"
```

## Keyboard Shortcuts / 快捷键

| Key | Action |
| --- | --- |
| `/` | Focus search bar (searches both meadow & Barn topics) |
| `N` | Open Whistle dispatch drawer (new topic or direct agent spawn) |
| `V` | Toggle **Topic Flock** ↔ **Machine Camps** view |
| `W` | Toggle weather & environment preview popover |
| `1` / `2` / `3` / `4` | Filter Working / Scheduled / Pending Decision / Idle |
| `Tab` | Cycle focus across pending decision cards |
| `Space` | Reset camera & fit pasture |
| `Esc` | Close active popover or clear filter |

## Development & Tests / 本地测试

```bash
# Python backend, weather security & proxy_guard tests
python3 -m unittest discover -s plugins/collie-pasture/tests -v

# Frontend store, layout, Markdown, actions, popover & weather tests (Node 20+)
node --test plugins/collie-pasture/tests/test_store.mjs

# Strict manifest validation
collie plugin validate --strict plugins/collie-pasture
```

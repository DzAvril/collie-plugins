# Collie Pasture / 青青草原 (`collie-pasture`)

> **Platform support:** **Linux & macOS (`darwin`)** (uses Linux `pidfd` / `/proc` or macOS `kqueue` / `libproc` for lifecycle control and reverse-proxy verification; requires Collie `v0.4.14+` and Python `3.9+`).

Standalone, zero-external-dependency Topic-first 2.5D interactive meadow plugin for [Collie](https://github.com/lihuanyu0w0/collie) on **Linux** and **macOS**.

Each sheep on the sunlit 2.5D meadow represents an active Collie topic, while the Border Collie patrols the hub, the Windmill tracks scheduled timers, the Mailbox highlights pending decisions, the Barn (`羊圈`) archives idle topics, and the Silo summarizes native Collie Hub token usage & rolling quota.

Collie Topic-first 2.5D 可视化交互草原插件（支持 **Linux** 与 **macOS**）：内置「水彩草原」与「中国山水画」双原创画风并支持外部 DIY 皮肤包热发现，每只羊代表一个活跃话题（支持自由拖拽摆放与 `!` 待拍板角标），边牧居中巡场，风车随真实风速联动并承载定时任务，信箱提示待拍板决策，羊圈归档全库历史话题，谷仓与狗粮盆呈现 Collie Hub 原生单机 Token、滚动额度主 Provider 切换与隐私掩码，并内置 3 款当前工作草原直玩纯前端小游戏（牧羊赶圈 / 跳山羊 / 草原数羊眼力王）与每日劳逸结合提醒。浏览与控制不唤醒 Router，不上传对话、代码或工作区数据。

## Screenshots / 演示截图

| Daytime Panoramic Meadow / 白天全景草原 | Dynamic Weather & Pinned City / 动态天气与固定城市 |
| --- | --- |
| ![Daytime Meadow](docs/screenshots/01-meadow-day.webp) | ![Weather & Pinned City](docs/screenshots/02-weather-rain-popover.webp) |

| Widened Topic Popover & Decision Card / 加宽对话弹窗与待拍板 | Barn & Auto-Pen Threshold / 羊圈与自动回圈配置 |
| --- | --- |
| ![Widened Decision Popover](docs/screenshots/03-topic-popover-decision.webp) | ![Barn Auto-Pen Config](docs/screenshots/04-barn-autopen-config.webp) |

## Key Features / 核心特性

- **Topic-First 2.5D Meadow (`话题羊群` ↔ `机器分布`), Auto-Zoning (`自动分区`), Today Space (`今日`), Stage Manager Left Strip (`台前调度`) & 2× Panoramic Map (`2784×1566`)**:
  - 1 sheep = 1 active topic (parallel workers roll up cleanly with badge counts), with 4-direction walk cycles, ground shadows, clean `!` pending corner badges, **organic front-to-back 2.5D depth scatter layout** (active topics foreground, stale topics behind, scheduled/timer-only topics in the backmost row with one-click re-sort), per-topic **character pinning** (freeze individual characters in place with badge & persistence), and anti-overlap layout across a **2× wide panoramic world (`2784×1566`)**.
  - **Zero-Burden Auto-Zoning & Today Space (`T` / `Cmd+0..9`)**: Centered segmented Zone Bar with sticky auto-zone classification, cross-zone unread/attention badges, customizable zone keyword rules, and a dedicated **Today (`今日`)** space aligned with Collie Hub's `/api/super/today`.
  - **Zero-Chrome macOS Stage Manager Left Strip (`台前调度`)**: Translucent 3D micro-window card stack on the left edge enforcing a strict 6-tier priority (`Pin > attention > unread > working > recent > scheduled`), adaptive card sizing by visible count, configurable card count (auto 4–6 or 3–10), and bidirectional drawer/camera linkage.
  - **Symmetric 3-Anchor Floating HUD & Bottom Dock**: Balanced 3-capsule top HUD and 3-capsule bottom dock with quiet ambience toggles and compact laptop/mobile responsiveness.
  - Opens at a comfortable **1:1 default character scale** with **cover `minScale` viewport-border clamping** across ultrawide/portrait/mobile ratios, scroll-wheel zoom-out to full panorama, and an interactive **Minimap** (red/white viewport box with click/drag jump).
  - **Zen Focus Mode (`专注模式` / `Z`)**: Toggle an independent Zen watchlist that concentrates only focused topics in the foreground comfort zone with organic depth scatter, surfaces a quiet outside-attention badge for off-list alerts with smooth locate halo, and **auto-enrolls newly created topics** (including async topic classification).
  - **Full Wide-Ground Free-Drag**: Drag any topic sheep freely across the entire wide flat meadow with perspective/boundary clamping, `localStorage` persistence, and one-click reset.
  - Press `V` (or toggle in the top bar) to switch between **Topic Flock** and **Machine Camps**.
- **2 Built-in Original Themes & External DIY Skin Pack Protocol (`画风皮肤` / Skin SDK v1)**:
  - Ships with 2 original hand-crafted themes — **Watercolor Meadow (`水彩草原`)** and **Chinese Shan Shui Ink-Wash (`中国山水画`)** (featuring 4 selectable ink-wash heroes via `pet.variants`: 丹顶仙鹤 / 青衫剑客 / 蓑笠隐士 / 墨竹熊猫 alongside the default ink-wash Border Collie) — with instant zero-reload hot switching.
  - **External DIY Skin Packs**: Drop a skin folder into `~/.collie/collie-pasture/skins/<skin-id>/skin.json` (or `COLLIE_PASTURE_SKINS_DIR`) for zero-restart hot discovery via `GET /api/skins`, supporting `pet.variants` selectable heroes (auto-hiding the dog coat picker on custom-hero skins and exposing a Whistle Hub hero switcher), **`audio.bgm` / `audio.bgmList` multi-track BGM playlist rotation with dual-track equal-power seamless single-track looping**, **`audio.scoreCombo` tiered leapfrog combo audio**, **`scene.landmarks` custom landmark coordinates & Barn rest spots**, `audio.preset` + 5 zero-footprint WebAudio presets (`shanshui` / `arcade8bit` / `xianxia` / `moba` / `cartoon`) with optional custom audio files, global skin-themed copy & data-driven overhead bubbles, deterministic conflict-free sheep character assignment (`MAX_CHARACTERS=128`) with on-demand lazy loading, strict realpath confinement, image-only/audio-only whitelist, CSS variable sanitization, sandbox CSP, and graceful game compatibility degradation. See [docs/SKIN_SDK.md](docs/SKIN_SDK.md) for the full schema and starter template.
- **3 Live-Meadow Pure-Frontend Mini-Games & Daily Wellness Tracker (`游乐模式`)**:
  - Play directly on your live working pasture without leaving or mutating any Collie state, with instant `Esc` exit and zero backend/network calls:
    1. **Herding (`牧羊赶圈`)**: Herd your real topic sheep into the goal zone with herding waves, topic-name score popups, and automatic playful-sheep fill when few topics are active.
    2. **Leapfrog (`跳山羊`)**: Vault across naturally roaming real topic sheep on the live meadow with combo scoring and tumble recovery.
    3. **Sheep Counting (`草原数羊眼力王`)**: 5-round eye-speed challenge counting real sprinting sheep while spotting disguised decoys.
  - Tracks daily cumulative playtime locally (`localStorage`) with gentle non-blocking work-rest wellness reminders, and cleanly marks games unsupported (or safely exits mid-game) when switching to an unadapted DIY skin.
- **Real-Time Location, Wind-Speed Coupling & Dynamic Weather Atmosphere**:
  - Automatically adapts sky, lighting, multi-variant watercolor/ink clouds with pixel-accurate mountain/tree foreground occlusion, rain, snow, fog, thunder, and unified **real-time wind speed coupling** (windmill blades, grass/wildflowers, tree canopies, drifting clouds, and sparse leaves) to your local weather (gracefully falls back to local system clock offline).
  - Supports **Pinned City** search & server-side persistence (`location.json` in `${COLLIE_DIR}/collie-pasture/`, never committed), weather & wind-speed preview presets, and an Eco Mode toggle.
  - Browser geolocation (`navigator.geolocation`) is **never** prompted automatically on page load — it is only requested when you explicitly click the locate/refresh button in the weather popover.
- **Pinnable, Widenable & Draggable Topic Popovers, 1:1 Collie `#super-composer` & Rich Markdown / SVG / Mermaid / Document Preview, Unified Settings (`⚙️`) & Native Full-Text Search (`/` / `Cmd+K`)**:
  - Click any sheep to open a nearby non-overlapping chat & decision popover (draggable by header with viewport clamping, **multi-open side-by-side Pinned Drawers**, one-click **Widen / Restore** & edge drag-resize) with Collie-aligned rich GFM Markdown (borderless editorial tables with single-dash separator support & TSV/MD copy, code blocks, callouts, worker chips, source badges `.src-badge`, inline `.msg-workers`, image attachments), **inline fenced `svg` & `mermaid` rendering** with theme sync & lightbox zoom, **interactive output document preview / copy / download** lightbox, **Collie 3-dot bouncing typing indicator**, native `entry.suggest` prediction pill with `Tab` acceptance, **upward earlier-history pagination** (`/api/super/earlier` with `scrollTop` anchoring), **bidirectional Hub read-cursor sync & one-click mark-all-read** (regression-hardened across incremental SSE `super` delta frames), auto-scroll to latest message, **inline pending decision buttons & native `补充一句` custom reply** directly on the original message bubble, and an independent non-overlapping offscreen reminder strip with one-click locate & session dismiss.
  - **Inline Topic Agent Output Viewer**: Pinned collapsible single-line Agents summary strip above the scrollable chat feed (expandable with wrapping for 11+ workers) allowing inline inspection of each topic worker's output aligned with Collie.
  - **Native-Parity Quote Reply**: Quote main Agent replies directly via button or select any text inside a topic message bubble to reveal a floating `引用回复` button (touch-locked & isolated across pinned drawers); sends structured `re` + `quote_text` fields via Collie Hub `/api/super/say` (matching Collie's native quote reply protocol rather than prepending `> quote` to the message text).
  - **Native-Aligned Full-Text Search Palette (`/` or `Cmd+K` / `Ctrl+K`)**: Unified modal search palette aligned with Collie's native search experience across meadow topics, Barn archive, agents, and full-database message history with snippet highlighting, zone tags, auto-selected query input, and direct jump-to-message.
  - **Unified Extensible Settings Modal (`⚙️`)**: Centralized preferences modal for notification granularity (including **per-Agent `notifyOnlyOnTaskFinish`**), drawer activity visibility (`hideDrawerActivity` with synchronized unread count), audio/BGM, camera, Zen defaults, zone rules, coat/hero switcher, Stage Manager card count, and auto-pen thresholds.
  - **1:1 Collie `#super-composer` Whistle & Topic Composers**: Press `N` to silently open the bottom-center auto-focusing composer (without startling the flock) with dynamic machine/model/effort selectors, browser password-autofill suppression, async submit re-entrancy guards, and automatic post-submit jump to the classified topic (with anti-interruption guards).
- **Full-DB Historical Search & Configurable Auto-Pen Barn (`羊圈`)**:
  - Idle completed topics automatically return to the Barn after a configurable threshold (hours, days, or custom duration), while active/open-dialog topics are shielded; release any archived topic back to the meadow in one click.
  - The Barn default list loads full historical topics via Collie Hub native `GET /api/super/topics?limit=1000` with time-range filter pills (`全部` / `24小时` / `7天` / `30天` / `更早`) and client-side pagination, without polluting the active meadow flock.
  - Both the top-bar meadow search and the Barn search automatically fall back to Collie Hub native `GET /api/super/search` (debounced, race-safe) so cold historical topics outside the active SSE window remain searchable and openable with on-demand conversation hydration.
- **Visiting Paired Peer Dogs & Native-Approval DM Popover (`在线狗友串门`)**:
  - Paired Collie peers (`GET /api/super/peers`) appear as visiting dogs at the pasture edge with online/offline indicators, unread badges, and staggered zero-overlap positioning (unapproved/revoked peers are excluded and never pollute local sheep counts).
  - Click a visiting peer dog to inspect recent DM history and initiate a manual message through Collie's native `/api/super/say` approval card flow — strictly **manual-only** (`event.isTrusted` guard; never auto-sends or bypasses Hub external approval guardrails).
- **Primary Quota Provider Selector, Generic Cost Note Privacy Mask & Coat Sync**:
  - Choose your primary displayed rolling quota provider in the Stone Water Trough popover (with automatic fallback), toggle 24H/7d note-based cost summaries with one-click privacy masking (`¥••••`), and sync with Collie's light/dark theme and all 6 native coats (Border Collie, Shiba, Husky, Blue Cat, Ragdoll, Black Cat).
- **Loopback-Only Local Backend & Zero Router Wake**:
  - Backend binds strictly to `127.0.0.1:<ephemeral-port>` with OS-native `proxy_guard` verification (Linux `/proc` & `TCP_INFO`, macOS `libproc` & `TCP_CONNECTION_INFO`), never writes `herd.db`, and never wakes the Router during browsing.
  - All interactive mutations go through same-origin Collie Hub APIs (`../../api/...`) gated on real user clicks (`event.isTrusted`).

## Network & Privacy / 网络与隐私说明

All network hosts are explicitly declared in `plugin.json` (`permissions.network`):

- **Local loopback (`127.0.0.1`)**: Local health probes and Collie Hub plugin cache refresh.
- **Same-origin Collie Hub peer APIs (`/api/super/peers*` & `/api/super/say`, optional & manual-only)**: When paired peers are configured on your Collie Hub, the frontend reads `GET /api/super/peers` and `GET /api/super/peers/:id/messages` over the same-origin Hub connection, and only submits a user-trusted (`event.isTrusted`) outbound request via Collie's native `POST /api/super/say` approval flow. Unapproved/revoked peers are excluded, local topics are never shared, and the plugin never contacts external peer hosts directly.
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
| `/` or `Cmd+K` / `Ctrl+K` | Open native-aligned full-text search palette (meadow, Barn, agents & DB history) |
| `Z` | Toggle **Zen Focus Mode** (`专注模式`) |
| `T` | Toggle **Today Space** (`今日`) |
| `0-9` or `Cmd+0..9` / `Ctrl+0..9` | Switch pasture auto-zones (`全部` / custom zones) |
| `N` | Open bottom-center Whistle composer (new topic or direct agent spawn) |
| `V` | Toggle **Topic Flock** ↔ **Machine Camps** view |
| `W` | Toggle weather & environment preview popover |
| `Shift+1` / `Shift+2` / `Shift+3` / `Shift+4` | Filter Working / Scheduled / Pending Decision / Idle |
| `Tab` | Cycle focus across pending decision cards |
| `Space` | Reset camera & fit pasture |
| `Esc` | Close active popover or clear filter |

## Development & Tests / 本地测试

```bash
# Python backend, weather security & proxy_guard tests
python3 -m unittest discover -s plugins/collie-pasture/tests -v

# Frontend store, layout, settings, search, Zen mode, drawer, audio & weather tests (Node 20+)
node --test plugins/collie-pasture/tests/test_*.mjs

# Strict manifest validation
collie plugin validate --strict plugins/collie-pasture
```

# Collie Pasture / 青青草原 (`collie-pasture`)

Standalone, zero-external-dependency Topic-first 2.5D interactive meadow plugin for [Collie](https://github.com/lihuanyu0w0/collie).

Each sheep on the sunlit 2.5D meadow represents an active Collie topic, while the Border Collie patrols the hub, the Windmill tracks scheduled timers, the Mailbox highlights pending decisions, the Barn (`羊圈`) archives idle topics, and the Silo summarizes local token usage & rolling quota.

纯单机版 Collie Topic-first 2.5D 可视化交互草原插件：每只羊代表一个活跃话题，边牧居中巡场，风车承载定时任务，信箱提示待拍板决策，羊圈归档历史话题，谷仓与狗粮盆呈现单机 Token 复盘与滚动额度水位。浏览与控制不唤醒 Router，零社交、零外发遥测。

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
  - Automatically adapts sky, lighting, clouds, rain, snow, fog, thunder, and wind to your local time of day and weather (Open-Meteo / IP fallback).
  - Supports **Pinned City** search & server-side persistence (`location.json` in `${COLLIE_DIR}/collie-pasture/`, never committed), plus 9 one-click weather/time-of-day preview presets and an Eco Mode toggle.
- **Widenable Topic Popover & In-Place Decisions**:
  - Click any sheep to open a nearby non-overlapping chat & decision popover with full GFM Markdown (tables, code blocks, callouts, image attachments), one-click **Widen / Restore** & edge drag-resize, auto-scroll to latest message, and multi-option decision approval cards.
- **Configurable Auto-Pen Barn (`羊圈`)**:
  - Idle completed topics automatically return to the Barn after a configurable threshold (hours, days, or custom duration), while active/open-dialog topics are shielded; release any archived topic back to the meadow in one click.
- **Native Appearance & Coat Sync**:
  - Syncs with Collie's light/dark theme and all 6 native coats (Border Collie, Shiba, Husky, Blue Cat, Ragdoll, Black Cat).
- **Loopback-Only Security & Zero Router Wake**:
  - Backend binds strictly to `127.0.0.1:<ephemeral-port>` with `proxy_guard` verification, never writes `herd.db`, and never wakes the Router during browsing.
  - All interactive mutations go through same-origin Collie Hub APIs (`../../api/...`) gated on real user clicks (`event.isTrusted`).

## Install / 安装

Requires Collie `v0.4.14+` and Python `3.10+` (standard library only, zero pip/npm runtime dependencies).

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
# Python backend & security tests
python3 -m unittest discover -s plugins/collie-pasture/tests -v

# Frontend store, layout, Markdown, popover & weather tests (Node 20+)
node --test plugins/collie-pasture/tests/test_store.mjs

# Strict manifest validation
collie plugin validate --strict plugins/collie-pasture
```

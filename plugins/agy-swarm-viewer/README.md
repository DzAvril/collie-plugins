# agy-swarm-viewer — Team Agent / Swarm Workbench for Collie

A Schema v2 local service plugin for [Collie](https://github.com/lihuanyu0w0/collie) (`v0.5.1+`) that reuses the unmodified local Antigravity builtin `swarm_board` (Overview / Board / Members / Graph / Raw) to provide an interactive **Team Agent / Swarm** workbench alongside read-only inspection of native Antigravity Swarms and Collie topic projections.

Zero modifications to Collie core. Zero writes to `~/.gemini/` or `~/.collie/herd.db`.

---

## Three Views

1. **Managed Team Swarms (Interactive)**
   - Create multi-Agent teams from built-in role templates (`Coordinator + Builder + Verifier`, `Coordinator Only`, `Researcher + Builder + Verifier`) or custom rosters, across the local Hub and paired remote Collie nodes (`hub`, `auto`, or any online node).
   - Persists each Managed Swarm under `${COLLIE_DIR}/agy-swarm-viewer/managed/brain/v1/collie/managed/<slug>/.system_generated/swarm/` (`meta.json`, `members.json`, `board.jsonl`, `plan.json`) in native `swarm_board` format.
   - Shared board with automatic `@mention` / `@coordinator` / `@all` wake scheduling, paginated ordered unread delivery (never skips posts), anti-self-trigger, in-flight coalescing, auto-wake loop breaker, `no_turn_end_wake: true` silent turn-end support (with legacy Hub fallback), `closing` state drain/compensation on archive, automatic Collie Router wake via `POST /hooks/agy-swarm-viewer` on close/archive (opt-out with `--no-notify-router` / `notify_router: false`), and Collie `v0.5.1` hibernation `resume` fallback.
   - Zero-dependency Agent CLI (`swarm_ctl.py`: `post`, `read`, `status`, `add`, `kill`, `close`) with strict target-bound credentials and SHA-256 verified remote bootstrap over Collie Hub reverse proxy.
2. **Native Antigravity Swarms (Read-Only)**
   - Discovers local `/swarm` sessions under `~/.gemini/*/brain`, correlates them with Collie workers, and renders them strictly read-only (all write controls hidden).
3. **Collie Topic Projections (Read-Only)**
   - Opens `~/.collie/herd.db` strictly with SQLite URI `mode=ro` + `PRAGMA query_only = ON`, projecting active topics and multi-engine workers (`claude`, `codex`, `antigravity`, bridge plugins, and remote nodes) into the native Hive / Board / Graph views under an isolated cache directory.

---

## Dependency Contract

Declares `requires` in `plugin.json` and performs explicit fail-closed preflight checks in `start`, `status`, `doctor`, and `/health`:

| Requirement | Contract |
| --- | --- |
| Collie | `>= 0.5.1` (full `no_turn_end_wake` support on `v0.5.1-12+` / `v0.5.2+`) |
| OS | `linux`, `darwin` |
| `python3` | `>= 3.10` (standard library only, no third-party Python packages) |
| `node` | Required to run local Antigravity `swarm_board/main.mjs` |
| `agy` | Antigravity CLI with builtin `swarm_board` (`main.mjs`, `index.html`) and `sidecar_sdk/register_loader.js` |

---

## Security & Isolation Boundaries

- **Loopback only**: binds strictly to `127.0.0.1` (default port `17814`).
- **Explicit write authentication**: `/api/managed/*` writes require a valid instance `X-Swarm-Token`, a scoped HMAC `X-Swarm-Member-Token` bound to live `(slug, member, member_uid)` (revoked on kill/recreate; preventing Agents from impersonating `collie-router` or bypassing loop limits), or a verified browser `X-Swarm-UI-Token` + same-UID Hub proxy headers. Bare spoofed proxy headers are rejected (`401`).
- **Strict target-bound CLI credentials**: `swarm_ctl.py` only attaches auto-discovered tokens or triggers `/api/node/local-session` refreshes when the request URL strictly matches the bound local runtime or `~/.collie/node.json` Hub origin and proxy prefix.
- **Verified remote bootstrap**: remote nodes download `swarm_ctl.py` over the authenticated Hub reverse proxy and verify its pinned SHA-256 digest before atomic installation.
- **Sidecar isolation**: `/_sidecar/*` is always blocked (`403`/`405`), upstream `swarm_board` runs with `ANTIGRAVITY_AGENTAPI_EXE=/bin/false`, and unauthenticated `/health` probes redact internal sidecar ports and local filesystem paths.

---

## Installation & Upgrade

```bash
# Install from the official Collie plugins catalog
collie plugin add https://github.com/lihuanyu0w0/collie-plugins --id agy-swarm-viewer
collie plugin start agy-swarm-viewer

# Or install from a local checkout
collie plugin add ./plugins/agy-swarm-viewer

# Upgrade an existing installation in place
collie plugin update agy-swarm-viewer --source https://github.com/lihuanyu0w0/collie-plugins --id agy-swarm-viewer
collie plugin restart agy-swarm-viewer
```

## Health Check & Diagnostics (`doctor`)

```bash
# Validate plugin manifest and prerequisites strictly
collie plugin validate --strict ./plugins/agy-swarm-viewer

# Check live service health, dependencies, and configuration
collie plugin doctor agy-swarm-viewer
collie plugin info agy-swarm-viewer --refresh
```

## Running Tests

```bash
python3 -m unittest discover -s tests -v
node --check sidecar_auth_guard.mjs static/shell.js static/i18n.js
collie plugin validate --strict .
```

See [docs/team-swarm-mvp-design.md](docs/team-swarm-mvp-design.md) for architecture notes.

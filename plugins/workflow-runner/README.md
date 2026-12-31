# workflow-runner — Declarative DAG Workflow Orchestration for Collie (`v0.4.0`)

A Schema v2 local `service` plugin for [Collie](https://github.com/lihuanyu0w0/collie) (`v0.5.1+`, Linux & macOS) that mounts a visual **DAG Editor & Live Run Dashboard** in the left sidebar (`/plugins/workflow-runner/`), runs an **autonomous workflow dispatcher** with stall/liveness detection and bounded self-healing loops, provides a **Router-first draft & semantic diff review workbench**, and installs the `collie-wf` CLI.

Zero modifications to Collie core or `default-web`. Zero external CDN dependencies.

---

## Key Capabilities (`v0.4.0`)

- **Visual DAG Editor & Live Run Dashboard (`/plugins/workflow-runner/`)**
  - **Bidirectional DAG / YAML sync**: layered topological auto-layout, distinct `agent`/`auto`/`shell`/`http`/`gate` node cards, back-edge rendering for `reopen_on` loops, live cycle / schema / static `{{ inputs.* }}` & `{{ steps.* }}` validation, and ETag-protected writes to `~/.collie/workflows/<id>.yaml`.
  - **Router-first Draft & Review Workbench (`?wf=<id>&mode=review`)**: create/patch/diff/approve/reject workflow drafts via CLI or HTTP API with semantic step diffs, safety escalation highlights (`local_write` / `prod_write` / `external_send`), drag-locked visual review, and one-click revision feedback back to Collie Router.
  - **Live Run Monitoring & Human Gates**: incremental read-only polling (auto-stops on terminal runs without losing gate draft notes or scroll position), `request_id` idempotency, one-click same-input rerun, safe zero-`innerHTML` Markdown artifact previews, streaming downloads, dark/light Collie Coat theme sync, and responsive mobile tabs.
- **Autonomous Execution Engine & Stall/Liveness Detection**
  - **Two execution modes**:
    - `autonomous` (default): the background daemon dispatches `shell`, `http`, and `agent` steps directly, waking Collie Router only on high-value boundaries (`waiting_gate`, `step_failed`, `run_completed`, `draft_feedback`) — with optional `suppress_router_wake: true` for completed silent branches.
    - `router_managed`: Collie Router coordinates step dispatch manually via `collie-wf`.
  - **Stall/liveness reaping**: autonomous agent steps default to `timeout_sec: 0` (no arbitrary wall-clock kill) paired with `stall_timeout_sec: 900` inactivity detection, plus generation/attempt-fenced worker reaping and safe cancellation cleanup.
  - **Bounded self-healing loops (`reopen_on`)**: declarative conditional back-edges targeting upstream ancestor steps with `max_loops` caps and per-attempt isolated artifact directories.
  - **Atomic SQLite WAL state**: `BEGIN IMMEDIATE` CAS transitions prevent double-claim and double-decide races; every step attempt gets an isolated artifact directory so `reopen` never reads stale `output.json`.
- **6 Ready-to-Use Built-in Templates** (auto-seeded on install/update without overwriting local edits):
  1. `code-change-review-loop` — autonomous local diff + unit tests (`shell`) → `auto_fix` (`claude`) ↔ `independent_review` (`codex`, bounded `reopen_on`, `max_loops: 2`) → human delivery gate.
  2. `pr-code-review` — parallel security, performance/concurrency, and test coverage review with synthesis and gate.
  3. `service-health-audit` — parallel read-only topology/quota and traffic/node health checks with risk synthesis and local report archiving.
  4. `incident-rca` — parallel log error clustering, metrics anomaly scan, and recent change timeline for root-cause analysis.
  5. `rfc-design-review` — parallel codebase impact scan and architecture/risk trade-off review with action-item breakdown.
  6. `release-preflight` — parallel diff/migration, config/secret, and build/test go/no-go checklist.

---

## Requirements & Environment Variables

| Requirement | Contract |
| --- | --- |
| Collie | `>= 0.5.1` (Schema v2 `service` plugins with `--no-turn-end-wake` support; strict silent autonomous agent dispatch requires `--no-turn-end-wake` and fails fast rather than degrading to waking Workers — use `execution_mode: router_managed` if running on builds without `--no-turn-end-wake`) |
| OS | `linux`, `darwin` |
| `python3` | `>= 3.10` |
| `PyYAML` | Required Python package (`python3 -m pip install --user pyyaml`) |

> **Note:** Install `PyYAML` before adding the plugin (`python3 -m pip install --user pyyaml`). The HTTP server, SQLite store, and lifecycle manager use only the Python standard library; `PyYAML` is the sole third-party dependency.

Optional environment overrides (useful for sandboxes and CI):
- `COLLIE_HOME` / `COLLIE_DIR` — Collie root directory (default `~/.collie`)
- `COLLIE_WF_STATE_DIR` — SQLite DB, logs, drafts, and run artifacts (default `<COLLIE_DIR>/workflow-runner`)
- `COLLIE_WF_WORKFLOWS_DIR` — YAML workflow definitions directory (default `<COLLIE_DIR>/workflows`)

---

## Installation & Upgrade

```bash
# 1. Install PyYAML prerequisite
python3 -m pip install --user pyyaml

# 2. Install from the official Collie plugins catalog
collie plugin add https://github.com/lihuanyu0w0/collie-plugins --id workflow-runner
collie plugin start workflow-runner
collie plugin doctor workflow-runner

# Or install from a local checkout
collie plugin add ./plugins/workflow-runner

# Upgrade an existing installation
collie plugin update workflow-runner --source https://github.com/lihuanyu0w0/collie-plugins --id workflow-runner
collie plugin restart workflow-runner
```

On install/update, `update.py` installs a path-independent `~/.local/bin/collie-wf` wrapper (ensure `~/.local/bin` is on your `PATH`).

---

## `collie-wf` CLI Usage

```bash
# Discover, inspect, validate, and diagnose
collie-wf ls
collie-wf inspect code-change-review-loop
collie-wf validate
collie-wf doctor

# Start a run (or preview with --dry-run)
collie-wf start code-change-review-loop repo_path=/path/to/repo base_ref=main test_cmd="pytest -q"
collie-wf start pr-code-review repo_path=. base_ref=main --dry-run

# Inspect status, events, progress card, or ready steps
collie-wf runs --status running
collie-wf status <run_id> --events
collie-wf render-steps <run_id>
collie-wf next <run_id> --json

# Step lifecycle & human gates
collie-wf step-start <run_id> security_audit --worker w-sec --json
collie-wf step-done <run_id> security_audit --claim-id <claim_id> --summary "No P0 issues" --output-json '{"p0_count":0,"p1_count":0}'
collie-wf step-fail <run_id> perf_concurrency_audit --claim-id <claim_id> --error "timeout"
collie-wf gate-decide <run_id> deliver_gate --choice approve_deliver --note "LGTM"

# Rework, pause/resume, rerun, cancel, and cleanup
collie-wf reopen <run_id> auto_fix --reason "Address follow-up review comment"
collie-wf pause <run_id>
collie-wf resume <run_id>
collie-wf rerun <run_id>
collie-wf cancel <run_id>
collie-wf rm <run_id>

# Router-first draft workbench
collie-wf draft ls
collie-wf draft diff <workflow_id>
collie-wf draft approve <workflow_id> --bump minor
```

---

## Security & Isolation Boundaries

- **Loopback-only binding & HTTP step egress control**: the service listens strictly on `127.0.0.1` (default port `17810`, configurable or `0` for ephemeral port) and `type: http` steps are strictly restricted to loopback (`127.0.0.1` / `::1` / `localhost`, with post-DNS real-IP verification, pinned-IP connect against DNS rebinding, and zero HTTP redirects). Link-local and cloud metadata ranges (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::254`, `0.0.0.0/8`, `::/128`, multicast) are permanently blocked. Operators who explicitly need non-loopback `type: http` targets may opt in via `http_allowlist` in `config.json` (specific hosts/CIDRs); both non-loopback and mutating (`POST`/`PUT`/`PATCH`/`DELETE`) HTTP steps must declare `safety: external_send` (human-gated by default).
- **Fail-closed direct-access guard**: `/api/*` requests must either arrive via the verified local Collie Hub reverse proxy (validated against live OS TCP socket + binary ownership via `/proc` on Linux or `lsof` on macOS) or present the `0600` per-instance `X-Workflow-Token` / `Authorization: Bearer` secret.
- **HMAC liveness & safe process supervision**: `status`/`start`/`stop`/`uninstall` verify PID + start ticks/timestamps (`ps -o uid=,lstart=,args=` on macOS, `/proc` on Linux) + command line + random HMAC-SHA256 `/health?challenge=...` proofs before advertising `web_url` or sending signals; `uninstall_cmd` safely removes only a plugin-owned `~/.local/bin/collie-wf` entrypoint.
- **Strict same-origin, CSP & no-redirect hooks**: write requests enforce `application/json`, `Sec-Fetch-Site`, and exact origin matching; HTML responses serve strict `script-src 'self'` (optional operator override via `COLLIE_WF_HUB_SCRIPT_HASH`) and `style-src 'self'` with zero `innerHTML`; outbound Hub webhooks bypass system proxies and refuse all HTTP redirects so Bearer tokens never leave loopback.
- **Read-only polling & path safety**: `GET` endpoints open SQLite read-only and never wake Router; workflow YAML and artifact I/O enforce `O_NOFOLLOW`, strict ID/filename regexes, and `CSP style-src 'self'` with zero `innerHTML`.
- **Child subprocess hygiene**: `shell` steps strip `COLLIE_WF_*` and plugin-internal env vars before spawning so user tests or scripts cannot mutate live plugin state.

---

## Local Verification

```bash
collie plugin validate --strict ./plugins/workflow-runner
pytest -q plugins/workflow-runner/tests
for f in plugins/workflow-runner/tests/*.js; do node "$f"; done
```

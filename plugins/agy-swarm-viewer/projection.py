#!/usr/bin/env python3
"""Read-only Collie topic -> native swarm_board projection layer.

Strict safety invariants:
- Opens ~/.collie/herd.db strictly via SQLite URI `mode=ro` + `PRAGMA query_only = ON`.
- NEVER writes to ~/.gemini/* or ~/.collie/herd.db.
- Materializes virtual swarm directories ONLY under the plugin's own cache root
  (default `${COLLIE_DIR}/agy-swarm-viewer/projections`, overridable via
  `AGY_SWARM_PROJECTION_DIR` for isolated testing):
    <projection_root>/brain/v1/collie/topic/<hash16>/.system_generated/swarm/
      ├── members.json
      ├── board.jsonl
      └── plan.json
- Enforces strict 0700 permissions and fail-closed symlink/UID ownership checks
  before creating, writing, or cleaning projection directories.
- Idempotent atomic file writes: skips disk writes when content is unchanged so
  the upstream native `swarm_board` mtime/size/ino cache stays warm.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import shutil
import sqlite3
import stat
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote

_MAT_LOCKS_GUARD = threading.Lock()
_MAT_ROOT_LOCKS: Dict[str, threading.Lock] = {}


def _projection_lock_for(root: Path) -> threading.Lock:
    key = os.path.realpath(str(root))
    with _MAT_LOCKS_GUARD:
        lk = _MAT_ROOT_LOCKS.get(key)
        if lk is None:
            lk = threading.Lock()
            _MAT_ROOT_LOCKS[key] = lk
        return lk

PROJECTION_ID_PREFIX = "v1/collie/topic/"
WORKER_CONV_PREFIX = "v1/collie/worker/"

DEFAULT_MAX_PROJECTED_TOPICS = 20
DEFAULT_MAX_WORKERS_PER_TOPIC = 24
DEFAULT_MAX_BOARD_EVENTS = 300
MAX_TASK_CHARS = 1000
MAX_REPORT_CHARS = 1200

_REPORT_PREFIX_RE = re.compile(r"^\s*report from [^\n:]+:\s*", re.IGNORECASE)


def default_projection_root(croot: Optional[Path] = None) -> Path:
    override = os.environ.get("AGY_SWARM_PROJECTION_DIR", "").strip()
    if override:
        return Path(override).expanduser()
    if croot is not None:
        return (croot / "agy-swarm-viewer" / "projections").expanduser()
    raw = os.environ.get("COLLIE_HOME") or os.environ.get("COLLIE_DIR") or str(Path.home() / ".collie")
    return Path(raw).expanduser() / "agy-swarm-viewer" / "projections"


def ensure_safe_projection_root(projection_root: Path) -> Path:
    """Create and fail-closed verify the projection root directory.

    Enforces:
    - Not a symlink (`lstat` check before and after `chmod`),
    - Real directory owned by `os.getuid()`,
    - Strict `0700` permissions (never swallows `chmod` failures).
    Raises `PermissionError` or `OSError` on any violation.
    """
    root = Path(projection_root).expanduser()
    if not root.is_absolute():
        root = Path(os.path.abspath(str(root)))

    try:
        lst = os.lstat(root)
        if stat.S_ISLNK(lst.st_mode):
            raise PermissionError(f"projection root must not be a symlink: {root}")
        if not stat.S_ISDIR(lst.st_mode):
            raise PermissionError(f"projection root is not a directory: {root}")
    except FileNotFoundError:
        root.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.mkdir(root, 0o700)
        except FileExistsError:
            pass
        lst = os.lstat(root)
        if stat.S_ISLNK(lst.st_mode) or not stat.S_ISDIR(lst.st_mode):
            raise PermissionError(f"projection root is unsafe (symlink or non-dir): {root}")

    my_uid = os.getuid() if hasattr(os, "getuid") else None
    if my_uid is not None and lst.st_uid != my_uid:
        raise PermissionError(
            f"projection root {root} is owned by uid {lst.st_uid}, expected {my_uid}"
        )

    os.chmod(root, 0o700)
    lst2 = os.lstat(root)
    if stat.S_ISLNK(lst2.st_mode) or not stat.S_ISDIR(lst2.st_mode):
        raise PermissionError(f"projection root changed to unsafe type: {root}")
    if my_uid is not None and lst2.st_uid != my_uid:
        raise PermissionError(f"projection root ownership mismatch: {root}")
    if (stat.S_IMODE(lst2.st_mode) & 0o077) != 0:
        raise PermissionError(
            f"projection root {root} has overly permissive mode {oct(stat.S_IMODE(lst2.st_mode))}"
        )
    return root


def _ensure_safe_subdir(root_real: str, path: Path, my_uid: Optional[int]) -> Path:
    """Create/verify a subdirectory chain strictly inside `root_real` with no symlinks."""
    rel = path.relative_to(Path(root_real))
    cur = Path(root_real)
    prefix = root_real if root_real.endswith(os.sep) else root_real + os.sep
    for part in rel.parts:
        cur = cur / part
        try:
            lst = os.lstat(cur)
            if stat.S_ISLNK(lst.st_mode) or not stat.S_ISDIR(lst.st_mode):
                raise PermissionError(f"unsafe projection subdirectory (symlink or non-dir): {cur}")
        except FileNotFoundError:
            os.mkdir(cur, 0o700)
            lst = os.lstat(cur)
            if stat.S_ISLNK(lst.st_mode) or not stat.S_ISDIR(lst.st_mode):
                raise PermissionError(f"unsafe projection subdirectory: {cur}")
        if my_uid is not None and lst.st_uid != my_uid:
            raise PermissionError(f"projection subdirectory {cur} owned by uid {lst.st_uid}, expected {my_uid}")
        if not os.path.realpath(str(cur)).startswith(prefix):
            raise PermissionError(f"projection subdirectory escaped root: {cur}")
    return cur


def is_projection_id(conv_id: str) -> bool:
    return isinstance(conv_id, str) and conv_id.startswith(PROJECTION_ID_PREFIX)


def topic_projection_id(topic: str) -> str:
    digest = hashlib.sha256(topic.encode("utf-8")).hexdigest()[:16]
    return f"{PROJECTION_ID_PREFIX}{digest}"


def _worker_conv_id(worker_name: str) -> str:
    digest = hashlib.sha256(worker_name.encode("utf-8")).hexdigest()[:16]
    return f"{WORKER_CONV_PREFIX}{digest}"


def _open_herd_ro(db_path: Path) -> Optional[sqlite3.Connection]:
    if not db_path.is_file():
        return None
    try:
        uri = f"file:{quote(str(db_path.resolve()), safe='/')}?mode=ro"
        conn = sqlite3.connect(uri, uri=True, timeout=1.0)
        conn.execute("PRAGMA query_only = ON")
        return conn
    except sqlite3.Error:
        return None


def _parse_ts(val: Any, fallback: float = 0.0) -> float:
    if isinstance(val, (int, float)) and val > 0:
        return float(val)
    if isinstance(val, str):
        s = val.strip()
        if not s or s.startswith("0001-01-01"):
            return fallback
        try:
            # Handle Go RFC3339Nano timestamps (e.g. 2026-12-27T18:14:53.388132035+08:00)
            s_norm = s[:-1] + "+00:00" if s.endswith("Z") else s
            # Trim nanoseconds (>6 fractional digits) for Python <3.11 compatibility
            m = re.match(r"^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2})\.(\d+)(.*)$", s_norm)
            if m:
                frac = m.group(2)[:6].ljust(6, "0")
                s_norm = f"{m.group(1)}.{frac}{m.group(3)}"
            return datetime.fromisoformat(s_norm).timestamp()
        except ValueError:
            pass
    return fallback


def _fmt_board_time(ts: float) -> str:
    if ts <= 0:
        ts = time.time()
    return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(ts))


def _truncate(text: str, limit: int) -> str:
    s = str(text or "").strip()
    if len(s) <= limit:
        return s
    return s[: limit - 1].rstrip() + "…"


def _first_line(text: str, limit: int = 56) -> str:
    for line in str(text or "").splitlines():
        s = line.strip()
        if s:
            return _truncate(s, limit)
    return ""


def _format_engine_model(kind: str, model: str, run_field: Any, machine: str) -> Tuple[str, str]:
    """Return (engine_name, rich_model_display) preserving engine, model, and remote host."""
    eng = (kind or "").strip().lower() or "collie"
    mod = (model or "").strip()
    if not mod and isinstance(run_field, list) and len(run_field) >= 1:
        cand = str(run_field[0] or "").strip()
        if cand:
            mod = cand
    base = f"{eng} · {mod}" if mod else eng
    mach = (machine or "").strip()
    if mach:
        return eng, f"{base} @ {mach}"
    return eng, base


def _map_worker_state(data: Dict[str, Any]) -> Tuple[str, bool, str, bool]:
    """Map Collie worker record to (state, killed, wake_mode, resumable) for native swarm_board.

    Distinguishes:
      - working:    actively running  -> killed=False, wake_mode='working'
      - waiting:    alive & idle      -> killed=False, wake_mode='mentions'
      - hibernated: cleanly stopped/ended WITH session (can `--resume`)
                    -> killed=False, wake_mode='mentions' (renders as colorful
                       Done/Resting & Standing by instead of grey Retired)
      - failed:     startup_failed or status in (failed, error)
                    -> killed=True,  wake_mode='mentions' (Retired / failed)
      - killed:     stopped/ended WITHOUT session or status=='killed'
                    -> killed=True,  wake_mode='mentions' (Retired / unresumable)
    """
    stopped = bool(data.get("stopped"))
    ended = bool(data.get("ended"))
    startup_failed = bool(data.get("startup_failed"))
    raw_status = str(data.get("status") or "").strip().lower()
    session = str(data.get("session") or "").strip()
    has_session = bool(session)
    idle_since = str(data.get("idle_since") or "").strip()
    has_idle = bool(idle_since and not idle_since.startswith("0001-01-01"))

    if startup_failed or raw_status in ("failed", "error"):
        return ("failed", True, "mentions", False)

    if raw_status == "killed":
        return ("killed", True, "mentions", False)

    if stopped or ended or raw_status in ("gone", "stopped", "done"):
        if has_session:
            return ("hibernated", False, "mentions", True)
        return ("killed", True, "mentions", False)

    if raw_status in ("waiting", "idle", "blocked", "paused", "hibernated") or (has_idle and raw_status != "working"):
        return ("waiting", False, "mentions", has_session)

    return ("working", False, "working", has_session)


@dataclass
class ProjectedWorker:
    name: str
    label: str
    topic: str
    origin_entry: str
    kind: str
    model_display: str
    machine: str
    state: str  # working | waiting | hibernated | failed | killed
    killed: bool
    wake_mode: str
    resumable: bool
    created_ts: float
    report_ts: float
    ended_ts: float
    task: str
    last_report: str
    last_error: str
    raw_status: str
    ended: bool
    stopped: bool
    latest_ts: float = 0.0


@dataclass
class TopicProjectionBundle:
    topic: str
    conv_id: str
    workers: List[ProjectedWorker] = field(default_factory=list)
    members_doc: Dict[str, Any] = field(default_factory=dict)
    board_lines: List[Dict[str, Any]] = field(default_factory=list)
    plan_doc: Dict[str, Any] = field(default_factory=dict)
    summary: Dict[str, Any] = field(default_factory=dict)


def _table_exists(conn: sqlite3.Connection, name: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
        (name,),
    ).fetchone()
    return row is not None


def _load_entry_topics(conn: sqlite3.Connection, entry_ids: List[str]) -> Dict[str, str]:
    out: Dict[str, str] = {}
    if not entry_ids or not _table_exists(conn, "entries"):
        return out
    uniq = sorted({e for e in entry_ids if e})
    chunk = 200
    for i in range(0, len(uniq), chunk):
        batch = uniq[i : i + chunk]
        ph = ",".join("?" for _ in batch)
        try:
            for eid, topic in conn.execute(
                f"SELECT id, COALESCE(topic, '') FROM entries WHERE id IN ({ph})",
                batch,
            ).fetchall():
                t = str(topic or "").strip()
                if t:
                    out[str(eid)] = t
        except sqlite3.Error:
            pass
    return out


def _load_trigger_reports_by_entry(conn: sqlite3.Connection, entry_ids: List[str]) -> Dict[str, str]:
    """Fetch fuller worker report text from `triggers` when referenced by an entry id."""
    out: Dict[str, str] = {}
    if not entry_ids or not _table_exists(conn, "triggers"):
        return out
    uniq = sorted({e for e in entry_ids if e})
    chunk = 200
    for i in range(0, len(uniq), chunk):
        batch = uniq[i : i + chunk]
        ph = ",".join("?" for _ in batch)
        try:
            rows = conn.execute(
                f"SELECT json_extract(data, '$.entry'), data FROM triggers "
                f"WHERE source = 'worker' AND json_extract(data, '$.entry') IN ({ph})",
                batch,
            ).fetchall()
            for eid, raw in rows:
                if not eid or not raw:
                    continue
                try:
                    td = json.loads(raw)
                except ValueError:
                    continue
                if not isinstance(td, dict):
                    continue
                meta = td.get("meta") if isinstance(td.get("meta"), dict) else {}
                full = str(meta.get("summary") or td.get("text") or "").strip()
                full = _REPORT_PREFIX_RE.sub("", full).strip()
                if full:
                    out[str(eid)] = full
        except sqlite3.Error:
            pass
    return out


MAX_HIVE_THREADS = 400


def _build_plan_doc(topic: str, workers: List[ProjectedWorker], engines: List[str]) -> Dict[str, Any]:
    tasks: Dict[str, str] = {}
    for w in workers:
        desc = w.label or _first_line(w.task, 48) or w.model_display
        tasks[w.name] = _truncate(desc, 64)

    threads: List[Dict[str, Any]] = []
    used_titles: set[str] = set()

    # Strictly 1 worker = 1 dedicated hexagon around the Coordinator
    # (capped at native swarm_board hive.js hiveThreads limit = 400)
    for idx, w in enumerate(workers[:MAX_HIVE_THREADS]):
        base_title = _truncate(w.label or w.name, 28)
        title = base_title
        if title in used_titles:
            title = _truncate(f"{base_title} ({w.name})", 32)
        suffix = 2
        while title in used_titles:
            title = _truncate(base_title, 24) + f" #{suffix}"
            suffix += 1
        used_titles.add(title)
        goal_tail = _first_line(w.task, 48) or w.name
        threads.append({
            "id": f"th-w-{idx}-{hashlib.sha256(w.name.encode('utf-8')).hexdigest()[:6]}",
            "title": title,
            "goal": _truncate(f"[{w.model_display}] {goal_tail}", 72),
            "tasks": [w.name],
        })

    eng_text = " / ".join(engines[:4]) if engines else "collie"
    return {
        "goal": {
            "title": _truncate(topic, 48),
            "line": f"Collie 话题投影 · {len(workers)} Workers ({eng_text})",
        },
        "tasks": tasks,
        "threads": threads,
    }


def _collect_topic_events(
    conn: sqlite3.Connection,
    topic: str,
    workers: List[ProjectedWorker],
) -> List[Dict[str, Any]]:
    """Build chronologically ordered board.jsonl entries for one projected topic."""
    wmap = {w.name: w for w in workers}
    raw_events: List[Tuple[float, int, str, str]] = []
    has_report_event: Dict[str, bool] = {}

    # 1. Initial dispatch brief per worker from workers table (always complete & exact)
    for idx, w in enumerate(workers):
        header = f"@{w.name} [{w.model_display}]"
        if w.label:
            header = f"{header} {w.label}"
        body = _truncate(w.task, MAX_TASK_CHARS) if w.task else ""
        text = f"{header}\n\n{body}" if body else header
        raw_events.append((w.created_ts, 10 + idx, "coordinator", text))

    # 2. Historical dispatch/report/blocked/stop events from `entries` (strictly read-only)
    entry_rows: List[Tuple[str, int, int, Dict[str, Any]]] = []
    done_entry_ids: List[str] = []
    if _table_exists(conn, "entries"):
        try:
            cur = conn.execute(
                "SELECT id, n, at, data FROM entries WHERE topic = ? ORDER BY n ASC",
                (topic,),
            )
            for eid, n, at_sec, raw_data in cur.fetchall():
                try:
                    d = json.loads(raw_data) if raw_data else {}
                except ValueError:
                    continue
                if not isinstance(d, dict) or d.get("role") != "event":
                    continue
                ref = str(d.get("ref") or "").strip()
                if ref not in wmap:
                    continue
                entry_rows.append((str(eid), int(n or 0), int(at_sec or 0), d))
                if str(d.get("tone") or "") == "done":
                    done_entry_ids.append(str(eid))
        except sqlite3.Error:
            pass

    full_reports = _load_trigger_reports_by_entry(conn, done_entry_ids)
    has_coord_close_note: Dict[str, bool] = {}

    for eid, n, at_sec, d in entry_rows:
        ref = str(d.get("ref") or "").strip()
        w = wmap[ref]
        tone = str(d.get("tone") or "").strip().lower()
        etext = str(d.get("text") or "").strip()
        ets = _parse_ts(d.get("at"), fallback=float(at_sec))

        if tone == "spawn":
            # Avoid duplicating the initial dispatch brief emitted from workers.data.task
            if abs(ets - w.created_ts) <= 15.0:
                continue
            raw_events.append((ets, 1000 + n, "coordinator", f"@{ref} {_truncate(etext, MAX_TASK_CHARS)}"))
        elif tone == "done":
            report_body = full_reports.get(eid) or etext
            # Strip redundant "<worker> 回报：" prefix
            prefix_zh = f"{ref} 回报："
            if report_body.startswith(prefix_zh):
                report_body = report_body[len(prefix_zh) :].strip()
            report_body = _truncate(report_body, MAX_REPORT_CHARS)
            if report_body:
                done_tag = "[done] " if w.state == "hibernated" else ""
                raw_events.append((ets, 1000 + n, ref, f"@coordinator {done_tag}{report_body}"))
                has_report_event[ref] = True
        elif tone == "blocked":
            raw_events.append((ets, 1000 + n, ref, f"@coordinator [等待确认] {_truncate(etext, 500)}"))
        elif tone == "info":
            if etext:
                if w.state == "hibernated" and etext.endswith("已停止"):
                    note = "已休眠（可 --resume 唤醒复用）"
                    has_coord_close_note[ref] = True
                else:
                    note = _truncate(etext, 400)
                raw_events.append((ets, 1000 + n, "coordinator", f"@{ref} {note}"))

    # 3. Synthesize report / error posts from workers table when not already covered by entries
    for idx, w in enumerate(workers):
        if w.last_report and not has_report_event.get(w.name):
            rts = w.report_ts or w.ended_ts or (w.created_ts + 1.0)
            body = _truncate(_REPORT_PREFIX_RE.sub("", w.last_report).strip(), MAX_REPORT_CHARS)
            if body:
                done_tag = "[done] " if w.state == "hibernated" else ""
                raw_events.append((rts, 50000 + idx, w.name, f"@coordinator {done_tag}{body}"))
                if w.state == "hibernated" and not has_coord_close_note.get(w.name):
                    # Closing coordinator note prevents hive.js from mistaking '?' in a finished report as waiting_on
                    cts = max(rts + 1.0, w.ended_ts)
                    raw_events.append((cts, 55000 + idx, "coordinator", f"@{w.name} 已休眠（可 --resume 唤醒复用）"))
                    has_coord_close_note[w.name] = True
        if w.last_error:
            ets = w.ended_ts or (w.created_ts + 2.0)
            raw_events.append((ets, 60000 + idx, w.name, f"@coordinator [异常] {_truncate(w.last_error, 400)}"))

    raw_events.sort(key=lambda item: (item[0], item[1]))
    if len(raw_events) > DEFAULT_MAX_BOARD_EVENTS:
        raw_events = raw_events[-DEFAULT_MAX_BOARD_EVENTS:]

    board: List[Dict[str, Any]] = []
    for seq, (ts, _tie, agent, text) in enumerate(raw_events, start=1):
        board.append({
            "seq": seq,
            "agent": agent,
            "time": _fmt_board_time(ts),
            "text": text,
        })
    return board


def _write_if_changed(path: Path, data: bytes) -> bool:
    """Atomically write file only when content differs, preserving mtime on unchanged reads."""
    try:
        if path.is_file() and path.read_bytes() == data:
            return False
    except OSError:
        pass
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp.{os.getpid()}.{threading.get_ident()}.{secrets.token_hex(4)}")
    try:
        tmp.write_bytes(data)
        os.replace(tmp, path)
    finally:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
    return True


def _materialize_projections(
    projection_root: Path,
    bundles: List[TopicProjectionBundle],
) -> None:
    """Write projected swarm dirs strictly under `<projection_root>/brain/v1/collie/topic/`."""
    with _projection_lock_for(projection_root):
        safe_root = ensure_safe_projection_root(projection_root)
        root_real = os.path.realpath(str(safe_root))
        my_uid = os.getuid() if hasattr(os, "getuid") else None

        topic_base = _ensure_safe_subdir(
            root_real,
            Path(root_real) / "brain" / "v1" / "collie" / "topic",
            my_uid,
        )
        topic_base_real = os.path.realpath(str(topic_base))
        topic_prefix = topic_base_real if topic_base_real.endswith(os.sep) else topic_base_real + os.sep
        active_leaves = set()

        for bundle in bundles:
            leaf = bundle.conv_id.split("/")[-1]
            active_leaves.add(leaf)
            swarm_dir = _ensure_safe_subdir(
                root_real,
                topic_base / leaf / ".system_generated" / "swarm",
                my_uid,
            )

            members_bytes = (json.dumps(bundle.members_doc, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
            board_bytes = (
                "\n".join(json.dumps(line, ensure_ascii=False) for line in bundle.board_lines)
                + ("\n" if bundle.board_lines else "")
            ).encode("utf-8")
            plan_bytes = (json.dumps(bundle.plan_doc, ensure_ascii=False, indent=2) + "\n").encode("utf-8")

            _write_if_changed(swarm_dir / "members.json", members_bytes)
            _write_if_changed(swarm_dir / "board.jsonl", board_bytes)
            _write_if_changed(swarm_dir / "plan.json", plan_bytes)

        # Clean up stale projected topic directories no longer in the active window
        for entry in os.listdir(topic_base):
            if entry in active_leaves:
                continue
            cand = topic_base / entry
            try:
                lst = os.lstat(cand)
            except OSError:
                continue
            if stat.S_ISLNK(lst.st_mode) or not stat.S_ISDIR(lst.st_mode):
                continue
            if my_uid is not None and lst.st_uid != my_uid:
                continue
            if not os.path.realpath(str(cand)).startswith(topic_prefix):
                continue
            shutil.rmtree(cand, ignore_errors=True)


def project_collie_topics(
    *,
    herd_db_path: Path,
    projection_root: Optional[Path] = None,
    max_topics: int = DEFAULT_MAX_PROJECTED_TOPICS,
    max_workers_per_topic: int = DEFAULT_MAX_WORKERS_PER_TOPIC,
    include_topics: Optional[List[str]] = None,
    materialize: bool = True,
) -> Dict[str, Any]:
    """Read Collie topics + workers from herd.db (ro) and materialize virtual swarm_board dirs."""
    root = projection_root or default_projection_root()
    conn = _open_herd_ro(herd_db_path)
    if conn is None:
        return {
            "connected": False,
            "projection_root": str(root),
            "swarms": [],
            "topic_to_id": {},
        }

    try:
        if not _table_exists(conn, "workers"):
            return {
                "connected": True,
                "projection_root": str(root),
                "swarms": [],
                "topic_to_id": {},
            }

        raw_rows = conn.execute(
            "SELECT name, created_at, label, origin_entry, data FROM workers ORDER BY created_at DESC"
        ).fetchall()

        missing_topic_origins: List[str] = []
        parsed_rows: List[Tuple[str, int, str, str, Dict[str, Any]]] = []
        for name, created_at, label, origin_entry, raw_data in raw_rows:
            try:
                data = json.loads(raw_data) if raw_data else {}
            except ValueError:
                data = {}
            if not isinstance(data, dict):
                data = {}
            wname = str(name or "").strip()
            if not wname or wname == "coordinator":
                continue
            orig = str(origin_entry or data.get("origin_entry") or "").strip()
            topic = str(data.get("topic") or "").strip()
            if not topic and orig:
                missing_topic_origins.append(orig)
            parsed_rows.append((wname, int(created_at or 0), str(label or "").strip(), orig, data))

        origin_topics = _load_entry_topics(conn, missing_topic_origins)

        by_topic: Dict[str, List[ProjectedWorker]] = {}
        for wname, created_sec, label, orig, data in parsed_rows:
            topic = str(data.get("topic") or "").strip() or origin_topics.get(orig, "")
            if not topic:
                continue
            eng, model_display = _format_engine_model(
                str(data.get("kind") or ""),
                str(data.get("model") or ""),
                data.get("run"),
                str(data.get("machine") or ""),
            )
            state, killed, wake_mode, resumable = _map_worker_state(data)
            created_ts = _parse_ts(data.get("created_at"), fallback=float(created_sec))
            report_ts = _parse_ts(data.get("report_at"), fallback=0.0)
            ended_ts = _parse_ts(data.get("ended_at"), fallback=0.0)
            latest_ts = max(created_ts, report_ts, ended_ts)

            pw = ProjectedWorker(
                name=wname,
                label=label or str(data.get("label") or "").strip(),
                topic=topic,
                origin_entry=orig,
                kind=eng,
                model_display=model_display,
                machine=str(data.get("machine") or "").strip(),
                state=state,
                killed=killed,
                wake_mode=wake_mode,
                resumable=resumable,
                created_ts=created_ts,
                report_ts=report_ts,
                ended_ts=ended_ts,
                task=str(data.get("task") or "").strip(),
                last_report=str(data.get("last_report") or "").strip(),
                last_error=str(data.get("last_error") or "").strip(),
                raw_status=str(data.get("status") or "").strip(),
                ended=bool(data.get("ended")),
                stopped=bool(data.get("stopped")),
                latest_ts=latest_ts,
            )
            by_topic.setdefault(topic, []).append(pw)

        # Rank topics: active/waiting first, then most recently updated
        topic_rank_list: List[Tuple[int, float, str]] = []
        for topic, ws in by_topic.items():
            has_working = any(w.state == "working" for w in ws)
            has_waiting = any(w.state == "waiting" for w in ws)
            bucket = 0 if has_working else (1 if has_waiting else 2)
            max_ts = max((w.latest_ts for w in ws), default=0.0)
            topic_rank_list.append((bucket, -max_ts, topic))
        topic_rank_list.sort()

        selected_topics = [t for _, _, t in topic_rank_list[: max(1, int(max_topics))]]
        if include_topics:
            seen_topics = set(selected_topics)
            by_topic_lower = {k.lower(): k for k in by_topic}
            for raw_t in include_topics:
                cand = str(raw_t or "").strip()
                if not cand:
                    continue
                exact = cand if cand in by_topic else by_topic_lower.get(cand.lower(), "")
                if exact and exact not in seen_topics:
                    selected_topics.append(exact)
                    seen_topics.add(exact)

        bundles: List[TopicProjectionBundle] = []
        swarms_out: List[Dict[str, Any]] = []
        topic_to_id: Dict[str, str] = {}

        for topic in selected_topics:
            all_ws = by_topic[topic]
            # Keep all active (working/waiting) workers + most recent hibernated/killed workers up to cap
            active_ws = [w for w in all_ws if w.state in ("working", "waiting")]
            inactive_ws = [w for w in all_ws if w.state not in ("working", "waiting")]
            inactive_ws.sort(key=lambda w: w.latest_ts, reverse=True)
            keep_inactive = max(0, max_workers_per_topic - len(active_ws))
            ws = active_ws + inactive_ws[:keep_inactive]
            ws.sort(key=lambda w: (w.created_ts, w.name))

            conv_id = topic_projection_id(topic)
            topic_to_id[topic] = conv_id

            board_lines = _collect_topic_events(conn, topic, ws)
            head_seq = board_lines[-1]["seq"] if board_lines else 0

            # Compute last_read_seq per worker
            last_mention_seq: Dict[str, int] = {}
            for line in board_lines:
                txt = line.get("text", "")
                ag = line.get("agent", "")
                seq_num = int(line.get("seq", 0))
                if ag in last_mention_seq or ag != "coordinator":
                    last_mention_seq[ag] = seq_num
                for w in ws:
                    if f"@{w.name}" in txt:
                        last_mention_seq[w.name] = seq_num

            members_map: Dict[str, Any] = {
                "coordinator": {
                    "conversation_id": conv_id,
                    "model": "Collie Router",
                    "role": "coordinator",
                    "wake_mode": "mentions",
                    "last_read_seq": head_seq,
                    "killed": False,
                }
            }
            for w in ws:
                settled = w.killed or w.state == "hibernated"
                members_map[w.name] = {
                    "conversation_id": _worker_conv_id(w.name),
                    "model": w.model_display,
                    "role": "worker",
                    "wake_mode": w.wake_mode,
                    "last_read_seq": head_seq if settled else last_mention_seq.get(w.name, head_seq),
                    "killed": w.killed,
                }

            members_doc = {
                "title": topic,
                "members": members_map,
            }

            engines = sorted({w.kind for w in ws if w.kind})
            machines = sorted({w.machine for w in ws if w.machine})
            plan_doc = _build_plan_doc(topic, ws, engines)

            working_workers = sum(1 for w in ws if w.state == "working")
            waiting_workers = sum(1 for w in ws if w.state == "waiting")
            hibernated_workers = sum(1 for w in ws if w.state == "hibernated")
            killed_workers = sum(1 for w in ws if w.state in ("killed", "failed"))

            # Coordinator counts as 1 live waiting member; hibernated-resumable workers stay non-killed
            total_agents = 1 + len(ws)
            live_agents = 1 + working_workers + waiting_workers + hibernated_workers
            waiting_agents = 1 + waiting_workers + hibernated_workers
            working_agents = working_workers
            killed_agents = killed_workers

            if working_workers > 0:
                status = "active"
            elif waiting_workers > 0:
                status = "waiting"
            else:
                status = "done"

            latest_w = max(ws, key=lambda w: w.latest_ts)
            latest_ts = max(w.latest_ts for w in ws)
            if board_lines:
                bt = _parse_ts(board_lines[-1]["time"].replace(" ", "T"), fallback=0.0)
                if bt > latest_ts:
                    latest_ts = bt

            summary = {
                "id": conv_id,
                "short_id": conv_id.split("/")[-1][:8],
                "title": topic,
                "app_data_name": "collie-projection",
                "source_type": "collie_projection",
                "source_kind": "projection",
                "remote_swarm_id": "",
                "status": status,
                "agent_count": total_agents,
                "worker_count": len(ws),
                "total_topic_workers": len(all_ws),
                "live_agents": live_agents,
                "working_agents": working_agents,
                "waiting_agents": waiting_agents,
                "hibernated_agents": hibernated_workers,
                "killed_agents": killed_agents,
                "engines": engines,
                "machines": machines,
                "head_seq": head_seq,
                "message_count": len(board_lines),
                "has_view": False,
                "has_plan": True,
                "updated_at": round(latest_ts, 3),
                "collie": {
                    "worker_name": latest_w.name,
                    "worker_names": [w.name for w in ws],
                    "label": latest_w.label,
                    "topic": topic,
                    "origin_entry": latest_w.origin_entry,
                    "status": status,
                    "ended": status == "done",
                    "stopped": status == "done",
                    "kind": ", ".join(engines),
                    "engines": engines,
                    "machines": machines,
                    "machine": machines[0] if machines else "",
                    "match_via": "projection",
                },
            }

            bundles.append(
                TopicProjectionBundle(
                    topic=topic,
                    conv_id=conv_id,
                    workers=ws,
                    members_doc=members_doc,
                    board_lines=board_lines,
                    plan_doc=plan_doc,
                    summary=summary,
                )
            )
            swarms_out.append(summary)

        if materialize:
            _materialize_projections(root, bundles)

        return {
            "connected": True,
            "projection_root": str(root),
            "swarms": swarms_out,
            "topic_to_id": topic_to_id,
        }
    except sqlite3.Error:
        return {
            "connected": False,
            "projection_root": str(root),
            "swarms": [],
            "topic_to_id": {},
        }
    finally:
        try:
            conn.close()
        except sqlite3.Error:
            pass

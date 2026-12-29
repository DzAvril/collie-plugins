#!/usr/bin/env python3
"""Read-only Antigravity Swarm discovery & Collie herd.db correlation.

Strict safety invariants:
- NEVER writes to ~/.gemini/* or ~/.collie/herd.db.
- Opens herd.db strictly via SQLite URI `mode=ro` + `PRAGMA query_only = ON`.
- Validates paths stay within each brain/ directory via realpath checks.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote

from projection import (
    DEFAULT_MAX_PROJECTED_TOPICS,
    default_projection_root,
    project_collie_topics,
)

ID_RE = re.compile(r"^[0-9a-f-]{8,}$", re.IGNORECASE)
V1_REALM_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
V2_HINT_RE = re.compile(r"^[A-Za-z0-9_-]{1,255}$")
V1_ACTOR_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}(?:@[A-Za-z0-9][A-Za-z0-9_.-]{0,63})?$")
V1_LEAF_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$")
WORKER_NOTE_RE = re.compile(r'Local collaboration notes for worker "([^"]+)"')
ROLE_WORKER_RE = re.compile(r"^(?:narrator|monitor)(?:-\d+)?$")

MAX_JSON_BYTES = 128 * 1024
MAX_TRANSCRIPT_HEAD_BYTES = 8 * 1024
MAX_BOARD_TAIL_BYTES = 32 * 1024


def default_app_data_dirs(home: Optional[Path] = None) -> List[Path]:
    """Return Antigravity appData roots to scan, read-only.

    Respects `AGY_SWARM_APP_DATA_DIRS` (os.pathsep-separated) or
    `ANTIGRAVITY_SIDECAR_APP_DATA_DIR` (single dir) for isolated testing.
    Otherwise scans ~/.gemini/antigravity-cli and ~/.gemini/antigravity.
    """
    multi = os.environ.get("AGY_SWARM_APP_DATA_DIRS", "").strip()
    if multi:
        out: List[Path] = []
        for raw in multi.split(os.pathsep):
            p = raw.strip()
            if p:
                out.append(Path(p).expanduser().resolve())
        return out

    single = os.environ.get("ANTIGRAVITY_SIDECAR_APP_DATA_DIR", "").strip()
    if single:
        return [Path(single).expanduser().resolve()]

    base = (home or Path.home()) / ".gemini"
    return [base / "antigravity-cli", base / "antigravity"]


def default_herd_db_path(home: Optional[Path] = None) -> Path:
    override = os.environ.get("AGY_SWARM_HERD_DB", "").strip()
    if override:
        return Path(override).expanduser()
    cdir = os.environ.get("COLLIE_HOME") or os.environ.get("COLLIE_DIR") or str((home or Path.home()) / ".collie")
    return Path(cdir).expanduser() / "herd.db"


def is_valid_conv_id(cid: str) -> bool:
    """Validate a native Antigravity or v1/v2 virtual swarm conversation ID."""
    if not isinstance(cid, str) or not cid or ".." in cid or "\\" in cid or "\x00" in cid:
        return False
    if ID_RE.match(cid):
        return True
    parts = cid.split("/")
    if parts[0] == "v1" and len(parts) == 4:
        return bool(
            V1_REALM_RE.match(parts[1])
            and V1_ACTOR_RE.match(parts[2])
            and V1_LEAF_RE.match(parts[3])
        )
    if parts[0] == "v2" and len(parts) == 5:
        return bool(
            V1_REALM_RE.match(parts[1])
            and V1_ACTOR_RE.match(parts[2])
            and V2_HINT_RE.match(parts[3])
            and V1_LEAF_RE.match(parts[4])
        )
    return False


def _safe_within(root_real: str, candidate: Path) -> bool:
    try:
        real = os.path.realpath(str(candidate))
        prefix = root_real if root_real.endswith(os.sep) else root_real + os.sep
        return real.startswith(prefix)
    except OSError:
        return False


def _read_json_bounded(path: Path, max_bytes: int = MAX_JSON_BYTES) -> Optional[Dict[str, Any]]:
    try:
        st = path.stat()
        if not path.is_file() or st.st_size <= 0 or st.st_size > max_bytes:
            return None
        raw = path.read_text(encoding="utf-8", errors="replace")
        obj = json.loads(raw)
        return obj if isinstance(obj, dict) else None
    except (OSError, ValueError):
        return None


def _read_board_stats(board_path: Path) -> Tuple[int, int, float]:
    """Return (head_seq, line_count_approx, mtime) from board.jsonl without reading huge files fully."""
    try:
        st = board_path.stat()
        if not board_path.is_file():
            return (0, 0, 0.0)
        size = st.st_size
        mtime = st.st_mtime
        if size <= 0:
            return (0, 0, mtime)
        with board_path.open("rb") as fh:
            if size <= MAX_BOARD_TAIL_BYTES:
                data = fh.read()
                lines = [ln for ln in data.splitlines() if ln.strip()]
                line_count = len(lines)
            else:
                fh.seek(max(0, size - MAX_BOARD_TAIL_BYTES))
                data = fh.read()
                lines = [ln for ln in data.splitlines()[1:] if ln.strip()]
                line_count = 0
        head_seq = 0
        for raw_line in reversed(lines):
            try:
                obj = json.loads(raw_line.decode("utf-8", errors="replace"))
                if isinstance(obj, dict):
                    seq = int(obj.get("seq") or 0)
                    if seq > 0:
                        head_seq = seq
                        break
            except (ValueError, TypeError):
                continue
        if line_count == 0 and head_seq > 0:
            line_count = head_seq
        return (head_seq or line_count, line_count, mtime)
    except OSError:
        return (0, 0, 0.0)


def _extract_worker_name_from_transcript(brain_dir: Path, conv_id: str) -> Optional[str]:
    """Read ONLY the first bounded chunk of coordinator transcript.jsonl to recover Collie worker name."""
    parts = conv_id.split("/")
    for fname in ("transcript.jsonl", "transcript_full.jsonl"):
        p = brain_dir.joinpath(*parts, ".system_generated", "logs", fname)
        try:
            if not p.is_file():
                continue
            with p.open("rb") as fh:
                head = fh.read(MAX_TRANSCRIPT_HEAD_BYTES).decode("utf-8", errors="replace")
            first_line = head.splitlines()[0] if head else ""
            m = WORKER_NOTE_RE.search(first_line)
            if m:
                return m.group(1).strip()
        except OSError:
            continue
    return None


def _list_brain_conv_ids(brain_dir: Path) -> List[str]:
    if not brain_dir.is_dir():
        return []
    try:
        root_real = os.path.realpath(str(brain_dir))
    except OSError:
        return []
    ids: List[str] = []
    try:
        entries = sorted(os.listdir(brain_dir))
    except OSError:
        return []
    for name in entries:
        if ID_RE.match(name):
            cand = brain_dir / name
            if cand.is_dir() and _safe_within(root_real, cand):
                ids.append(name)

    for ver in ("v1", "v2"):
        vdir = brain_dir / ver
        if not vdir.is_dir() or not _safe_within(root_real, vdir):
            continue
        try:
            realms = sorted(os.listdir(vdir))
        except OSError:
            continue
        for realm in realms:
            if not V1_REALM_RE.match(realm):
                continue
            rdir = vdir / realm
            if not rdir.is_dir() or not _safe_within(root_real, rdir):
                continue
            try:
                actors = sorted(os.listdir(rdir))
            except OSError:
                continue
            for actor in actors:
                if ".." in actor or not V1_ACTOR_RE.match(actor):
                    continue
                adir = rdir / actor
                if not adir.is_dir() or not _safe_within(root_real, adir):
                    continue
                if ver == "v1":
                    try:
                        leaves = sorted(os.listdir(adir))
                    except OSError:
                        continue
                    for leaf in leaves:
                        if V1_LEAF_RE.match(leaf):
                            ldir = adir / leaf
                            if ldir.is_dir() and _safe_within(root_real, ldir):
                                ids.append(f"v1/{realm}/{actor}/{leaf}")
                else:
                    try:
                        hints = sorted(os.listdir(adir))
                    except OSError:
                        continue
                    for hint in hints:
                        if not V2_HINT_RE.match(hint):
                            continue
                        hdir = adir / hint
                        if not hdir.is_dir() or not _safe_within(root_real, hdir):
                            continue
                        try:
                            leaves = sorted(os.listdir(hdir))
                        except OSError:
                            continue
                        for leaf in leaves:
                            if V1_LEAF_RE.match(leaf):
                                ldir = hdir / leaf
                                if ldir.is_dir() and _safe_within(root_real, ldir):
                                    ids.append(f"v2/{realm}/{actor}/{hint}/{leaf}")
    return ids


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


def load_herd_index(db_path: Optional[Path] = None) -> Dict[str, Any]:
    """Read-only index of Collie antigravity/agy workers and router session from herd.db."""
    path = db_path or default_herd_db_path()
    result: Dict[str, Any] = {
        "connected": False,
        "by_session": {},
        "by_name": {},
        "router_session": "",
    }
    conn = _open_herd_ro(path)
    if conn is None:
        return result
    try:
        result["connected"] = True
        cur = conn.execute("SELECT name, label, origin_entry, created_at, data FROM workers")
        for name, label, origin_entry, created_at, raw_data in cur.fetchall():
            try:
                data = json.loads(raw_data) if raw_data else {}
            except ValueError:
                data = {}
            if not isinstance(data, dict):
                data = {}
            kind = str(data.get("kind") or "").lower()
            session = str(data.get("session") or "").strip()
            meta = {
                "worker_name": str(name or ""),
                "label": str(label or data.get("label") or "").strip(),
                "topic": str(data.get("topic") or "").strip(),
                "origin_entry": str(origin_entry or "").strip(),
                "created_at": int(created_at or 0),
                "session": session,
                "kind": kind,
                "status": str(data.get("status") or "").strip(),
                "ended": bool(data.get("ended")),
                "stopped": bool(data.get("stopped")),
                "machine": str(data.get("machine") or "").strip(),
                "cwd": str(data.get("cwd") or "").strip(),
                "model": str(data.get("model") or "").strip(),
            }
            if kind in ("antigravity", "agy") or session:
                result["by_name"][meta["worker_name"]] = meta
                if session:
                    prev = result["by_session"].get(session)
                    if prev is None or (kind in ("antigravity", "agy") and prev.get("kind") not in ("antigravity", "agy")) or meta["created_at"] >= prev.get("created_at", 0):
                        result["by_session"][session] = meta

        try:
            row = conn.execute("SELECT v FROM kv WHERE k = 'router_canonical'").fetchone()
            if row and row[0]:
                rc = json.loads(row[0])
                if isinstance(rc, dict) and rc.get("session"):
                    result["router_session"] = str(rc["session"]).strip()
        except (sqlite3.Error, ValueError):
            pass
    except sqlite3.Error:
        pass
    finally:
        try:
            conn.close()
        except sqlite3.Error:
            pass
    return result


def _is_role_worker(name: str, m: Dict[str, Any]) -> bool:
    role = str(m.get("role") or "")
    if role and role not in ("worker", "coordinator"):
        return True
    return bool(ROLE_WORKER_RE.match(name))


def _compute_swarm_summary(
    app_data: Path,
    brain_dir: Path,
    conv_id: str,
    swarm_dir: Path,
    herd: Dict[str, Any],
) -> Optional[Dict[str, Any]]:
    members_path = swarm_dir / "members.json"
    anchor_path = swarm_dir / "swarm.json"
    board_path = swarm_dir / "board.jsonl"
    view_path = swarm_dir / "view.json"
    plan_path = swarm_dir / "plan.json"

    has_members = members_path.is_file()
    has_anchor = anchor_path.is_file()
    if not has_members and not has_anchor:
        return None

    roster = _read_json_bounded(members_path) if has_members else None
    anchor = _read_json_bounded(anchor_path, 8192) if (has_anchor and not has_members) else None
    view_doc = _read_json_bounded(view_path)
    plan_doc = _read_json_bounded(plan_path)
    head_seq, msg_count, board_mtime = _read_board_stats(board_path)

    raw_members = roster.get("members") if isinstance(roster, dict) and isinstance(roster.get("members"), dict) else {}
    member_entries: List[Tuple[str, Dict[str, Any]]] = [
        (str(k), v) for k, v in raw_members.items() if isinstance(v, dict)
    ]

    # Fallback narrator view.json path (<brain>/<narratorConv>/swarm_view/view.json)
    if view_doc is None:
        brain_real = os.path.realpath(str(brain_dir))
        for mname, mobj in member_entries:
            role = str(mobj.get("role") or "")
            if role == "narrator" or mname == "narrator" or mname.startswith("narrator-"):
                nconv = str(mobj.get("conversation_id") or "").strip()
                if nconv and is_valid_conv_id(nconv):
                    alt_view = brain_dir.joinpath(*nconv.split("/"), "swarm_view", "view.json")
                    if _safe_within(brain_real, alt_view) and alt_view.is_file():
                        view_doc = _read_json_bounded(alt_view)
                        if view_doc is not None:
                            view_path = alt_view
                            break

    total_agents = 0
    live_agents = 0
    working_agents = 0
    waiting_agents = 0
    killed_agents = 0
    member_conv_ids: List[str] = []

    for mname, mobj in member_entries:
        mcid = str(mobj.get("conversation_id") or "").strip()
        if mcid:
            member_conv_ids.append(mcid)
        if _is_role_worker(mname, mobj):
            continue
        total_agents += 1
        if mobj.get("killed"):
            killed_agents += 1
        else:
            live_agents += 1
            wm = str(mobj.get("wake_mode") or "")
            if wm in ("mentions", "anything"):
                waiting_agents += 1
            else:
                working_agents += 1

    # Collie correlation: 1) coordinator conv_id, 2) member conv_id, 3) transcript first-line worker note
    collie_meta = herd["by_session"].get(conv_id)
    match_via = "coordinator" if collie_meta else ""
    if collie_meta is None:
        for mcid in member_conv_ids:
            hit = herd["by_session"].get(mcid)
            if hit:
                collie_meta = hit
                match_via = "member"
                break
    if collie_meta is None:
        wname = _extract_worker_name_from_transcript(brain_dir, conv_id)
        if wname and wname in herd["by_name"]:
            collie_meta = herd["by_name"][wname]
            match_via = "transcript"
    if collie_meta is None and herd.get("router_session") and conv_id == herd["router_session"]:
        collie_meta = {
            "worker_name": "router",
            "label": "Collie Router",
            "topic": "",
            "origin_entry": "",
            "session": conv_id,
            "kind": "antigravity",
            "status": "working",
            "ended": False,
            "stopped": False,
            "machine": "",
            "cwd": "",
            "model": "",
        }
        match_via = "router"

    # Compute title
    title = ""
    if isinstance(roster, dict):
        title = str(roster.get("title") or "").strip()
    if not title and isinstance(view_doc, dict):
        goal = view_doc.get("goal")
        if isinstance(goal, dict) and goal.get("title"):
            title = str(goal.get("title")).strip()
        elif view_doc.get("headline"):
            title = str(view_doc.get("headline")).strip()[:64]
    if not title and isinstance(plan_doc, dict):
        goal = plan_doc.get("goal")
        if isinstance(goal, dict) and goal.get("title"):
            title = str(goal.get("title")).strip()
    if not title and collie_meta:
        title = collie_meta.get("topic") or collie_meta.get("label") or collie_meta.get("worker_name") or ""
    if not title:
        title = f"Swarm {conv_id.split('/')[-1][:8]}"

    mtimes = [board_mtime]
    for p in (members_path, anchor_path, view_path, plan_path):
        try:
            if p.is_file():
                mtimes.append(p.stat().st_mtime)
        except OSError:
            pass
    updated_at = max(mtimes) if mtimes else 0.0

    # Derive coarse status for top switcher pill
    if not has_members and has_anchor:
        status = "remote"
    elif total_agents > 0 and live_agents == 0:
        status = "done"
    elif total_agents > 1 and live_agents == 1 and killed_agents > 0:
        # Only coordinator left alive after all workers retired
        status = "done" if (collie_meta and (collie_meta.get("ended") or collie_meta.get("stopped"))) else "waiting"
    elif working_agents > 0 and not (collie_meta and (collie_meta.get("ended") or collie_meta.get("stopped"))):
        status = "active"
    else:
        status = "waiting"

    collie_out = None
    if collie_meta:
        collie_out = {
            "worker_name": collie_meta["worker_name"],
            "label": collie_meta["label"],
            "topic": collie_meta["topic"],
            "origin_entry": collie_meta["origin_entry"],
            "status": collie_meta["status"],
            "ended": collie_meta["ended"],
            "stopped": collie_meta["stopped"],
            "kind": collie_meta["kind"],
            "machine": collie_meta["machine"],
            "match_via": match_via,
        }

    return {
        "id": conv_id,
        "short_id": conv_id.split("/")[-1][:8],
        "title": title,
        "app_data_name": app_data.name,
        "source_type": "native",
        "source_kind": "remote" if (not has_members and has_anchor) else "local",
        "remote_swarm_id": str(anchor.get("swarm_id") or "") if isinstance(anchor, dict) else "",
        "status": status,
        "agent_count": total_agents,
        "live_agents": live_agents,
        "working_agents": working_agents,
        "waiting_agents": waiting_agents,
        "killed_agents": killed_agents,
        "head_seq": head_seq,
        "message_count": msg_count,
        "has_view": view_doc is not None,
        "has_plan": plan_doc is not None,
        "updated_at": round(updated_at, 3),
        "collie": collie_out,
    }


def discover_swarms(
    app_data_dirs: Optional[List[Path]] = None,
    herd_db_path: Optional[Path] = None,
    projection_root: Optional[Path] = None,
    enable_collie_projection: bool = True,
    max_projected_topics: int = DEFAULT_MAX_PROJECTED_TOPICS,
    include_topics: Optional[List[str]] = None,
    managed_store: Optional[Any] = None,
) -> Dict[str, Any]:
    """Scan Managed Swarms, local Antigravity brain directories, and Collie topic projections."""
    dirs = app_data_dirs if app_data_dirs is not None else default_app_data_dirs()
    db_path = herd_db_path or default_herd_db_path()
    herd = load_herd_index(db_path)

    seen: set[str] = set()
    managed_swarms: List[Dict[str, Any]] = []
    if managed_store is not None:
        for item in managed_store.list_swarms():
            sid = str(item.get("id") or "")
            if sid and sid not in seen:
                seen.add(sid)
                managed_swarms.append(item)

    native_swarms: List[Dict[str, Any]] = []
    scanned_roots: List[Dict[str, Any]] = []

    for app_data in dirs:
        brain_dir = app_data / "brain"
        exists = brain_dir.is_dir()
        scanned_roots.append({
            "name": app_data.name,
            "path": str(brain_dir),
            "exists": exists,
        })
        if not exists:
            continue
        for conv_id in _list_brain_conv_ids(brain_dir):
            if conv_id in seen:
                continue
            swarm_dir = brain_dir.joinpath(*conv_id.split("/"), ".system_generated", "swarm")
            if not swarm_dir.is_dir():
                continue
            item = _compute_swarm_summary(app_data, brain_dir, conv_id, swarm_dir, herd)
            if item is not None:
                seen.add(conv_id)
                native_swarms.append(item)

    status_rank = {"active": 0, "waiting": 1, "remote": 2, "stopped": 3, "done": 4}
    source_rank = {"managed": 0, "native": 1, "collie_projection": 2}
    native_swarms.sort(key=lambda s: (status_rank.get(s["status"], 9), -float(s["updated_at"]), s["id"]))

    projected_swarms: List[Dict[str, Any]] = []
    proj_root_str = ""
    if enable_collie_projection:
        try:
            proj_res = project_collie_topics(
                herd_db_path=db_path,
                projection_root=projection_root or default_projection_root(),
                max_topics=max_projected_topics,
                include_topics=include_topics,
                materialize=True,
            )
            proj_root_str = str(proj_res.get("projection_root") or "")
            for item in proj_res.get("swarms", []):
                if item["id"] not in seen:
                    seen.add(item["id"])
                    projected_swarms.append(item)
        except (PermissionError, OSError) as exc:
            sys.stderr.write(f"[agy-swarm-viewer] projection skipped (fail-closed root check): {exc}\n")

    swarms = managed_swarms + native_swarms + projected_swarms
    swarms.sort(
        key=lambda s: (
            status_rank.get(s["status"], 9),
            source_rank.get(str(s.get("source_type") or ""), 9),
            -float(s["updated_at"]),
            s["id"],
        )
    )

    digest_payload = json.dumps(swarms, sort_keys=True, ensure_ascii=False).encode("utf-8")
    digest = hashlib.sha256(digest_payload).hexdigest()[:16]

    return {
        "swarms": swarms,
        "managed_count": len(managed_swarms),
        "native_count": len(native_swarms),
        "projection_count": len(projected_swarms),
        "managed_root": str(managed_store.root) if managed_store is not None else "",
        "projection_root": proj_root_str,
        "roots": scanned_roots,
        "herd_db_connected": bool(herd["connected"]),
        "digest": digest,
        "updated_at": round(time.time(), 3),
    }


def resolve_topic_name_from_herd(db_path: Path, topic_id: str) -> str:
    """Resolve a Collie entry/topic_id to its topic title strictly read-only."""
    tid = str(topic_id or "").strip()
    if not tid:
        return ""
    conn = _open_herd_ro(db_path)
    if conn is None:
        return ""
    try:
        try:
            row = conn.execute(
                "SELECT COALESCE(topic, '') FROM entries WHERE id = ? LIMIT 1",
                (tid,),
            ).fetchone()
            if row and str(row[0] or "").strip():
                return str(row[0]).strip()
        except sqlite3.Error:
            pass
        try:
            for (raw_data,) in conn.execute(
                "SELECT data FROM workers WHERE origin_entry = ? ORDER BY created_at DESC LIMIT 5",
                (tid,),
            ).fetchall():
                try:
                    data = json.loads(raw_data) if raw_data else {}
                except ValueError:
                    data = {}
                if isinstance(data, dict):
                    t = str(data.get("topic") or "").strip()
                    if t:
                        return t
        except sqlite3.Error:
            pass
    finally:
        try:
            conn.close()
        except sqlite3.Error:
            pass
    return ""


def resolve_topic_swarm(
    swarms: List[Dict[str, Any]],
    *,
    db_path: Path,
    topic_id: str = "",
    topic: str = "",
) -> Dict[str, Any]:
    """Match a requested Collie topic_id and/or topic title to the best Swarm."""
    tid = str(topic_id or "").strip()
    req_topic = str(topic or "").strip()
    resolved_topic = resolve_topic_name_from_herd(db_path, tid) or req_topic
    resolved_low = resolved_topic.lower()

    matched: List[Tuple[Tuple[int, int, int, float, str], Dict[str, Any]]] = []
    status_rank = {"active": 0, "waiting": 1, "remote": 2, "stopped": 3, "done": 4}

    for s in swarms:
        c = s.get("collie") or {}
        c_orig = str(c.get("origin_entry") or "").strip()
        c_anchors = {str(x).strip() for x in (c.get("anchor_entries") or []) if str(x).strip()}
        c_topic = str(c.get("topic") or "").strip()
        title = str(s.get("title") or "").strip()

        by_origin = bool(tid and (c_orig == tid or tid in c_anchors))
        by_topic = bool(
            resolved_low
            and (
                (c_topic and c_topic.lower() == resolved_low)
                or (title and title.lower() == resolved_low)
            )
        )
        if not (by_origin or by_topic):
            continue

        # Rank: active/waiting first; exact origin/anchor match first; managed > projection > native.
        src_rank = {"managed": 0, "collie_projection": 1, "native": 2}.get(str(s.get("source_type") or ""), 3)
        origin_rank = 0 if by_origin else 1
        key = (
            status_rank.get(str(s.get("status") or ""), 9),
            origin_rank,
            src_rank,
            -float(s.get("updated_at") or 0.0),
            str(s.get("id") or ""),
        )
        matched.append((key, s))

    matched.sort(key=lambda item: item[0])
    matched_ids = [str(s.get("id") or "") for _, s in matched if s.get("id")]
    return {
        "requested_topic_id": tid,
        "requested_topic": req_topic,
        "resolved_topic": resolved_topic,
        "matched_id": matched_ids[0] if matched_ids else "",
        "matched_ids": matched_ids,
        "matched_count": len(matched_ids),
    }


def _topic_map_from_herd(db_path: Path, topic_ids: List[str]) -> Dict[str, Dict[str, Any]]:
    """Map Collie topic_id (entry id) -> {topic_name, worker_names} read-only."""
    out: Dict[str, Dict[str, Any]] = {}
    if not topic_ids:
        return out
    conn = _open_herd_ro(db_path)
    if conn is None:
        return out
    try:
        placeholders = ",".join("?" for _ in topic_ids)
        entry_topics: Dict[str, str] = {}
        try:
            for eid, topic in conn.execute(
                f"SELECT id, COALESCE(topic, '') FROM entries WHERE id IN ({placeholders})",
                topic_ids,
            ).fetchall():
                entry_topics[str(eid)] = str(topic or "").strip()
        except sqlite3.Error:
            pass
        for tid in topic_ids:
            out[tid] = {"topic_name": entry_topics.get(tid, ""), "origin_entry": tid}
    finally:
        try:
            conn.close()
        except sqlite3.Error:
            pass
    return out


def build_topic_swarm_response(
    topic_ids: List[str],
    view: str = "summary",
    lang: str = "zh",
    app_data_dirs: Optional[List[Path]] = None,
    herd_db_path: Optional[Path] = None,
    projection_root: Optional[Path] = None,
    enable_collie_projection: bool = True,
    managed_store: Optional[Any] = None,
) -> Dict[str, Any]:
    """Read-only Collie message_actions handler for `/topic-swarm`."""
    db_path = herd_db_path or default_herd_db_path()
    disc = discover_swarms(
        app_data_dirs=app_data_dirs,
        herd_db_path=db_path,
        projection_root=projection_root,
        enable_collie_projection=enable_collie_projection,
        managed_store=managed_store,
    )
    swarms = disc["swarms"]
    topic_info = _topic_map_from_herd(db_path, topic_ids)

    def match_swarms(tid: str) -> List[Dict[str, Any]]:
        tname = topic_info.get(tid, {}).get("topic_name", "")
        tname_low = tname.lower()
        matched: List[Dict[str, Any]] = []
        for s in swarms:
            c = s.get("collie")
            if not c:
                continue
            anchors = {str(x).strip() for x in (c.get("anchor_entries") or []) if str(x).strip()}
            c_topic = str(c.get("topic") or "").strip().lower()
            s_title = str(s.get("title") or "").strip().lower()
            if (
                c.get("origin_entry") == tid
                or tid in anchors
                or (tname_low and (c_topic == tname_low or s_title == tname_low))
            ):
                matched.append(s)
        src_rank = {"managed": 0, "native": 1, "collie_projection": 2}
        matched.sort(key=lambda s: (src_rank.get(str(s.get("source_type") or ""), 9), -float(s.get("updated_at") or 0)))
        return matched

    is_zh = str(lang or "zh").lower().startswith("zh")

    if view == "summary":
        badges: Dict[str, Dict[str, str]] = {}
        for tid in topic_ids[:64]:
            ms = match_swarms(tid)
            if not ms:
                continue
            top = ms[0]
            ac = top["agent_count"]
            seq = top["head_seq"]
            val = f"{ac} Agents · #{seq}"
            exact = f"{top['title']} ({top['status']}, {len(ms)} swarm)"
            badges[tid] = {"value": val, "exact": exact}
        return {"badges": badges}

    tid = topic_ids[0] if topic_ids else ""
    ms = match_swarms(tid) if tid else []
    if not ms:
        return {
            "title": "蜂群状态" if is_zh else "Swarm Status",
            "note": (
                "当前话题未关联本机 Antigravity 蜂群。在独立 Antigravity Agent 首行发送 /swarm 即可启动。"
                if is_zh
                else "No local Antigravity swarm linked to this topic. Send /swarm on the first line of a standalone Antigravity Agent."
            ),
        }

    top = ms[0]
    status_zh = {"active": "执行中", "waiting": "等待唤醒", "stopped": "已停机", "done": "已结束", "remote": "远端蜂群"}
    st_label = status_zh.get(top["status"], top["status"]) if is_zh else top["status"]
    metrics = [
        {"label": "关联蜂群" if is_zh else "Swarms", "value": str(len(ms))},
        {"label": "Agent 数量" if is_zh else "Agents", "value": f"{top['live_agents']}/{top['agent_count']}"},
        {"label": "状态" if is_zh else "Status", "value": st_label},
        {"label": "消息进度" if is_zh else "Head Seq", "value": f"#{top['head_seq']}"},
    ]
    groups = []
    for s in ms[:16]:
        c = s.get("collie") or {}
        rows = [
            {"label": "Swarm ID", "value": s["short_id"], "exact": s["id"]},
            {"label": "关联 Agent" if is_zh else "Linked Agent", "value": c.get("worker_name") or "-"},
            {"label": "活跃 / 总计" if is_zh else "Live / Total", "value": f"{s['live_agents']} / {s['agent_count']} Agents"},
            {"label": "最新消息" if is_zh else "Latest Post", "value": f"#{s['head_seq']}"},
        ]
        groups.append({
            "title": s["title"][:48],
            "subtitle": status_zh.get(s["status"], s["status"]) if is_zh else s["status"],
            "rows": rows,
        })
    return {
        "title": "蜂群状态" if is_zh else "Swarm Status",
        "metrics": metrics,
        "groups": groups,
        "note": (
            "可在侧栏「Swarm 观察台」查看完整原版 Overview / Board / Members / Graph 界面。"
            if is_zh
            else "Open Swarm Viewer in the sidebar for the full native Overview / Board / Members / Graph UI."
        ),
    }


def _resolve_worker_session_from_herd(db_path: Path, worker_name: str) -> str:
    """Look up a Collie worker's session ID strictly read-only from herd.db."""
    wname = (worker_name or "").strip()
    if not wname:
        return ""
    conn = _open_herd_ro(db_path)
    if conn is None:
        return ""
    try:
        row = conn.execute("SELECT data FROM workers WHERE name = ?", (wname,)).fetchone()
        if row and row[0]:
            try:
                d = json.loads(row[0])
                if isinstance(d, dict):
                    return str(d.get("session") or "").strip()
            except ValueError:
                pass
    except sqlite3.Error:
        pass
    finally:
        try:
            conn.close()
        except sqlite3.Error:
            pass
    return ""


def build_worker_swarm_response(
    *,
    worker: str = "",
    session: str = "",
    kind: str = "",
    topic: str = "",
    machine: str = "",
    view: str = "probe",
    lang: str = "zh",
    app_data_dirs: Optional[List[Path]] = None,
    herd_db_path: Optional[Path] = None,
) -> Dict[str, Any]:
    """Read-only Collie worker-scope action handler for `/worker-swarm`.

    Matches only local native Antigravity Swarms so non-swarm workers stay
    completely noise-free (`{"available": false}`).
    """
    db_path = herd_db_path or default_herd_db_path()
    wname = (worker or "").strip()
    sess = (session or "").strip()
    if not sess and wname:
        sess = _resolve_worker_session_from_herd(db_path, wname)

    disc = discover_swarms(
        app_data_dirs=app_data_dirs,
        herd_db_path=db_path,
        enable_collie_projection=False,
    )
    native_swarms = [s for s in disc.get("swarms", []) if s.get("source_type") == "native"]

    matched: Optional[Dict[str, Any]] = None
    if sess:
        for s in native_swarms:
            if s.get("id") == sess:
                matched = s
                break
    if matched is None and wname:
        for s in native_swarms:
            c = s.get("collie")
            if isinstance(c, dict) and c.get("worker_name") == wname:
                matched = s
                break

    is_zh = str(lang or "zh").lower().startswith("zh")

    if view == "probe":
        if matched is None:
            return {"available": False}
        ac = int(matched.get("agent_count") or 0)
        la = int(matched.get("live_agents") or 0)
        seq = int(matched.get("head_seq") or 0)
        title = str(matched.get("title") or matched.get("short_id") or "")
        return {
            "available": True,
            "label": "蜂群UI" if is_zh else "Native Swarm",
            "summary": f"{ac} Agents",
            "exact": f"{title} ({la}/{ac} Agents · #{seq})",
            "swarm_id": matched["id"],
            "aux_query": {"source": "native"},
        }

    # view == "detail" (mobile / narrow viewport fallback)
    if matched is None:
        return {
            "title": "蜂群UI" if is_zh else "Native Swarm",
            "note": (
                "该 Agent 未关联本机 Antigravity 原生蜂群。"
                if is_zh
                else "No local native Antigravity swarm found for this agent."
            ),
        }

    status_zh = {"active": "执行中", "waiting": "等待唤醒", "stopped": "已停机", "done": "已结束", "remote": "远端蜂群"}
    st = str(matched.get("status") or "")
    st_label = status_zh.get(st, st) if is_zh else st
    return {
        "title": "蜂群UI" if is_zh else "Native Swarm",
        "metrics": [
            {"label": "Agent 数量" if is_zh else "Agents", "value": f"{matched['live_agents']}/{matched['agent_count']}"},
            {"label": "状态" if is_zh else "Status", "value": st_label},
            {"label": "消息进度" if is_zh else "Head Seq", "value": f"#{matched['head_seq']}"},
        ],
        "groups": [
            {
                "title": str(matched.get("title") or "")[:48],
                "subtitle": st_label,
                "rows": [
                    {"label": "Swarm ID", "value": matched["short_id"], "exact": matched["id"]},
                    {"label": "关联 Agent" if is_zh else "Worker", "value": wname or (matched.get("collie") or {}).get("worker_name") or "-"},
                    {"label": "活跃 / 总计" if is_zh else "Live / Total", "value": f"{matched['live_agents']} / {matched['agent_count']} Agents"},
                    {"label": "最新消息" if is_zh else "Latest Post", "value": f"#{matched['head_seq']}"},
                ],
            }
        ],
        "note": (
            "桌面宽屏下点击按钮可直接在右侧分栏打开原版 Swarm UI。"
            if is_zh
            else "Click on a wide desktop viewport to open the native Swarm UI directly in the right split pane."
        ),
    }

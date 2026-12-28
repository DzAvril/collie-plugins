#!/usr/bin/env python3
"""Read-only Member Detail inspection for native Agy Swarms and Collie Topic Projections.

Strict safety invariants:
- NEVER writes to ~/.gemini/* or ~/.collie/herd.db.
- Opens herd.db strictly via SQLite URI `mode=ro` + `PRAGMA query_only = ON`.
- Validates every conversation / swarm ID and enforces realpath containment
  within each brain/ directory.
- Redacts common credential/token patterns and bounds file reads and output sizes.
"""

from __future__ import annotations

import json
import os
import re
import sqlite3
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote

from discovery import (
    ID_RE,
    V1_ACTOR_RE,
    V1_LEAF_RE,
    V1_REALM_RE,
    V2_HINT_RE,
    _is_role_worker,
    _read_board_stats,
    _read_json_bounded,
    _safe_within,
    default_app_data_dirs,
    default_herd_db_path,
)
from projection import (
    _fmt_board_time,
    _format_engine_model,
    _map_worker_state,
    _parse_ts,
    default_projection_root,
    is_projection_id,
)
from swarm_store import default_managed_root, is_managed_id

MAX_BOARD_READ_BYTES = 512 * 1024
MAX_TRANSCRIPT_TAIL_BYTES = 128 * 1024
MAX_BRIEF_CHARS = 3000
MAX_REPORT_CHARS = 3000
MAX_POST_CHARS = 2400
MAX_POSTS_COUNT = 40
MAX_TRANSCRIPT_STEPS = 12

_HEADING_RE = re.compile(r"(?:^|\n)\s*\*\*([^*\n]{3,96})\*\*\s*(?=\n|$)")
_SECRET_PATTERNS = (
    re.compile(r"(?i)(\b(?:bearer|authorization)\s*[:=]\s*)(?:bearer\s+)?([A-Za-z0-9._~+/=-]{12,})"),
    re.compile(r"(?i)(\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret[_-]?key|password|passwd|private[_-]?key|cookie)\s*[:=]\s*['\"]?)([^\s'\",;]{8,})"),
    re.compile(r"\b(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|sw[mu]\.[A-Za-z0-9._-]{16,})\b"),
)

_BOARD_TOOLS = {
    "swarm_wait": "等待消息板唤醒",
    "read_board": "读取共享板",
    "post_message": "发送共享板消息",
}


def is_valid_conv_id(cid: str) -> bool:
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


def redact_and_bound(text: str, limit: int) -> str:
    s = str(text or "").strip()
    if not s:
        return ""
    for pat in _SECRET_PATTERNS:
        if pat.groups >= 2:
            s = pat.sub(r"\1[REDACTED]", s)
        else:
            s = pat.sub("[REDACTED]", s)
    if len(s) > limit:
        return s[: limit - 1].rstrip() + "…"
    return s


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


def _read_board_messages(board_path: Path) -> List[Dict[str, Any]]:
    """Read bounded tail of board.jsonl safely."""
    try:
        st = board_path.stat()
        if not board_path.is_file() or st.st_size <= 0:
            return []
        with board_path.open("rb") as fh:
            if st.st_size > MAX_BOARD_READ_BYTES:
                fh.seek(st.st_size - MAX_BOARD_READ_BYTES)
                raw = fh.read()
                lines = raw.splitlines()[1:]
            else:
                lines = fh.read().splitlines()
        out: List[Dict[str, Any]] = []
        for ln in lines:
            if not ln.strip():
                continue
            try:
                obj = json.loads(ln.decode("utf-8", errors="replace"))
            except ValueError:
                continue
            if isinstance(obj, dict) and not obj.get("control"):
                out.append(obj)
        return out
    except OSError:
        return []


def _unquote_arg(val: Any) -> str:
    if not isinstance(val, str):
        return "" if val is None else str(val)
    s = val.strip()
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        try:
            return str(json.loads(s))
        except ValueError:
            return s[1:-1]
    return s


def _describe_tool_call(tc: Dict[str, Any]) -> str:
    name = str(tc.get("name") or "").strip()
    if not name:
        return ""
    if name in _BOARD_TOOLS:
        return _BOARD_TOOLS[name]
    args = tc.get("args") if isinstance(tc.get("args"), dict) else {}
    summary = _unquote_arg(args.get("toolSummary")) or _unquote_arg(args.get("toolAction"))
    if summary:
        return redact_and_bound(" ".join(summary.split()), 96)
    fpath = _unquote_arg(args.get("Path") or args.get("AbsolutePath") or args.get("TargetFile"))
    if fpath:
        verb = {"read_file": "Read", "write_file": "Write", "edit_file": "Edit"}.get(name)
        if verb:
            return f"{verb} {os.path.basename(fpath)}"
    if name == "swarm" and args.get("action"):
        return redact_and_bound(f"swarm {_unquote_arg(args.get('action'))} {_unquote_arg(args.get('name'))}".strip(), 96)
    return name


def _read_transcript_summary(brain_dir: Path, member_conv_id: str) -> Dict[str, Any]:
    """Read-only tail inspection of a native Antigravity member's transcript.jsonl."""
    empty = {"available": False, "step_count": 0, "recent_steps": [], "final_reply": "", "last_error": ""}
    if not member_conv_id or not is_valid_conv_id(member_conv_id):
        return empty
    try:
        root_real = os.path.realpath(str(brain_dir))
    except OSError:
        return empty
    tpath = brain_dir.joinpath(*member_conv_id.split("/"), ".system_generated", "logs", "transcript.jsonl")
    if not tpath.is_file() or not _safe_within(root_real, tpath):
        return empty

    try:
        st = tpath.stat()
        if st.st_size <= 0:
            return empty
        with tpath.open("rb") as fh:
            if st.st_size > MAX_TRANSCRIPT_TAIL_BYTES:
                fh.seek(st.st_size - MAX_TRANSCRIPT_TAIL_BYTES)
                lines = fh.read().splitlines()[1:]
            else:
                lines = fh.read().splitlines()
    except OSError:
        return empty

    step_count = len(lines)
    recent: List[Dict[str, Any]] = []
    final_reply = ""
    last_error = ""

    for raw in lines:
        if not raw.strip():
            continue
        try:
            step = json.loads(raw.decode("utf-8", errors="replace"))
        except ValueError:
            continue
        if not isinstance(step, dict):
            continue
        sidx = step.get("step_index")
        if isinstance(sidx, int) and sidx >= 0:
            step_count = max(step_count, sidx + 1)

        stype = str(step.get("type") or "")
        sstatus = str(step.get("status") or "")
        serr = str(step.get("error") or "").strip()
        if stype == "ERROR_MESSAGE" or (sstatus == "ERROR" and serr):
            last_error = redact_and_bound(serr or "model/tool step error", 320)
            continue

        if stype != "PLANNER_RESPONSE":
            continue

        calls = step.get("tool_calls") if isinstance(step.get("tool_calls"), list) else []
        content = str(step.get("content") or "").strip()
        thinking = str(step.get("thinking") or "")

        if not calls and content:
            final_reply = redact_and_bound(content, MAX_REPORT_CHARS)
            recent.append({
                "step_index": sidx if isinstance(sidx, int) else 0,
                "kind": "reply",
                "label": redact_and_bound(" ".join(content.splitlines()[:2]), 110),
            })
            continue

        labels = [_describe_tool_call(tc) for tc in calls if isinstance(tc, dict)]
        labels = [lb for lb in labels if lb]
        if labels:
            recent.append({
                "step_index": sidx if isinstance(sidx, int) else 0,
                "kind": "tool",
                "label": " · ".join(labels[:3]),
            })
        else:
            headings = _HEADING_RE.findall(thinking)
            if headings:
                recent.append({
                    "step_index": sidx if isinstance(sidx, int) else 0,
                    "kind": "thinking",
                    "label": redact_and_bound(" ".join(headings[-1].split()), 100),
                })

    return {
        "available": True,
        "step_count": step_count,
        "recent_steps": recent[-MAX_TRANSCRIPT_STEPS:],
        "final_reply": final_reply,
        "last_error": last_error,
    }


def _load_worker_from_herd(db_path: Path, *, name: str = "", session: str = "") -> Optional[Dict[str, Any]]:
    conn = _open_herd_ro(db_path)
    if conn is None:
        return None
    try:
        row = None
        if name:
            row = conn.execute(
                "SELECT name, created_at, label, origin_entry, data FROM workers WHERE name = ?",
                (name,),
            ).fetchone()
        if row is None and session:
            for cand in conn.execute(
                "SELECT name, created_at, label, origin_entry, data FROM workers ORDER BY created_at DESC"
            ).fetchall():
                try:
                    d = json.loads(cand[4]) if cand[4] else {}
                except ValueError:
                    continue
                if isinstance(d, dict) and str(d.get("session") or "").strip() == session:
                    row = cand
                    break
        if row is None:
            return None
        wname, created_at, label, origin_entry, raw_data = row
        try:
            data = json.loads(raw_data) if raw_data else {}
        except ValueError:
            data = {}
        if not isinstance(data, dict):
            data = {}
        eng, model_display = _format_engine_model(
            str(data.get("kind") or ""),
            str(data.get("model") or ""),
            data.get("run"),
            str(data.get("machine") or ""),
        )
        state, killed, wake_mode, resumable = _map_worker_state(data)
        created_ts = _parse_ts(data.get("created_at"), fallback=float(created_at or 0))
        report_ts = _parse_ts(data.get("report_at"), fallback=0.0)
        ended_ts = _parse_ts(data.get("ended_at"), fallback=0.0)
        return {
            "name": str(wname or ""),
            "label": str(label or data.get("label") or "").strip(),
            "origin_entry": str(origin_entry or data.get("origin_entry") or "").strip(),
            "topic": str(data.get("topic") or "").strip(),
            "engine": eng,
            "model_display": model_display,
            "machine": str(data.get("machine") or "").strip(),
            "cwd": str(data.get("cwd") or "").strip(),
            "state": state,
            "killed": killed,
            "wake_mode": wake_mode,
            "resumable": resumable,
            "task": str(data.get("task") or "").strip(),
            "last_report": str(data.get("last_report") or "").strip(),
            "last_error": str(data.get("last_error") or "").strip(),
            "created_at": _fmt_board_time(created_ts) if created_ts > 0 else "",
            "report_at": _fmt_board_time(report_ts) if report_ts > 0 else "",
            "ended_at": _fmt_board_time(ended_ts) if ended_ts > 0 else "",
            "session": str(data.get("session") or "").strip(),
        }
    except sqlite3.Error:
        return None
    finally:
        try:
            conn.close()
        except sqlite3.Error:
            pass


def _locate_swarm_dir(
    swarm_id: str,
    *,
    app_data_dirs: List[Path],
    projection_root: Path,
    managed_root: Optional[Path] = None,
) -> Optional[Tuple[str, Path, Path]]:
    """Return (source_type, brain_dir, swarm_dir) if swarm_id exists safely."""
    if not is_valid_conv_id(swarm_id):
        return None
    parts = swarm_id.split("/")
    if is_managed_id(swarm_id):
        mroot = managed_root or default_managed_root()
        brain_dir = mroot / "brain"
        if not brain_dir.is_dir():
            return None
        root_real = os.path.realpath(str(brain_dir))
        sdir = brain_dir.joinpath(*parts, ".system_generated", "swarm")
        if sdir.is_dir() and _safe_within(root_real, sdir):
            return ("managed", brain_dir, sdir)
        return None
    if is_projection_id(swarm_id):
        brain_dir = projection_root / "brain"
        if not brain_dir.is_dir():
            return None
        root_real = os.path.realpath(str(brain_dir))
        sdir = brain_dir.joinpath(*parts, ".system_generated", "swarm")
        if sdir.is_dir() and _safe_within(root_real, sdir):
            return ("collie_projection", brain_dir, sdir)
        return None

    for app_data in app_data_dirs:
        brain_dir = app_data / "brain"
        if not brain_dir.is_dir():
            continue
        root_real = os.path.realpath(str(brain_dir))
        sdir = brain_dir.joinpath(*parts, ".system_generated", "swarm")
        if sdir.is_dir() and _safe_within(root_real, sdir):
            return ("native", brain_dir, sdir)
    return None


def _match_member(
    raw_members: Dict[str, Any],
    *,
    conv_id: str,
    member_name: str,
) -> Optional[Tuple[str, Dict[str, Any]]]:
    if conv_id:
        for name, obj in raw_members.items():
            if isinstance(obj, dict) and str(obj.get("conversation_id") or "").strip() == conv_id:
                return (str(name), obj)
    if member_name and member_name in raw_members and isinstance(raw_members[member_name], dict):
        return (member_name, raw_members[member_name])
    return None


def _mention_matches(text: str, name: str) -> bool:
    if not text or not name:
        return False
    low = text.lower()
    target = "@" + name.lower()
    idx = low.find(target)
    while idx >= 0:
        end = idx + len(target)
        before_ok = idx == 0 or not (low[idx - 1].isalnum() or low[idx - 1] in "_-")
        after_ok = end >= len(low) or not (low[end].isalnum() or low[end] in "_-")
        if before_ok and after_ok:
            return True
        idx = low.find(target, idx + 1)
    return False


def _lookup_native_swarm_for_session(
    session_id: str,
    *,
    app_data_dirs: List[Path],
) -> Optional[Dict[str, Any]]:
    """Fast O(1) read-only check whether a Collie worker session owns a local native Agy Swarm."""
    sess = (session_id or "").strip()
    if not sess or not is_valid_conv_id(sess):
        return None
    parts = sess.split("/")
    for app_data in app_data_dirs:
        brain_dir = app_data / "brain"
        if not brain_dir.is_dir():
            continue
        try:
            root_real = os.path.realpath(str(brain_dir))
        except OSError:
            continue
        sdir = brain_dir.joinpath(*parts, ".system_generated", "swarm")
        members_path = sdir / "members.json"
        if not members_path.is_file() or not _safe_within(root_real, members_path):
            continue
        roster = _read_json_bounded(members_path)
        if not isinstance(roster, dict):
            continue
        raw_members = roster.get("members") if isinstance(roster.get("members"), dict) else {}
        member_count = sum(
            1
            for k, v in raw_members.items()
            if isinstance(v, dict) and not _is_role_worker(str(k), v)
        )
        head_seq, msg_count, _ = _read_board_stats(sdir / "board.jsonl")
        title = str(roster.get("title") or "").strip()
        if not title:
            plan_doc = _read_json_bounded(sdir / "plan.json")
            if isinstance(plan_doc, dict) and isinstance(plan_doc.get("goal"), dict):
                title = str(plan_doc["goal"].get("title") or "").strip()
        if not title:
            view_doc = _read_json_bounded(sdir / "view.json")
            if isinstance(view_doc, dict):
                goal = view_doc.get("goal")
                if isinstance(goal, dict) and goal.get("title"):
                    title = str(goal.get("title")).strip()
                elif view_doc.get("headline"):
                    title = str(view_doc.get("headline")).strip()[:64]
        if not title:
            title = f"Swarm {sess.split('/')[-1][:8]}"
        return {
            "swarm_id": sess,
            "title": redact_and_bound(title, 120),
            "member_count": member_count,
            "post_count": head_seq or msg_count,
        }
    return None


def build_member_detail(
    *,
    swarm_id: str,
    conv_id: str = "",
    member_name: str = "",
    app_data_dirs: Optional[List[Path]] = None,
    herd_db_path: Optional[Path] = None,
    projection_root: Optional[Path] = None,
    managed_root: Optional[Path] = None,
) -> Tuple[int, Dict[str, Any]]:
    """Build read-only Member detail payload. Returns (http_status, payload)."""
    sid = (swarm_id or "").strip()
    cid = (conv_id or "").strip()
    mname_req = (member_name or "").strip()

    if not sid:
        return (400, {"ok": False, "error": "missing swarm parameter"})
    if not is_valid_conv_id(sid):
        return (400, {"ok": False, "error": "invalid swarm id"})
    if cid and not is_valid_conv_id(cid):
        return (400, {"ok": False, "error": "invalid conversation id"})
    if not cid and not mname_req:
        return (400, {"ok": False, "error": "missing conv or member parameter"})

    dirs = app_data_dirs if app_data_dirs is not None else default_app_data_dirs()
    db_path = herd_db_path or default_herd_db_path()
    proj_root = projection_root or default_projection_root()
    m_root = managed_root or default_managed_root()

    located = _locate_swarm_dir(sid, app_data_dirs=dirs, projection_root=proj_root, managed_root=m_root)
    if located is None:
        return (404, {"ok": False, "error": "swarm not found"})

    source_type, brain_dir, swarm_dir = located
    brain_real = os.path.realpath(str(brain_dir))

    def _safe_file(fname: str) -> Optional[Path]:
        fp = swarm_dir / fname
        if not fp.is_file() or not _safe_within(brain_real, fp):
            return None
        return fp

    members_file = _safe_file("members.json")
    roster = _read_json_bounded(members_file) if members_file is not None else None
    if not isinstance(roster, dict) or not isinstance(roster.get("members"), dict):
        return (404, {"ok": False, "error": "swarm roster unavailable"})

    matched = _match_member(roster["members"], conv_id=cid, member_name=mname_req)
    if matched is None:
        return (404, {"ok": False, "error": "member not found"})

    mname, mobj = matched
    member_conv = str(mobj.get("conversation_id") or "").strip()
    role = str(mobj.get("swarm_role") or mobj.get("role") or ("coordinator" if mname == "coordinator" else "worker"))
    killed = bool(mobj.get("killed"))
    wake_mode = str(mobj.get("wake_mode") or "")
    model = str(mobj.get("model") or "")
    workspace_mode = str(mobj.get("workspace_mode") or "")

    plan_file = _safe_file("plan.json")
    plan_doc = (_read_json_bounded(plan_file) if plan_file is not None else None) or {}
    plan_tasks = plan_doc.get("tasks") if isinstance(plan_doc.get("tasks"), dict) else {}
    plan_goal = plan_doc.get("goal") if isinstance(plan_doc.get("goal"), dict) else {}

    board_file = _safe_file("board.jsonl")
    board_msgs = _read_board_messages(board_file) if board_file is not None else []
    head_seq = int(board_msgs[-1].get("seq") or len(board_msgs)) if board_msgs else 0
    last_read = int(mobj.get("last_read_seq") or 0)
    unread = max(0, head_seq - last_read) if not killed else 0

    member_posts: List[Dict[str, Any]] = []
    first_brief_post = ""
    for msg in board_msgs:
        ag = str(msg.get("agent") or "")
        txt = str(msg.get("text") or "")
        if ag == mname:
            member_posts.append({
                "seq": int(msg.get("seq") or 0),
                "time": str(msg.get("time") or ""),
                "agent": ag,
                "text": redact_and_bound(txt, MAX_POST_CHARS),
            })
        elif not first_brief_post and ag == "coordinator" and mname != "coordinator" and _mention_matches(txt, mname):
            first_brief_post = redact_and_bound(txt, MAX_BRIEF_CHARS)

    if len(member_posts) > MAX_POSTS_COUNT:
        member_posts = member_posts[-MAX_POSTS_COUNT:]

    # Status calculation
    if killed:
        status = "killed"
    elif wake_mode in ("mentions", "anything"):
        status = "waiting"
    else:
        status = "working"

    swarm_title = str(roster.get("title") or plan_goal.get("title") or sid.split("/")[-1][:8]).strip()
    label = str(plan_tasks.get(mname) or "").strip()
    brief = ""
    final_report = ""
    last_error = ""
    engine = ""
    machine = ""
    cwd = ""
    created_at = ""
    report_at = ""
    ended_at = ""
    resumable = not killed
    collie_info: Optional[Dict[str, Any]] = None
    native_swarm: Optional[Dict[str, Any]] = None
    transcript: Dict[str, Any] = {
        "available": False,
        "step_count": 0,
        "recent_steps": [],
        "final_reply": "",
        "last_error": "",
    }

    if source_type == "managed":
        meta_file = _safe_file("meta.json")
        meta_doc = (_read_json_bounded(meta_file) if meta_file is not None else None) or {}
        engine = str(mobj.get("kind") or meta_doc.get("default_kind") or "claude")
        machine = str(mobj.get("machine") or "").strip()
        if machine and machine.lower() not in ("hub", "local"):
            cwd = str(mobj.get("cwd") or "").strip()
        else:
            cwd = str(mobj.get("cwd") or meta_doc.get("cwd") or "").strip()
        created_at = str(mobj.get("created_at") or "")
        raw_st = str(mobj.get("state") or "")
        if killed:
            status = "killed"
        elif raw_st in ("working", "waiting", "hibernated", "failed", "stopped"):
            status = raw_st
        else:
            status = "waiting"
        resumable = not killed
        brief = redact_and_bound(str(mobj.get("brief") or first_brief_post or label), MAX_BRIEF_CHARS)
        last_error = redact_and_bound(str(mobj.get("last_error") or ""), 400)
        if member_posts:
            final_report = member_posts[-1]["text"]
        cw = str(mobj.get("collie_worker") or "").strip()
        if cw:
            collie_info = {
                "worker_name": cw,
                "topic": str(meta_doc.get("topic") or swarm_title),
                "origin_entry": "",
                "machine": machine,
                "resumable": resumable,
            }
    elif source_type == "collie_projection":
        if role == "coordinator":
            engine = "collie-router"
            model = model or "Collie Router"
            resumable = True
            label = label or f"话题总控 · {swarm_title}"
            goal_line = str(plan_goal.get("line") or "").strip()
            brief = redact_and_bound(goal_line or f"Collie Router 协调话题「{swarm_title}」下的全部 Worker 派单与汇报。", MAX_BRIEF_CHARS)
        else:
            w = _load_worker_from_herd(db_path, name=mname)
            if w:
                engine = w["engine"]
                model = w["model_display"] or model
                machine = w["machine"]
                cwd = w["cwd"]
                label = w["label"] or label
                status = w["state"]
                killed = w["killed"]
                resumable = bool(w["resumable"])
                created_at = w["created_at"]
                report_at = w["report_at"]
                ended_at = w["ended_at"]
                brief = redact_and_bound(w["task"], MAX_BRIEF_CHARS)
                final_report = redact_and_bound(w["last_report"], MAX_REPORT_CHARS)
                last_error = redact_and_bound(w["last_error"], 400)
                collie_info = {
                    "worker_name": w["name"],
                    "topic": w["topic"] or swarm_title,
                    "origin_entry": w["origin_entry"],
                    "machine": w["machine"],
                    "resumable": resumable,
                }
                if w.get("session"):
                    native_swarm = _lookup_native_swarm_for_session(w["session"], app_data_dirs=dirs)
            if not brief and first_brief_post:
                brief = first_brief_post
            if not final_report and member_posts:
                final_report = member_posts[-1]["text"]
    else:
        # Native Agy Swarm
        engine = "antigravity"
        transcript = _read_transcript_summary(brain_dir, member_conv)
        if transcript["last_error"]:
            last_error = transcript["last_error"]
        if role == "coordinator":
            goal_title = str(plan_goal.get("title") or swarm_title).strip()
            goal_line = str(plan_goal.get("line") or "").strip()
            label = label or goal_title
            brief = redact_and_bound(goal_line or (member_posts[0]["text"] if member_posts else ""), MAX_BRIEF_CHARS)
        else:
            brief = first_brief_post or redact_and_bound(label, MAX_BRIEF_CHARS)
        if member_posts:
            final_report = member_posts[-1]["text"]
        elif transcript["final_reply"]:
            final_report = transcript["final_reply"]

        # Optional Collie worker correlation for native swarm member/coordinator
        if member_conv:
            w = _load_worker_from_herd(db_path, session=member_conv)
            if w:
                collie_info = {
                    "worker_name": w["name"],
                    "label": w["label"],
                    "topic": w["topic"],
                    "origin_entry": w["origin_entry"],
                    "machine": w["machine"],
                }
                if not label and w["label"]:
                    label = w["label"]
                if not brief and w["task"]:
                    brief = redact_and_bound(w["task"], MAX_BRIEF_CHARS)
                if not cwd and w["cwd"]:
                    cwd = w["cwd"]

    return (
        200,
        {
            "ok": True,
            "source_type": source_type,
            "swarm_id": sid,
            "swarm_title": swarm_title,
            "member": {
                "name": mname,
                "role": role,
                "model": model,
                "engine": engine,
                "machine": machine,
                "status": status,
                "killed": killed,
                "resumable": resumable,
                "wake_mode": wake_mode,
                "conversation_id": member_conv,
                "label": redact_and_bound(label, 200),
                "cwd": cwd,
                "workspace_mode": workspace_mode,
                "created_at": created_at,
                "report_at": report_at,
                "ended_at": ended_at,
                "post_count": len(member_posts),
                "step_count": int(transcript.get("step_count") or 0),
                "unread": unread,
            },
            "collie": collie_info,
            "native_swarm": native_swarm,
            "brief": brief,
            "final_report": final_report,
            "last_error": last_error,
            "posts": member_posts,
            "transcript": transcript,
        },
    )

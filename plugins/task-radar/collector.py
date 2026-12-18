#!/usr/bin/env python3
"""Strictly read-only telemetry collector for Collie `task-radar` plugin (v0.9.6).

Data sources (100% read-only, Python standard library only):
1. `~/.collie/herd.db` opened exclusively with SQLite URI `mode=ro` + `PRAGMA query_only=ON`.
2. `~/.collie/router/memory/tasks/*.md` (and `done/*.md` slugs) scanned read-only.

Key v0.9.6 semantics:
- Single authoritative source of truth for 3-rule anti-miss bucket retention
  (Rule 1 Active Dependency Pin, Rule 2 12h Cooldown + Unread Highlight, Rule 3 Explicit Closure).
- Strict per-trigger `router_active_turn` topic attribution (never hijacking unrelated `chat:main` topics).
- Per-topic unstarved `latest_entry_id` / `recent_events` lookup across active, unread, pinned,
  pending-card, open-task, and dependency-linked topics regardless of 24h cutoff.
- Subagent/Swarm live worker metadata + remote machine aliases + `pulse.running_tasks_count`.

Security & privacy invariants:
- NEVER writes to `herd.db`, `tasks/*.md`, or any file in `~/.collie/`.
- NEVER reads `secrets.json`, `token`, `peer_card_secret`, or raw `approval_tokens.token`.
- Sanitizes and truncates all text snippets to prevent secret/token/private-body leakage.
"""

from __future__ import annotations

import datetime as _dt
import json
import os
import re
import sqlite3
import time
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple
from urllib.parse import quote

__version__ = "0.9.6"

DEFAULT_LOOKBACK_DAYS = 7
DEFAULT_UNARCHIVED_WINDOW_SEC = 24 * 3600
DONE_COOLDOWN_WINDOW_SEC = 12 * 3600
MAX_TRACES = 30
MAX_RECENT_WORKERS = 32
DEFAULT_STALL_SEC = 1800

LIVE_WORKER_STATUSES = {"working", "starting", "running", "queued"}
LOST_WORKER_STATUSES = {"failed", "error", "stalled", "lost", "crashed", "timeout"}
HOME_WORKER_STATUSES = {"done", "gone", "completed", "retired", "stopped", "exited", "ended", "idle", "closed"}
CLOSED_PICK_STATES = {"picked", "custom", "superseded", "receded", "resolved", "dismissed", "cancelled"}
CLOSED_TOKEN_STATUSES = {"revoked", "used", "expired"}
ACTIVE_TRIGGER_STATUSES = {"queued", "pending", "in_flight", "running", "delivering"}
ACTIVE_TRIGGER_STATUS_SQL_VALUES = tuple(
    sorted({v for st in ACTIVE_TRIGGER_STATUSES for v in (st.lower(), st.upper())})
)
CLOSED_ACTIVE_TURN_TRIGGER_STATUSES = {"ignored", "cancelled", "canceled", "answered", "done", "completed"}
ROUTER_BUSY_MAX_AGE_SEC = DEFAULT_STALL_SEC
ROUTER_BUSY_CUE = "Collie 处理中"

# Redaction patterns for secrets, credentials, and tokens
_SECRET_PATTERNS: List[Tuple[re.Pattern[str], str]] = [
    # URL embedded credentials: scheme://user:pass@host
    (re.compile(r"(https?://)([^/\s:@]+):([^/\s@]+)@"), r"\1[REDACTED]@"),
    # Query string sensitive params
    (re.compile(r"([?&](?:token|key|api_key|apikey|secret|password|passwd|auth|jwt|sk|ak)=)[^&\s]+", re.I), r"\1[REDACTED]"),
    # Authorization / Bearer headers
    (re.compile(r"\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}\b", re.I), r"\1 [REDACTED]"),
    # Well-known public token prefixes (OpenAI/Anthropic/GitHub/Slack/Collie approval)
    (re.compile(r"\b(?:sk-[A-Za-z0-9_-]{12,}|apv_[A-Za-z0-9]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})\b"), "[REDACTED]"),
    # JWT three-segment strings
    (re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\b"), "[REDACTED_JWT]"),
    # Generic key=value secret assignments
    (re.compile(r"\b((?:api[_-]?key|secret|password|passwd|token|access_token|refresh_token|private_key|authorization|cookie|bearer|peer_card_secret)\s*[:=]\s*[\"']?)[^\s\"',;}{]{6,}", re.I), r"\1[REDACTED]"),
]

_NORM_RE = re.compile(r"[\s\[\]【】()（）「」『』:：\-_·—/|.,，。!！?？]+")
_TOPIC_TAG_RE = re.compile(r"\[topic\s*:\s*([^\]]+)\]", re.I)
_WORKER_REF_RE = re.compile(r"\b((?:hub|mac|worker|dev)-[a-z0-9][a-z0-9_-]{2,})\b", re.I)
_TIMER_REF_RE = re.compile(r"\b(m\d{3,6})\b")
_ENTRY_REF_RE = re.compile(r"\b(e\d{3,6})\b")
_DEP_LINE_RE = re.compile(r"^\s*-\s*(?:Depends[-_ ]?On|前置依赖|前置|依赖)\s*[:：]\s*(.+)$", re.I)
_BLOCKS_LINE_RE = re.compile(r"^\s*-\s*(?:Blocks|阻塞|下游)\s*[:：]\s*(.+)$", re.I)
_NEXT_LINE_RE = re.compile(r"^\s*-\s*Next\s*[:：]\s*(.+)$", re.I)
_GOAL_LINE_RE = re.compile(r"^\s*-\s*Goal\s*[:：]\s*(.+)$", re.I)
_POINTERS_LINE_RE = re.compile(r"^\s*-\s*Pointers\s*[:：]\s*(.+)$", re.I)
_CHECKBOX_RE = re.compile(r"^\s*-\s*`?\[([ xX~-])\]`?\s*(.+)$")
_WAIT_HINT_RE = re.compile(
    r"(?:等待|待人类|暂缓|留档观察|拍板|前置|阻塞|按需|配合|待加|待.*确认|串行交棒|巡检|随\s*`|waiting|pending|blocked|defer|hold)",
    re.I,
)
_PARKED_TASK_HINT_RE = re.compile(
    r"(?:暂缓|留档观察|挂起观察|defer|on\s+hold|parked)",
    re.I,
)
_ENTRY_ID_NUM_RE = re.compile(r"^[A-Za-z]+(\d+)$")
_DONE_NEXT_RE = re.compile(r"^(?:无|none|done|completed|已归档|已完成|已收官|可归档|-|—)$", re.I)
_DEP_CUE_RE = re.compile(r"(?:依赖|前置|等待|随|合研|强耦合|按需修|阻塞|交棒|基于|承接|沿用|复用|待.*完成|depends\s+on|waiting\s+on|blocked\s+by|blocks\b)", re.I)
_ENTRY_DEP_CUE_RE = re.compile(
    r"(?:依赖|前置|等待|阻塞|下游|交棒|待.*完成|depends[-_\s]+on|waiting\s+on|blocked\s+by|blocks\b)",
    re.I,
)
_ENTRY_DEP_LINE_RE = re.compile(r"^\s*(?:-\s*)?(?:Depends[-_ ]?On|前置依赖)\s*[:：]\s*(.+)$", re.I)
_ENTRY_BLOCKS_LINE_RE = re.compile(r"^\s*(?:-\s*)?(?:Blocks|下游依赖|阻塞)\s*[:：]\s*(.+)$", re.I)
_DEP_NEGATION_RE = re.compile(
    r"(?:不依赖|无依赖|非依赖|假依赖|误报|误连|解除依赖|消除.{0,8}依赖|去掉.{0,8}依赖|blocks\s*:\s*\[|的前置依赖)",
    re.I,
)
_BRACKET_PREFIX_RE = re.compile(r"^(?:【[^】]+】|\[[^\]]+\])\s*")
_STOP_ALIAS_TOKENS = frozenset(
    {
        "req", "goal", "the", "and", "for", "with", "from", "v1", "v2", "v3",
        "agent", "avatar", "live", "stream", "streaming", "collie",
        "task", "radar", "doc", "docs", "wiki", "okr", "next", "step", "plan",
        "test", "fix", "opt", "api", "sdk", "cli", "web", "hub", "mac", "notes",
        "system", "runtime", "engine", "arch", "architecture", "service",
        "model", "render", "plugin", "tool", "tools", "project", "feature",
        "update", "review", "design", "spec", "report", "guide", "data",
        "code", "dev", "prod", "status", "detail",
    }
)
_GENERIC_CJK_STOPWORDS: Tuple[str, ...] = (
    "数字人", "架构", "系统", "任务", "方案", "改造", "需求", "优化",
    "文档", "插件", "引擎", "服务", "模型", "渲染", "直播", "推理",
    "在线", "长期", "目标", "驱动", "评审", "集成", "接入", "工具",
    "协作", "方式", "演进", "态势", "交互", "信息", "提取", "统一",
    "融合", "混合", "项目", "粒度", "改写", "工作", "流程", "接口",
    "网关", "平台", "模块", "框架", "设计", "开发", "测试", "验证",
    "发布", "部署", "调研", "分析", "总结", "计划", "进度", "状态",
    "下一代", "轻抽象",
)
_GENERIC_CJK_STOPWORD_SET = frozenset(_GENERIC_CJK_STOPWORDS)
_GENERIC_CJK_STRIP_RE = re.compile(
    "|".join(re.escape(w) for w in sorted(_GENERIC_CJK_STOPWORDS, key=len, reverse=True))
)


def get_collie_dir(collie_dir: Optional[Path] = None) -> Path:
    """Resolve Collie home directory without touching or creating anything."""
    if collie_dir is not None:
        return Path(collie_dir).expanduser()
    raw = os.environ.get("COLLIE_HOME") or os.environ.get("COLLIE_DIR")
    if raw:
        return Path(raw).expanduser()
    home = Path(os.environ.get("HOME") or str(Path.home())).expanduser()
    return home / ".collie"


def redact_text(raw: Any, max_len: int = 160) -> str:
    """Sanitize and single-line truncate text, stripping tokens/secrets/control chars."""
    if raw is None:
        return ""
    text = str(raw)
    # Strip markdown code fence noise & collapse whitespace
    text = text.replace("\x00", "")
    text = re.sub(r"[\r\n\t]+", " ", text)
    text = re.sub(r"\s{2,}", " ", text).strip()
    if not text:
        return ""
    for pat, repl in _SECRET_PATTERNS:
        text = pat.sub(repl, text)
    # Strip leading markdown decorators for cleaner badges
    text = re.sub(r"^[*#>\-` ]+", "", text).strip()
    if max_len > 0 and len(text) > max_len:
        return text[: max_len - 1].rstrip() + "…"
    return text


def _first_meaningful_line(raw: Any, max_len: int = 120) -> str:
    if not raw:
        return ""
    for line in str(raw).splitlines():
        cleaned = redact_text(line, max_len=max_len)
        if cleaned:
            return cleaned
    return ""


def _norm_topic(name: str) -> str:
    return _NORM_RE.sub("", (name or "").strip().lower())


def _entry_id_num(raw: Any) -> int:
    """Parse Collie monotonic entry id (e.g. `e11987`) to its integer sequence number."""
    s = str(raw or "").strip()
    if not s:
        return 0
    m = _ENTRY_ID_NUM_RE.match(s)
    if m:
        try:
            return int(m.group(1))
        except ValueError:
            return 0
    if s.isdigit():
        try:
            return int(s)
        except ValueError:
            return 0
    return 0


def _is_one_shot_timer_spec(spec: str) -> bool:
    """Mirror Collie native `isOneShotSpec`: true for `in <dur>` / `at <time>` timers."""
    fields = (spec or "").strip().split()
    return len(fields) >= 2 and fields[0].lower() in ("in", "at")


def _extract_pinned_topic_keys(raw_pins: Any) -> Set[str]:
    """Normalize `kv['pinned_topics']` entries into lowercased & normalized lookup keys."""
    keys: Set[str] = set()
    if not isinstance(raw_pins, list):
        return keys
    for item in raw_pins[:128]:
        if isinstance(item, str):
            raw_val = item
        elif isinstance(item, dict):
            raw_val = str(
                item.get("topic")
                or item.get("title")
                or item.get("key")
                or item.get("id")
                or ""
            )
        else:
            continue
        cleaned = raw_val.strip()
        while cleaned:
            low = cleaned.lower()
            if low.startswith("topic:"):
                cleaned = cleaned[6:].strip()
                continue
            if low.startswith("t:"):
                cleaned = cleaned[2:].strip()
                continue
            break
        if not cleaned:
            continue
        keys.add(cleaned.lower())
        nk = _norm_topic(cleaned)
        if nk:
            keys.add(nk)
    return keys


def _is_topic_pinned(topic_name: str, pinned_keys: Set[str]) -> bool:
    if not topic_name or not pinned_keys:
        return False
    low = topic_name.strip().lower()
    if low in pinned_keys:
        return True
    nk = _norm_topic(topic_name)
    return bool(nk and nk in pinned_keys)


def _parse_iso_ts(raw: Any) -> Optional[float]:
    """Parse RFC3339 / ISO8601 timestamp (including Go nanosecond timestamps) to epoch seconds."""
    if raw is None:
        return None
    if isinstance(raw, (int, float)):
        val = float(raw)
        return val if val > 100_000_000 else None
    s = str(raw).strip()
    if not s or s.startswith("0001-01-01"):
        return None
    try:
        # Handle trailing Z
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        # Trim sub-microsecond nanoseconds (Python <3.11 fromisoformat accepts max 6 fractional digits)
        m = re.match(r"^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2})(?:\.(\d+))?(.*)$", s)
        if m:
            base, frac, tz = m.groups()
            if frac:
                frac = (frac + "000000")[:6]
                s = f"{base}.{frac}{tz}"
            else:
                s = f"{base}{tz}"
        dt = _dt.datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=_dt.timezone.utc)
        ts = dt.timestamp()
        return ts if ts > 100_000_000 else None
    except Exception:
        return None


def _format_iso_local(ts: float) -> str:
    local_tz = _dt.datetime.now().astimezone().tzinfo or _dt.timezone.utc
    return _dt.datetime.fromtimestamp(ts, tz=local_tz).isoformat(timespec="seconds")


_SAFE_TOKEN_RE = re.compile(r"^[A-Za-z0-9_.-]{2,128}$")
_SAFE_PANE_RE = re.compile(r"^[A-Za-z0-9_.:-]{2,64}$")


def _safe_stat_mtime(path: Path) -> Optional[float]:
    try:
        st = os.stat(path)
        return float(st.st_mtime) if st.st_mtime > 100_000_000 else None
    except OSError:
        return None


def _parse_expiry_ts(raw: Any) -> int:
    """Safely parse `approval_tokens.expires_at` from epoch int/float/string or ISO-8601 string."""
    if raw is None:
        return 0
    if isinstance(raw, bool):
        return 0
    if isinstance(raw, (int, float)):
        val = int(raw)
        return val if val > 0 else 0
    s = str(raw).strip()
    if not s:
        return 0
    try:
        val = int(float(s))
        return val if val > 0 else 0
    except (ValueError, TypeError, OverflowError):
        pass
    parsed = _parse_iso_ts(s)
    return int(parsed) if parsed is not None and parsed > 0 else 0


def _probe_worker_activity_mtime(collie_dir: Path, worker_data: Dict[str, Any]) -> Optional[float]:
    """Read-only `os.stat` probe of worker transcript/pane files strictly inside `${COLLIE_DIR}`.

    Only checks paths under `collie_dir / "transcripts"` and `collie_dir / "panes"`,
    never scanning outside `${COLLIE_DIR}` and never reading file contents.
    """
    session = str(worker_data.get("session") or worker_data.get("session_id") or "").strip()
    pane_id = str(worker_data.get("pane_id") or "").strip()
    kind = str(worker_data.get("kind") or "").strip()

    valid_session = session if _SAFE_TOKEN_RE.match(session) and ".." not in session else ""
    valid_pane = pane_id if _SAFE_PANE_RE.match(pane_id) and ".." not in pane_id else ""
    valid_kind = kind if _SAFE_TOKEN_RE.match(kind) and ".." not in kind else ""

    if not valid_session and not valid_pane:
        return None

    try:
        cdir_root = collie_dir.resolve()
    except OSError:
        return None

    candidates: List[Path] = []
    tr_root = cdir_root / "transcripts"
    panes_root = cdir_root / "panes"

    if valid_session:
        if valid_kind:
            candidates.append(tr_root / valid_kind / f"{valid_session}.jsonl")
        candidates.append(tr_root / f"{valid_session}.jsonl")

    if valid_pane:
        pane_slug = valid_pane.replace(":", "_")
        candidates.append(panes_root / valid_pane)
        candidates.append(panes_root / f"{valid_pane}.json")
        candidates.append(panes_root / f"{valid_pane}.log")
        if pane_slug != valid_pane:
            candidates.append(panes_root / pane_slug)
            candidates.append(panes_root / f"{pane_slug}.json")
            candidates.append(panes_root / f"{pane_slug}.log")
        if valid_kind:
            candidates.append(tr_root / valid_kind / ".panes" / f"{pane_slug}.json")

    best_mtime: Optional[float] = None
    seen: Set[str] = set()
    for p in candidates:
        key = str(p)
        if key in seen:
            continue
        seen.add(key)
        try:
            resolved_p = p.resolve()
            resolved_p.relative_to(cdir_root)
        except (OSError, ValueError):
            continue
        mt = _safe_stat_mtime(resolved_p)
        if mt is not None and (best_mtime is None or mt > best_mtime):
            best_mtime = mt
    return best_mtime


def open_herd_db_readonly(db_path: Path) -> Optional[sqlite3.Connection]:
    """Open herd.db strictly read-only (`mode=ro` + `PRAGMA query_only=ON`)."""
    if not db_path.is_file():
        return None
    resolved = db_path.resolve()
    uri = f"file:{quote(str(resolved), safe='/')}?mode=ro"
    conn = sqlite3.connect(uri, uri=True, timeout=1.5, check_same_thread=False)
    conn.execute("PRAGMA query_only = ON")
    conn.execute("PRAGMA busy_timeout = 1500")
    return conn


def _safe_json_loads(raw: Any, default: Any) -> Any:
    if not isinstance(raw, str) or not raw:
        return default
    try:
        return json.loads(raw)
    except Exception:
        return default


def _scan_task_markdown_files(
    tasks_dir: Path,
) -> Tuple[List[Dict[str, Any]], Dict[str, float], Dict[str, Dict[str, Any]]]:
    """Read-only scan of `tasks/*.md` (open) and `tasks/done/*.md` (archived slug -> mtime & brief)."""
    open_tasks: List[Dict[str, Any]] = []
    done_topics_mtime: Dict[str, float] = {}
    done_tasks_brief: Dict[str, Dict[str, Any]] = {}

    if not tasks_dir.is_dir():
        return open_tasks, done_topics_mtime, done_tasks_brief

    # Scan done/ titles, slugs, mtimes & brief notebook metadata so archived topics also open rich notebooks
    done_dir = tasks_dir / "done"
    if done_dir.is_dir():
        for md in sorted(done_dir.glob("*.md")):
            try:
                head = md.read_text(encoding="utf-8", errors="ignore")[:4096]
                mt = float(md.stat().st_mtime)
                keys = [_norm_topic(md.stem)]
                d_title = md.stem
                d_goal = ""
                d_next = ""
                d_checklist: List[Dict[str, str]] = []
                for line in head.splitlines():
                    s = line.strip()
                    if s.startswith("# ") and d_title == md.stem:
                        d_title = s[2:].strip()
                        keys.append(_norm_topic(d_title))
                        continue
                    m = _TOPIC_TAG_RE.search(line)
                    if m:
                        keys.append(_norm_topic(m.group(1)))
                    m_goal = _GOAL_LINE_RE.match(line)
                    if m_goal and not d_goal:
                        d_goal = m_goal.group(1).strip()
                    m_next = _NEXT_LINE_RE.match(line)
                    if m_next:
                        d_next = m_next.group(1).strip()
                    m_cb = _CHECKBOX_RE.match(line)
                    if m_cb and len(d_checklist) < 8:
                        mark, body = m_cb.group(1), m_cb.group(2).strip()
                        st = "done" if mark in ("x", "X") else ("in_progress" if mark in ("~", "-") else "todo")
                        cleaned_cb = redact_text(body, max_len=120)
                        if cleaned_cb:
                            d_checklist.append({"status": st, "text": cleaned_cb})
                brief = {
                    "slug": md.stem,
                    "title": d_title,
                    "goal": redact_text(d_goal, max_len=180),
                    "next": redact_text(d_next, max_len=180),
                    "checklist": d_checklist,
                    "mtime": mt,
                }
                for k in keys:
                    if k and mt > done_topics_mtime.get(k, 0.0):
                        done_topics_mtime[k] = mt
                        done_tasks_brief[k] = brief
            except OSError:
                continue

    for md in sorted(tasks_dir.glob("*.md")):
        if md.name in ("index.md", "README.md"):
            continue
        try:
            text = md.read_text(encoding="utf-8", errors="ignore")
            mtime = md.stat().st_mtime
        except OSError:
            continue

        slug = md.stem
        title = slug
        explicit_topic = ""
        goal = ""
        pointers_text = ""
        next_text = ""
        done_cnt = 0
        in_prog_cnt = 0
        todo_cnt = 0
        todo_items: List[str] = []
        in_prog_items: List[str] = []
        checklist_items: List[Dict[str, str]] = []
        explicit_deps: List[str] = []
        explicit_blocks: List[str] = []

        for line in text.splitlines():
            s = line.strip()
            if s.startswith("# ") and title == slug:
                title = s[2:].strip()
                continue
            m_tag = _TOPIC_TAG_RE.search(s)
            if m_tag and not explicit_topic:
                explicit_topic = m_tag.group(1).strip()
            m_goal = _GOAL_LINE_RE.match(line)
            if m_goal and not goal:
                goal = m_goal.group(1).strip()
            m_ptr = _POINTERS_LINE_RE.match(line)
            if m_ptr:
                pt_val = m_ptr.group(1).strip()
                if pt_val:
                    pointers_text = f"{pointers_text} | {pt_val}".strip(" |") if pointers_text else pt_val
            m_next = _NEXT_LINE_RE.match(line)
            if m_next:
                next_text = m_next.group(1).strip()
            m_dep = _DEP_LINE_RE.match(line)
            if m_dep:
                parts = [p.strip(" `[]") for p in re.split(r"[,，、;；]+", m_dep.group(1)) if p.strip()]
                explicit_deps.extend(parts)
            m_blk = _BLOCKS_LINE_RE.match(line)
            if m_blk:
                parts = [p.strip(" `[]") for p in re.split(r"[,，、;；]+", m_blk.group(1)) if p.strip()]
                explicit_blocks.extend(parts)
            m_cb = _CHECKBOX_RE.match(line)
            if m_cb:
                mark, body = m_cb.group(1), m_cb.group(2).strip()
                cleaned_body = redact_text(body, max_len=120)
                if mark in ("x", "X"):
                    done_cnt += 1
                    if cleaned_body:
                        checklist_items.append({"status": "done", "text": cleaned_body})
                elif mark in ("~", "-"):
                    in_prog_cnt += 1
                    in_prog_items.append(body)
                    if cleaned_body:
                        checklist_items.append({"status": "in_progress", "text": cleaned_body})
                else:
                    todo_cnt += 1
                    todo_items.append(body)
                    if cleaned_body:
                        checklist_items.append({"status": "todo", "text": cleaned_body})

        workers_ref = sorted(set(_WORKER_REF_RE.findall(text)))
        timers_ref = sorted(set(_TIMER_REF_RE.findall(text)))
        entries_ref = sorted(set(_ENTRY_REF_RE.findall(text)))

        open_tasks.append(
            {
                "slug": slug,
                "title": title,
                "explicit_topic": explicit_topic,
                "goal": goal,
                "pointers_text": pointers_text,
                "next_text": next_text,
                "done": done_cnt,
                "in_progress": in_prog_cnt,
                "todo": todo_cnt,
                "todo_items": todo_items,
                "in_prog_items": in_prog_items,
                "checklist": checklist_items,
                "explicit_deps": explicit_deps,
                "explicit_blocks": explicit_blocks,
                "workers_ref": workers_ref,
                "timers_ref": timers_ref,
                "entries_ref": entries_ref,
                "raw_text": text,
                "mtime": mtime,
            }
        )

    return open_tasks, done_topics_mtime, done_tasks_brief


def _split_camel_tokens(s: str) -> Set[str]:
    """Extract lowercase alphanumeric / CamelCase words for distinguishing English identifiers."""
    words = re.findall(r"[A-Z]+(?=[A-Z][a-z]|\d|\b)|[A-Z]?[a-z]+|\d+", s or "")
    return {w.lower() for w in words if len(w) >= 2}


def _topic_similarity(a: str, b: str) -> float:
    """Similarity combining normalized exact/containment, CamelCase token check, and bigram Dice."""
    na, nb = _norm_topic(a), _norm_topic(b)
    if not na or not nb:
        return 0.0
    if na == nb:
        return 1.0
    if na in nb or nb in na:
        shorter, longer = (na, nb) if len(na) <= len(nb) else (nb, na)
        if len(shorter) >= 4:
            return 0.85 * (len(shorter) / len(longer)) + 0.15

    # If purely ASCII/Latin identifiers (no CJK), rely on word/CamelCase token Jaccard
    has_cjk = bool(re.search(r"[\u4e00-\u9fff]", na + nb))
    if not has_cjk:
        ta, tb = _split_camel_tokens(a), _split_camel_tokens(b)
        if ta and tb:
            inter_w = len(ta & tb)
            union_w = len(ta | tb)
            return inter_w / union_w if union_w else 0.0

    if len(na) < 2 or len(nb) < 2:
        return 0.0
    bg_a = {na[i : i + 2] for i in range(len(na) - 1)}
    bg_b = {nb[i : i + 2] for i in range(len(nb) - 1)}
    inter = len(bg_a & bg_b)
    dice = (2.0 * inter) / (len(bg_a) + len(bg_b))

    # Boost CJK topic pairs when the shorter topic's characters are almost entirely contained in the longer
    if has_cjk:
        shorter, longer = (na, nb) if len(na) <= len(nb) else (nb, na)
        if len(shorter) >= 6:
            c_contain = sum(1 for ch in shorter if ch in longer) / len(shorter)
            if c_contain >= 0.90 and dice >= 0.50:
                return max(dice, 0.75)
    return dice


def _match_task_to_topic(
    task: Dict[str, Any],
    known_topics: Set[str],
    worker_to_topic: Dict[str, str],
    timer_to_topic: Dict[str, str],
) -> str:
    """Resolve the canonical topic name for a `tasks/<slug>.md` document."""
    # 1. Explicit [topic: XXX] tag wins
    exp = task.get("explicit_topic") or ""
    if exp:
        norm_exp = _norm_topic(exp)
        for t in known_topics:
            if _norm_topic(t) == norm_exp:
                return t
        return exp

    # 2. Exact / normalized match on title
    title = task.get("title") or task["slug"]
    norm_title = _norm_topic(title)
    for t in known_topics:
        if _norm_topic(t) == norm_title:
            return t

    # 3. Direct timer or worker linkage
    for tid in task.get("timers_ref") or []:
        if tid in timer_to_topic and timer_to_topic[tid]:
            return timer_to_topic[tid]
    for wname in task.get("workers_ref") or []:
        if wname in worker_to_topic and worker_to_topic[wname]:
            return worker_to_topic[wname]

    # 4. High lexical similarity against known herd.db topics (e.g. minor title wording delta)
    best_topic = ""
    best_score = 0.0
    for t in known_topics:
        sc = _topic_similarity(title, t)
        if sc > best_score:
            best_score = sc
            best_topic = t
    if best_score >= 0.70 and best_topic:
        return best_topic

    return title


def _strip_topic_prefix(name: str) -> str:
    return _BRACKET_PREFIX_RE.sub("", (name or "").strip()).strip()


def _extract_distinctive_tokens(text: str) -> Set[str]:
    """Extract non-generic Latin/CJK tokens used to gate fuzzy dependency matching."""
    raw = (text or "").strip()
    if not raw:
        return set()
    tokens: Set[str] = set()
    for tok in re.findall(r"[A-Za-z0-9][A-Za-z0-9_-]{1,}", raw):
        if not re.search(r"[A-Za-z]", tok):
            continue
        low = tok.lower().strip("_-")
        if len(low) >= 3 and low not in _STOP_ALIAS_TOKENS:
            tokens.add(low)
    stripped_cjk = _GENERIC_CJK_STRIP_RE.sub(" ", raw)
    for seg in re.findall(r"[\u4e00-\u9fff]{2,}", stripped_cjk):
        if seg not in _GENERIC_CJK_STOPWORD_SET:
            tokens.add(seg)
    return tokens


def _is_valid_exact_alias(alias: str) -> bool:
    """Reject empty, too-short, or single generic stopword aliases."""
    a = (alias or "").strip()
    if len(a) < 4:
        return False
    low = a.lower()
    if low in _STOP_ALIAS_TOKENS or a in _GENERIC_CJK_STOPWORD_SET:
        return False
    # Reject strings composed solely of generic CJK stopwords with length < 6
    rem_cjk = _GENERIC_CJK_STRIP_RE.sub("", a)
    rem_clean = _NORM_RE.sub("", rem_cjk)
    if not rem_clean and len(_norm_topic(a)) < 6:
        return False
    return True


def _alias_in_line(alias: str, line: str, line_low: str) -> bool:
    """Match an alias in a line with word-boundary protection for pure ASCII aliases."""
    if not alias:
        return False
    if re.fullmatch(r"[A-Za-z0-9_.-]+", alias):
        return bool(re.search(rf"(?<![A-Za-z0-9_]){re.escape(alias)}(?![A-Za-z0-9_])", line, re.I))
    return alias.lower() in line_low


def _has_adjacent_dep_cue(line: str, alias: str) -> bool:
    """Require an explicit dependency cue immediately adjacent to `alias` for chat entries."""
    esc = re.escape(alias)
    if re.search(
        rf"(?:前置依赖|依赖|等待|被\s*阻塞|阻塞了?|下游|depends\s+on|waiting\s+on|blocked\s+by|blocks)\s*[:：]?\s*[「『【`\[\"'(\s]{{0,3}}{esc}",
        line,
        re.I,
    ):
        return True
    if re.search(rf"被\s*[「『【`\[\s]{{0,2}}{esc}[」』】`\]\s]{{0,2}}.{{0,6}}?依赖", line, re.I):
        return True
    if re.search(rf"{esc}[」』】`\]\"')\s]{{0,3}}(?:完成后|完成再|作为前置|阻塞了)", line, re.I):
        return True
    return False


def _infer_edge_direction(line: str, alias: str, source_topic: str, other_topic: str) -> Tuple[str, str]:
    """Infer `(dependent, prerequisite)` direction for a cue line mentioning `alias`."""
    esc = re.escape(alias)
    # "被「X」依赖" / "被 X 依赖" => other_topic depends_on source_topic
    if re.search(rf"被\s*[「『【`\[\s]{{0,2}}{esc}[」』】`\]\s]{{0,2}}.{0,6}?依赖", line, re.I):
        return (other_topic, source_topic)
    # "阻塞 X" / "下游 X" / "blocks X" (without preceding "被") => other_topic depends_on source_topic
    if re.search(rf"(?:阻塞了?|下游|blocks)\s*[:：]?\s*[「『【`\[]?{esc}", line, re.I) and not re.search(
        r"(?:被|受到?).{0,8}(?:阻塞|blocked)", line, re.I
    ):
        return (other_topic, source_topic)
    return (source_topic, other_topic)


def _extract_dependency_edges(
    topics_map: Dict[str, Dict[str, Any]],
    task_by_topic: Dict[str, Dict[str, Any]],
    entry_dep_lines_by_topic: Optional[Dict[str, List[str]]] = None,
) -> Dict[Tuple[str, str], str]:
    """Populate symmetric internal dependency names (`_depends_on_names`, `_blocks_names`)
    and return `{(dependent, prerequisite): redacted_reason}` across tasks/*.md and herd.db entries.
    """
    all_topics = list(topics_map.keys())
    norm_to_topic: Dict[str, str] = {}
    slug_to_topic: Dict[str, str] = {}
    exact_aliases_by_topic: Dict[str, List[str]] = {}
    slug_aliases_by_topic: Dict[str, List[str]] = {}
    distinctive_tokens_by_topic: Dict[str, Set[str]] = {}

    for t in all_topics:
        norm_to_topic[_norm_topic(t)] = t
        task = task_by_topic.get(t)
        exact_aliases: List[str] = [t] if _is_valid_exact_alias(t) else []
        stripped_t = _strip_topic_prefix(t)
        if _is_valid_exact_alias(stripped_t) and stripped_t not in exact_aliases:
            exact_aliases.append(stripped_t)
        slug_aliases: List[str] = []
        distinctive_tokens: Set[str] = _extract_distinctive_tokens(t)

        if task:
            slug = str(task.get("slug") or "").strip()
            if slug:
                slug_low = slug.lower()
                slug_to_topic[slug_low] = t
                slug_to_topic[_norm_topic(slug)] = t
                if len(slug) >= 6:
                    slug_aliases.append(slug)
                    under_slug = slug.replace("-", "_")
                    if under_slug != slug:
                        slug_aliases.append(under_slug)
            title = str(task.get("title") or "").strip()
            if title:
                if _is_valid_exact_alias(title) and title not in exact_aliases:
                    exact_aliases.append(title)
                stripped_title = _strip_topic_prefix(title)
                if _is_valid_exact_alias(stripped_title) and stripped_title not in exact_aliases:
                    exact_aliases.append(stripped_title)
                norm_to_topic[_norm_topic(title)] = t
                distinctive_tokens.update(_extract_distinctive_tokens(title))
        exact_aliases_by_topic[t] = exact_aliases
        slug_aliases_by_topic[t] = slug_aliases
        distinctive_tokens_by_topic[t] = distinctive_tokens

    def _resolve_target(ref: str) -> Optional[str]:
        ref_clean = ref.strip(" `[]()（）「」『』")
        if not ref_clean:
            return None
        n = _norm_topic(ref_clean)
        if n in norm_to_topic:
            return norm_to_topic[n]
        if ref_clean.lower() in slug_to_topic:
            return slug_to_topic[ref_clean.lower()]
        if n in slug_to_topic:
            return slug_to_topic[n]
        ref_distinct = _extract_distinctive_tokens(ref_clean)
        if len(ref_distinct) < 2:
            return None
        best_t, best_s = None, 0.0
        for cand in all_topics:
            cand_distinct = distinctive_tokens_by_topic.get(cand, set())
            if len(ref_distinct & cand_distinct) < 2:
                continue
            s = _topic_similarity(ref_clean, cand)
            if s > best_s:
                best_s = s
                best_t = cand
        return best_t if best_s >= 0.65 else None

    edges: Set[Tuple[str, str]] = set()  # (dependent, prerequisite) => dependent depends_on prerequisite
    edge_reasons: Dict[Tuple[str, str], str] = {}

    def _clean_dep_reason(raw_reason: str) -> str:
        s = re.sub(r"^\s*-\s*`?\[[ xX~-]\]`?\s*", "", str(raw_reason or ""))
        s = re.sub(r"^\s*`?\[[ xX~-]\]`?\s*", "", s)
        return redact_text(s, max_len=110)

    def _add_edge(dep: str, pre: str, reason: str) -> None:
        if not dep or not pre or dep == pre:
            return
        if dep not in topics_map or pre not in topics_map:
            return
        edges.add((dep, pre))
        cleaned = _clean_dep_reason(reason)
        if cleaned and (dep, pre) not in edge_reasons:
            edge_reasons[(dep, pre)] = cleaned

    # Pass 1: Explicit metadata lines (`- Depends-On:` / `- Blocks:`)
    for t, task in task_by_topic.items():
        for dep_ref in task.get("explicit_deps") or []:
            target = _resolve_target(dep_ref)
            if target and target != t:
                _add_edge(t, target, f"前置依赖：{dep_ref}")
        for blk_ref in task.get("explicit_blocks") or []:
            target = _resolve_target(blk_ref)
            if target and target != t:
                _add_edge(target, t, f"下游依赖：{t}")

    # Pass 2: Natural dependency cues in task Goal / Next / Pointers / open Todo lines
    for t, task in task_by_topic.items():
        # 2a) Pointers cross-references (strictly match unambiguous slugs >= 6 chars or exact topic names >= 5 chars)
        pointers_txt = str(task.get("pointers_text") or "").strip()
        if pointers_txt:
            ptr_low = pointers_txt.lower()
            for other in all_topics:
                if other == t:
                    continue
                matched_ptr = False
                for s_alias in slug_aliases_by_topic.get(other, []):
                    if len(s_alias) >= 6 and _alias_in_line(s_alias, pointers_txt, ptr_low):
                        _add_edge(t, other, f"Pointers 关联：{pointers_txt}")
                        matched_ptr = True
                        break
                if matched_ptr:
                    continue
                for e_alias in exact_aliases_by_topic.get(other, []):
                    if len(e_alias) >= 5 and _alias_in_line(e_alias, pointers_txt, ptr_low):
                        _add_edge(t, other, f"Pointers 关联：{pointers_txt}")
                        break

        # 2b) Cue-bearing active lines across Goal / Next / Pointers / open todos (excluding completed [x] history)
        dep_lines = [
            task.get("next_text") or "",
            task.get("goal") or "",
            pointers_txt,
        ] + list(task.get("todo_items") or []) + list(task.get("in_prog_items") or [])
        for line in (task.get("raw_text") or "").splitlines():
            m_cb = _CHECKBOX_RE.match(line)
            if m_cb and m_cb.group(1) in ("x", "X"):
                continue
            if _DEP_CUE_RE.search(line):
                dep_lines.append(line)
        dep_lines = [ln for ln in dep_lines if ln and _DEP_CUE_RE.search(ln) and not _DEP_NEGATION_RE.search(ln)]
        if not dep_lines:
            continue

        for other in all_topics:
            if other == t:
                continue
            found_other = False
            other_distinct = distinctive_tokens_by_topic.get(other, set())
            for line in dep_lines:
                line_low = line.lower()
                for alias in exact_aliases_by_topic.get(other, []) + slug_aliases_by_topic.get(other, []):
                    if len(alias) >= 4 and _alias_in_line(alias, line, line_low):
                        dep_t, pre_t = _infer_edge_direction(line, alias, t, other)
                        _add_edge(dep_t, pre_t, line)
                        found_other = True
                        break
                if found_other:
                    break
                # Fallback only when >= 2 non-generic distinctive tokens of `other` match with high coverage
                if len(other_distinct) >= 2:
                    matched_toks = [tok for tok in other_distinct if _alias_in_line(tok, line, line_low)]
                    if len(matched_toks) >= 2 and (len(matched_toks) / len(other_distinct)) >= 0.5:
                        anchor = max(matched_toks, key=len)
                        dep_t, pre_t = _infer_edge_direction(line, anchor, t, other)
                        _add_edge(dep_t, pre_t, line)
                        found_other = True
                if found_other:
                    break

    # Pass 3: Explicit cross-topic dependency declarations in recent `herd.db` entries
    if entry_dep_lines_by_topic:
        for t, lines in entry_dep_lines_by_topic.items():
            if t not in topics_map or not lines:
                continue
            for line in lines:
                m_dep = _ENTRY_DEP_LINE_RE.match(line)
                if m_dep:
                    for part in (p.strip(" `[]") for p in re.split(r"[,，、;；]+", m_dep.group(1)) if p.strip()):
                        target = _resolve_target(part)
                        if target and target != t:
                            _add_edge(t, target, line)
                    continue
                m_blk = _ENTRY_BLOCKS_LINE_RE.match(line)
                if m_blk:
                    for part in (p.strip(" `[]") for p in re.split(r"[,，、;；]+", m_blk.group(1)) if p.strip()):
                        target = _resolve_target(part)
                        if target and target != t:
                            _add_edge(target, t, line)
                    continue
                if not _ENTRY_DEP_CUE_RE.search(line) or _DEP_NEGATION_RE.search(line):
                    continue
                line_low = line.lower()
                for other in all_topics:
                    if other == t:
                        continue
                    for alias in exact_aliases_by_topic.get(other, []) + slug_aliases_by_topic.get(other, []):
                        if len(alias) >= 4 and _alias_in_line(alias, line, line_low) and _has_adjacent_dep_cue(line, alias):
                            dep_t, pre_t = _infer_edge_direction(line, alias, t, other)
                            _add_edge(dep_t, pre_t, line)
                            break

    # Apply symmetric internal edges (break 2-cycles deterministically)
    final_reasons: Dict[Tuple[str, str], str] = {}
    for dep, pre in sorted(edges):
        if (pre, dep) in edges:
            dep_fly = len(topics_map[dep].get("_flying_workers") or [])
            pre_fly = len(topics_map[pre].get("_flying_workers") or [])
            if dep_fly > pre_fly:
                continue
            if dep_fly == pre_fly and dep < pre:
                continue
        if pre not in topics_map[dep]["_depends_on_names"]:
            topics_map[dep]["_depends_on_names"].append(pre)
        if dep not in topics_map[pre]["_blocks_names"]:
            topics_map[pre]["_blocks_names"].append(dep)
        final_reasons[(dep, pre)] = edge_reasons.get((dep, pre), "")

    for t_obj in topics_map.values():
        t_obj["_depends_on_names"].sort()
        t_obj["_blocks_names"].sort()

    return final_reasons


def collect_snapshot(
    collie_dir: Optional[Path] = None,
    *,
    now_ts: Optional[float] = None,
    lookback_days: int = DEFAULT_LOOKBACK_DAYS,
    max_traces: int = MAX_TRACES,
) -> Dict[str, Any]:
    """Collect a strictly read-only telemetry snapshot from `${COLLIE_DIR}`."""
    now = float(now_ts if now_ts is not None else time.time())
    cdir = get_collie_dir(collie_dir)
    db_path = cdir / "herd.db"
    tasks_dir = cdir / "router" / "memory" / "tasks"

    dismissed: Set[str] = set()
    pending_ids: Set[str] = set()
    done_since_panes: Dict[str, float] = {}
    router_active_turn: Optional[Dict[str, Any]] = None
    router_busy_candidates: List[Dict[str, Any]] = []
    router_busy_by_topic: Dict[str, Dict[str, Any]] = {}
    last_read_entry_id = ""
    last_read_n = 0
    pinned_topic_keys: Set[str] = set()
    machine_aliases: Dict[str, str] = {}

    raw_workers: List[Dict[str, Any]] = []
    worker_latest_event_ts: Dict[str, float] = {}
    worker_latest_snippet: Dict[str, str] = {}
    worker_to_topic: Dict[str, str] = {}

    active_timers: List[Dict[str, Any]] = []
    timers_by_topic: Dict[str, List[Dict[str, Any]]] = {}
    timer_to_topic: Dict[str, str] = {}
    waiting_timer_topics: Set[str] = set()

    pending_cards_by_topic: Dict[str, List[Dict[str, Any]]] = {}
    recent_topics_meta: Dict[str, Dict[str, Any]] = {}
    recent_events_by_topic: Dict[str, List[Dict[str, Any]]] = {}
    entry_dep_lines_by_topic: Dict[str, List[str]] = {}
    latest_entry_id_by_topic: Dict[str, str] = {}
    recent_main_topics: Set[str] = set()
    recent_main_last_at: Dict[str, float] = {}
    unread_topics: Set[str] = set()
    pinned_matched_topics: Set[str] = set()
    has_thread_col = False
    traces: List[Dict[str, Any]] = []

    cutoff_ts = now - max(1, int(lookback_days)) * 86400
    recent_worker_cutoff = now - 24 * 3600
    unarchived_cutoff = now - DEFAULT_UNARCHIVED_WINDOW_SEC

    # Scan `router/memory/tasks/*.md` upfront (strictly read-only) so open-task topics
    # also receive guaranteed per-topic latest_entry_id / recent_events coverage below.
    try:
        open_tasks, done_topics_mtime, done_tasks_brief = _scan_task_markdown_files(tasks_dir)
    except OSError:
        open_tasks, done_topics_mtime, done_tasks_brief = [], {}, {}

    conn: Optional[sqlite3.Connection] = None
    db_degraded = False
    try:
        conn = open_herd_db_readonly(db_path)
    except (sqlite3.Error, OSError):
        conn = None
        db_degraded = True

    if conn is not None:
        try:
            tables = {
                row[0]
                for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
            }

            # 1) Read safe metadata keys from kv (NEVER read secrets like peer_card_secret)
            if "kv" in tables:
                for k, v in conn.execute(
                    "SELECT k, v FROM kv WHERE k IN ("
                    "'dismissed', 'pending_ids', 'seen_panes', 'router_active_turn', "
                    "'last_read_entry_id', 'pinned_topics', 'machine_aliases'"
                    ")"
                ):
                    if k == "dismissed":
                        arr = _safe_json_loads(v, [])
                        if isinstance(arr, list):
                            dismissed = {str(x) for x in arr}
                    elif k == "pending_ids":
                        arr = _safe_json_loads(v, [])
                        if isinstance(arr, list):
                            pending_ids = {str(x) for x in arr}
                    elif k == "seen_panes":
                        obj = _safe_json_loads(v, {})
                        if isinstance(obj, dict) and isinstance(obj.get("done_since"), dict):
                            for pane_id, ts_str in obj["done_since"].items():
                                parsed = _parse_iso_ts(ts_str)
                                if parsed is not None:
                                    done_since_panes[str(pane_id)] = parsed
                    elif k == "router_active_turn":
                        obj = _safe_json_loads(v, {})
                        if isinstance(obj, dict) and obj:
                            router_active_turn = obj
                    elif k == "last_read_entry_id":
                        raw_lr = str(v or "").strip()
                        if raw_lr.startswith('"') and raw_lr.endswith('"'):
                            parsed_lr = _safe_json_loads(raw_lr, raw_lr)
                            raw_lr = str(parsed_lr or "").strip()
                        last_read_entry_id = raw_lr
                        last_read_n = _entry_id_num(raw_lr)
                    elif k == "pinned_topics":
                        pinned_topic_keys = _extract_pinned_topic_keys(_safe_json_loads(v, []))
                    elif k == "machine_aliases":
                        obj = _safe_json_loads(v, {})
                        if isinstance(obj, dict):
                            for mk, mv in obj.items():
                                mk_s = str(mk or "").strip()
                                mv_s = redact_text(mv or "", max_len=24)
                                if mk_s and mv_s:
                                    machine_aliases[mk_s] = mv_s

            # 2) Read approval_tokens statuses (NEVER read `token` column!)
            token_meta_by_entry: Dict[str, Tuple[str, int]] = {}
            if "approval_tokens" in tables:
                cols = {r[1] for r in conn.execute("PRAGMA table_info(approval_tokens)")}
                if {"entry_id", "status"}.issubset(cols):
                    exp_col = "expires_at" if "expires_at" in cols else "0"
                    for eid, st, exp in conn.execute(
                        f"SELECT entry_id, status, {exp_col} FROM approval_tokens"
                    ):
                        token_meta_by_entry[str(eid)] = (str(st or "").lower(), _parse_expiry_ts(exp))

            # 3) Read recent triggers for worker heartbeat/activity, traces, and in-flight Router turns
            active_turn_valid = False
            active_turn_asked_ts: Optional[float] = None
            active_turn_tids: List[str] = []
            active_turn_deliver_after: Dict[str, int] = {}
            if isinstance(router_active_turn, dict):
                rat_asked = _parse_iso_ts(router_active_turn.get("asked_at"))
                rat_pane = str(router_active_turn.get("pane_id") or "").strip()
                pane_done_ts = done_since_panes.get(rat_pane) if rat_pane else None
                pane_already_done = (
                    pane_done_ts is not None
                    and rat_asked is not None
                    and pane_done_ts >= rat_asked
                )
                turn_too_old = (
                    rat_asked is not None
                    and (now - rat_asked) > ROUTER_BUSY_MAX_AGE_SEC
                )
                if not pane_already_done and not turn_too_old:
                    active_turn_valid = True
                    active_turn_asked_ts = rat_asked
                    raw_tids = router_active_turn.get("triggers")
                    if isinstance(raw_tids, list):
                        for x in raw_tids:
                            s = str(x or "").strip()
                            if s and s not in active_turn_tids:
                                active_turn_tids.append(s)
                    raw_da = router_active_turn.get("deliver_after")
                    if isinstance(raw_da, dict):
                        for da_k, da_v in raw_da.items():
                            try:
                                da_n = int(da_v)
                            except (ValueError, TypeError):
                                continue
                            if da_n > 0:
                                active_turn_deliver_after[str(da_k).strip()] = da_n
                    if not active_turn_tids:
                        direct_topics = router_active_turn.get("topics")
                        if isinstance(direct_topics, list):
                            for dt in direct_topics:
                                dt_s = str(dt or "").strip()
                                if dt_s:
                                    router_busy_candidates.append(
                                        {
                                            "id": "",
                                            "source": "router",
                                            "topic": dt_s,
                                            "entry": "",
                                            "ref": "",
                                            "at_ts": rat_asked or now,
                                            "deliver_after_n": None,
                                            "kind": "active_turn",
                                        }
                                    )
                        else:
                            dt_s = str(router_active_turn.get("topic") or "").strip()
                            if dt_s:
                                router_busy_candidates.append(
                                    {
                                        "id": "",
                                        "source": "router",
                                        "topic": dt_s,
                                        "entry": "",
                                        "ref": "",
                                        "at_ts": rat_asked or now,
                                        "deliver_after_n": None,
                                        "kind": "active_turn",
                                    }
                                )

            if "triggers" in tables:
                cols = {r[1] for r in conn.execute("PRAGMA table_info(triggers)")}
                if {"id", "at", "source", "data"}.issubset(cols):
                    order_col = "n" if "n" in cols else "at"
                    status_col = "status" if "status" in cols else "''"
                    trig_thread_col = "thread" if "thread" in cols else "''"
                    seen_busy_tids: Set[str] = set()

                    def _collect_queued_candidate(
                        tid_s: str,
                        at_sec_v: Any,
                        sql_st_v: Any,
                        src_v: Any,
                        thr_v: Any,
                        d_obj: Dict[str, Any],
                        ts_v: float,
                    ) -> None:
                        if tid_s and tid_s in seen_busy_tids:
                            return
                        trig_st = str(sql_st_v or d_obj.get("status") or d_obj.get("state") or "").strip().lower()
                        if trig_st not in ACTIVE_TRIGGER_STATUSES:
                            return
                        action_v = str(d_obj.get("action") or "").strip().lower()
                        if action_v in ("candidate", "ignore", "ignored"):
                            return
                        meta_v = d_obj.get("meta") if isinstance(d_obj.get("meta"), dict) else {}
                        mkind_v = str(meta_v.get("kind") or "").strip().lower()
                        src_low = str(src_v or "").strip().lower()
                        ref_s = str(d_obj.get("ref") or "").strip()
                        if src_low == "system" and (
                            mkind_v == "brief"
                            or ref_s.startswith("routine:")
                            or (not str(d_obj.get("topic") or "").strip() and not str(d_obj.get("entry") or "").strip())
                        ):
                            return
                        if ts_v <= 0 or (now - ts_v) > ROUTER_BUSY_MAX_AGE_SEC:
                            return
                        if tid_s:
                            seen_busy_tids.add(tid_s)
                        re_d = d_obj.get("re") if isinstance(d_obj.get("re"), dict) else {}
                        trig_entry = str(d_obj.get("entry") or re_d.get("entry") or "").strip()
                        router_busy_candidates.append(
                            {
                                "id": tid_s,
                                "source": str(src_v or "").strip(),
                                "thread": str(thr_v or d_obj.get("thread") or "").strip(),
                                "topic": str(d_obj.get("topic") or "").strip(),
                                "entry": trig_entry,
                                "ref": str(d_obj.get("ref") or "").strip(),
                                "at_ts": ts_v,
                                "deliver_after_n": None,
                                "kind": "queued",
                            }
                        )

                    for tid, at_sec, sql_st, src, trig_thr, data_s in conn.execute(
                        f"SELECT id, at, {status_col}, source, {trig_thread_col}, data "
                        f"FROM triggers ORDER BY {order_col} DESC LIMIT 200"
                    ):
                        d = _safe_json_loads(data_s, {})
                        if not isinstance(d, dict):
                            continue
                        tid_s = str(tid or "").strip()
                        ts_val = _parse_iso_ts(d.get("at")) or float(at_sec or 0)
                        ref = str(d.get("ref") or "").strip()
                        frm = str(d.get("from") or "").strip()
                        meta = d.get("meta") if isinstance(d.get("meta"), dict) else {}
                        mkind = str(meta.get("kind") or "").strip().lower()
                        topic = str(d.get("topic") or "").strip()

                        _collect_queued_candidate(tid_s, at_sec, sql_st, src, trig_thr, d, ts_val)

                        if src == "worker" or mkind in ("report", "brief", "heartbeat"):
                            wkey = ref or frm
                            if wkey:
                                prev_ts = worker_latest_event_ts.get(wkey, 0.0)
                                if ts_val > prev_ts:
                                    worker_latest_event_ts[wkey] = ts_val
                                    snip = _first_meaningful_line(
                                        meta.get("summary") or d.get("text") or "",
                                        max_len=100,
                                    )
                                    if snip:
                                        worker_latest_snippet[wkey] = snip

                        if src in ("worker", "timer") and ts_val >= cutoff_ts:
                            summary = _first_meaningful_line(
                                meta.get("summary") or d.get("text") or f"{src} event",
                                max_len=120,
                            )
                            level = "error" if "error" in summary.lower() or "fail" in summary.lower() else "info"
                            traces.append(
                                {
                                    "id": tid_s,
                                    "at": _format_iso_local(ts_val),
                                    "ts": int(ts_val),
                                    "kind": "timer" if src == "timer" else "worker",
                                    "level": level,
                                    "topic": topic,
                                    "actor": ref or frm or src,
                                    "summary": summary,
                                }
                            )

                    # Direct SQL check for any queued/in-flight triggers outside LIMIT 200
                    if "status" in cols:
                        st_placeholders = ",".join("?" for _ in ACTIVE_TRIGGER_STATUS_SQL_VALUES)
                        for tid, at_sec, sql_st, src, trig_thr, data_s in conn.execute(
                            f"SELECT id, at, status, source, {trig_thread_col}, data FROM triggers "
                            f"WHERE status IN ({st_placeholders}) AND at >= ? "
                            f"ORDER BY {order_col} DESC LIMIT 100",
                            [*ACTIVE_TRIGGER_STATUS_SQL_VALUES, int(now - ROUTER_BUSY_MAX_AGE_SEC)],
                        ):
                            d = _safe_json_loads(data_s, {})
                            if not isinstance(d, dict):
                                continue
                            tid_s = str(tid or "").strip()
                            ts_val = _parse_iso_ts(d.get("at")) or float(at_sec or 0)
                            _collect_queued_candidate(tid_s, at_sec, sql_st, src, trig_thr, d, ts_val)

                    # Direct lookup for triggers referenced by active kv['router_active_turn']
                    # (chunked <= 400 to stay safely below SQLite's parameter limit)
                    if active_turn_valid and active_turn_tids:
                        chunk_size = 400
                        for start in range(0, len(active_turn_tids), chunk_size):
                            chunk = active_turn_tids[start : start + chunk_size]
                            placeholders = ",".join("?" for _ in chunk)
                            for tid, at_sec, sql_st, src, trig_thr, data_s in conn.execute(
                                f"SELECT id, at, {status_col}, source, {trig_thread_col}, data FROM triggers "
                                f"WHERE id IN ({placeholders})",
                                chunk,
                            ):
                                d = _safe_json_loads(data_s, {})
                                if not isinstance(d, dict):
                                    continue
                                tid_s = str(tid or "").strip()
                                trig_st = str(sql_st or d.get("status") or d.get("state") or "").strip().lower()
                                if trig_st in CLOSED_ACTIVE_TURN_TRIGGER_STATUSES:
                                    continue
                                action_v = str(d.get("action") or "").strip().lower()
                                if action_v in ("candidate", "ignore", "ignored"):
                                    continue
                                meta_v = d.get("meta") if isinstance(d.get("meta"), dict) else {}
                                mkind_v = str(meta_v.get("kind") or "").strip().lower()
                                src_low = str(src or "").strip().lower()
                                ref_s = str(d.get("ref") or "").strip()
                                re_d = d.get("re") if isinstance(d.get("re"), dict) else {}
                                trig_entry = str(d.get("entry") or re_d.get("entry") or "").strip()
                                if src_low == "system" and (
                                    mkind_v == "brief"
                                    or ref_s.startswith("routine:")
                                    or (not str(d.get("topic") or "").strip() and not trig_entry)
                                ):
                                    continue
                                ts_val = _parse_iso_ts(d.get("at")) or float(at_sec or 0) or (active_turn_asked_ts or 0.0)
                                if ts_val > 0 and (now - ts_val) > ROUTER_BUSY_MAX_AGE_SEC:
                                    continue
                                if tid_s in seen_busy_tids:
                                    continue
                                seen_busy_tids.add(tid_s)
                                router_busy_candidates.append(
                                    {
                                        "id": tid_s,
                                        "source": str(src or "").strip(),
                                        "thread": str(trig_thr or d.get("thread") or "").strip(),
                                        "topic": str(d.get("topic") or "").strip(),
                                        "entry": trig_entry,
                                        "ref": ref_s,
                                        "at_ts": ts_val if ts_val > 0 else now,
                                        "deliver_after_n": active_turn_deliver_after.get(tid_s),
                                        "kind": "active_turn",
                                    }
                                )

            # 4) Read workers
            if "workers" in tables:
                cols = {r[1] for r in conn.execute("PRAGMA table_info(workers)")}
                if {"name", "created_at", "data"}.issubset(cols):
                    label_col = "label" if "label" in cols else "''"
                    for wname, created_at_col, label_col_val, data_s in conn.execute(
                        f"SELECT name, created_at, {label_col}, data FROM workers ORDER BY created_at DESC"
                    ):
                        d = _safe_json_loads(data_s, {})
                        if not isinstance(d, dict):
                            continue
                        name = str(d.get("name") or wname or "").strip()
                        if not name:
                            continue
                        status_raw = str(d.get("status") or "").strip().lower()
                        ended = bool(d.get("ended"))
                        stopped = bool(d.get("stopped"))
                        kind = str(d.get("kind") or "unknown").strip()
                        topic = str(d.get("topic") or "").strip()
                        label = redact_text(d.get("label") or label_col_val or name, max_len=110)
                        machine = str(d.get("machine") or "hub").strip() or "hub"
                        machine_label = (
                            machine_aliases.get(machine, "")
                            if machine.lower() != "hub"
                            else ""
                        )
                        pane_id = str(d.get("pane_id") or "").strip()

                        created_ts = _parse_iso_ts(d.get("created_at")) or float(created_at_col or 0)
                        report_ts = _parse_iso_ts(d.get("report_at"))
                        idle_ts = _parse_iso_ts(d.get("idle_since"))
                        trig_ts = worker_latest_event_ts.get(name)
                        pane_done_ts = done_since_panes.get(pane_id) if pane_id else None

                        if topic:
                            worker_to_topic[name] = topic

                        # Determine flying / lost / home
                        last_error = redact_text(d.get("last_error") or "", max_len=120)
                        last_report = _first_meaningful_line(d.get("last_report") or "", max_len=120)

                        if status_raw in LIVE_WORKER_STATUSES and not ended and not stopped:
                            bee_state = "flying"
                            norm_status = status_raw
                        elif status_raw in LOST_WORKER_STATUSES:
                            bee_state = "lost"
                            norm_status = "failed"
                        elif last_error and not last_report and status_raw != "done":
                            bee_state = "lost"
                            norm_status = status_raw or "failed"
                        else:
                            bee_state = "home"
                            norm_status = status_raw or "done"

                        # Compute elapsed & heartbeat age
                        if bee_state == "flying":
                            elapsed_sec = max(0, int(now - created_ts)) if created_ts > 0 else 0
                            fs_mtime = _probe_worker_activity_mtime(cdir, d)
                            latest_hb = max(
                                [
                                    t
                                    for t in (created_ts, report_ts, trig_ts, fs_mtime)
                                    if t is not None and t > 0
                                ]
                                or [now]
                            )
                            heartbeat_age_sec = max(0, int(now - latest_hb))
                            end_ts_val = report_ts or created_ts
                        else:
                            end_ref = max(
                                [t for t in (report_ts, idle_ts, pane_done_ts, trig_ts) if t is not None and t > 0]
                                or [created_ts]
                            )
                            elapsed_sec = max(0, int(end_ref - created_ts)) if created_ts > 0 and end_ref >= created_ts else 0
                            heartbeat_age_sec = max(0, int(now - end_ref)) if end_ref > 0 else 0
                            end_ts_val = end_ref

                        phase_snippet = (
                            last_error
                            or last_report
                            or worker_latest_snippet.get(name)
                            or label
                        )

                        run_meta = d.get("run") if isinstance(d.get("run"), list) else []
                        model_hint = str(run_meta[0]).strip() if len(run_meta) >= 1 and run_meta[0] else ""

                        raw_workers.append(
                            {
                                "name": name,
                                "kind": kind,
                                "status": norm_status,
                                "state": bee_state,
                                "topic": topic,
                                "label": label,
                                "machine": machine,
                                "machine_label": machine_label,
                                "model": model_hint,
                                "elapsed_sec": elapsed_sec,
                                "heartbeat_age_sec": heartbeat_age_sec,
                                "phase_snippet": redact_text(phase_snippet, max_len=120),
                                "_created_ts": created_ts,
                                "_end_ts": end_ts_val,
                            }
                        )

            # 5) Read timers
            if "timers" in tables:
                cols = {r[1] for r in conn.execute("PRAGMA table_info(timers)")}
                if {"id", "data"}.issubset(cols):
                    for tid, data_s in conn.execute("SELECT id, data FROM timers"):
                        d = _safe_json_loads(data_s, {})
                        if not isinstance(d, dict):
                            continue
                        timer_id = str(d.get("id") or tid or "").strip()
                        topic = str(d.get("topic") or "").strip()
                        if topic and timer_id:
                            timer_to_topic[timer_id] = topic

                        # Record recent timer runs into traces
                        runs = d.get("runs") if isinstance(d.get("runs"), list) else []
                        for r in runs[-2:]:
                            if not isinstance(r, dict):
                                continue
                            fts = _parse_iso_ts(r.get("fired_at") or r.get("ended_at"))
                            if fts and fts >= cutoff_ts:
                                r_sum = _first_meaningful_line(
                                    r.get("summary") or d.get("text") or f"timer {timer_id} fired",
                                    max_len=120,
                                )
                                r_st = str(r.get("status") or "fired").lower()
                                traces.append(
                                    {
                                        "id": str(r.get("trigger_id") or f"{timer_id}:{int(fts)}"),
                                        "at": _format_iso_local(fts),
                                        "ts": int(fts),
                                        "kind": "timer",
                                        "level": "error" if "error" in r_st or "fail" in r_st else "info",
                                        "topic": topic,
                                        "actor": timer_id,
                                        "summary": f"[{timer_id}] {r_sum}",
                                    }
                                )

                        if not d.get("enabled"):
                            continue
                        # Skip internal builtin system routines without topic or valid next_run
                        if timer_id.startswith("builtin:") and not topic:
                            continue
                        next_run_raw = str(d.get("next_run") or "").strip()
                        next_ts = _parse_iso_ts(next_run_raw)
                        if next_ts is None and not topic:
                            continue
                        next_run_iso = _format_iso_local(next_ts) if next_ts is not None else ""
                        local_tz_tm = _dt.datetime.now().astimezone().tzinfo or _dt.timezone.utc
                        next_time_hm = (
                            _dt.datetime.fromtimestamp(next_ts, tz=local_tz_tm).strftime("%H:%M")
                            if next_ts is not None
                            else ""
                        )
                        countdown_sec = max(0, int(next_ts - now)) if next_ts is not None else 0
                        spec_str = str(d.get("spec") or "").strip()
                        timer_obj = {
                            "id": timer_id,
                            "next_run": next_run_iso,
                            "next_time_hm": next_time_hm,
                            "spec": spec_str,
                            "text": redact_text(d.get("text") or "", max_len=120),
                            "topic": topic,
                            "countdown_sec": countdown_sec,
                            "_next_ts": next_ts,
                        }
                        active_timers.append(timer_obj)
                        if topic:
                            timers_by_topic.setdefault(topic, []).append(timer_obj)
                            if next_ts is not None and (bool(d.get("once")) or _is_one_shot_timer_spec(spec_str)):
                                waiting_timer_topics.add(topic)

            # 6) Read entries for pending approval cards, recent topics, and event traces
            if "entries" in tables:
                cols = {r[1] for r in conn.execute("PRAGMA table_info(entries)")}
                if {"id", "at", "data"}.issubset(cols):
                    topic_col = "topic" if "topic" in cols else "''"
                    order_col = "n" if "n" in cols else "at"

                    # 6a) Recent topics summary + active chat:main viewport window
                    for topic_val, cnt, max_at in conn.execute(
                        f"SELECT {topic_col}, COUNT(*), MAX(at) FROM entries "
                        f"WHERE {topic_col} IS NOT NULL AND {topic_col} != '' AND at >= ? "
                        f"GROUP BY {topic_col} ORDER BY MAX(at) DESC LIMIT 60",
                        (int(cutoff_ts),),
                    ):
                        tname = str(topic_val or "").strip()
                        if tname:
                            prev = recent_topics_meta.get(tname)
                            if prev is None:
                                recent_topics_meta[tname] = {
                                    "entry_count": int(cnt or 0),
                                    "last_at": float(max_at or 0),
                                }
                            else:
                                prev["entry_count"] += int(cnt or 0)
                                prev["last_at"] = max(prev["last_at"], float(max_at or 0))

                    if "thread" in cols:
                        has_thread_col = True
                        if "topic" in cols:
                            for topic_val, max_at in conn.execute(
                                "SELECT topic, MAX(at) FROM entries "
                                "WHERE thread = 'chat:main' AND at >= ? "
                                "AND topic IS NOT NULL AND topic != '' "
                                "GROUP BY topic",
                                (unarchived_cutoff,),
                            ):
                                tname = str(topic_val or "").strip()
                                if tname:
                                    recent_main_topics.add(tname)
                                    ts_val = float(max_at or 0.0)
                                    if ts_val > recent_main_last_at.get(tname, 0.0):
                                        recent_main_last_at[tname] = ts_val
                                    meta = recent_topics_meta.setdefault(
                                        tname, {"entry_count": 0, "last_at": ts_val}
                                    )
                                    if ts_val > meta["last_at"]:
                                        meta["last_at"] = ts_val

                    # Resolve explicitly pinned topics even if older than the lookback window
                    if "topic" in cols and pinned_topic_keys:
                        count_where = (
                            "WHERE thread = 'chat:main' AND topic IS NOT NULL AND topic != ''"
                            if has_thread_col
                            else "WHERE topic IS NOT NULL AND topic != ''"
                        )
                        for topic_val, tot_cnt, max_at in conn.execute(
                            f"SELECT topic, COUNT(*), MAX(at) FROM entries {count_where} GROUP BY topic"
                        ):
                            tname = str(topic_val or "").strip()
                            if not tname:
                                continue
                            if _is_topic_pinned(tname, pinned_topic_keys):
                                pinned_matched_topics.add(tname)
                                ts_val = float(max_at or 0.0)
                                meta = recent_topics_meta.setdefault(
                                    tname, {"entry_count": int(tot_cnt or 0), "last_at": ts_val}
                                )
                                if ts_val > meta["last_at"]:
                                    meta["last_at"] = ts_val

                    # Unread topic detection matching Collie native `last_read_entry_id` cursor:
                    # a topic is unread iff its newest non-event chat:main entry is `role == 'collie'`
                    # with sequence number strictly greater than `last_read_n`.
                    if last_read_n > 0:
                        unread_rows: List[Tuple[str, int, float, str, str]] = []
                        thr_filter = "AND thread = 'chat:main' " if has_thread_col else ""
                        if "n" in cols:
                            for eid, en, eat, topic_val, data_s in conn.execute(
                                f"SELECT id, n, at, {topic_col}, data FROM entries "
                                f"WHERE n > ? {thr_filter}"
                                f"ORDER BY n DESC LIMIT 2000",
                                (last_read_n,),
                            ):
                                unread_rows.append(
                                    (str(eid or ""), int(en or 0), float(eat or 0.0), str(topic_val or ""), str(data_s or ""))
                                )
                        else:
                            cand_rows: List[Tuple[int, float, str, str, str]] = []
                            where_clause = "WHERE thread = 'chat:main'" if has_thread_col else ""
                            for eid, eat, topic_val, data_s in conn.execute(
                                f"SELECT id, at, {topic_col}, data FROM entries {where_clause} ORDER BY at DESC LIMIT 2000"
                            ):
                                en_num = _entry_id_num(eid)
                                if en_num > last_read_n:
                                    cand_rows.append(
                                        (en_num, float(eat or 0.0), str(eid or ""), str(topic_val or ""), str(data_s or ""))
                                    )
                            cand_rows.sort(key=lambda x: (-x[0], -x[1]))
                            unread_rows = [(eid, en_num, eat, tv, ds) for en_num, eat, eid, tv, ds in cand_rows]

                        unread_decided: Set[str] = set()
                        for eid_s, _en_num, eat_val, topic_val, data_s in unread_rows:
                            d = _safe_json_loads(data_s, {})
                            if not isinstance(d, dict):
                                continue
                            etopic = str(topic_val or d.get("topic") or "").strip()
                            if not etopic:
                                continue
                            if etopic not in latest_entry_id_by_topic and eid_s:
                                latest_entry_id_by_topic[etopic] = eid_s
                            ets_val = _parse_iso_ts(d.get("at")) or eat_val
                            meta = recent_topics_meta.setdefault(etopic, {"entry_count": 0, "last_at": ets_val})
                            if ets_val > meta["last_at"]:
                                meta["last_at"] = ets_val
                            if etopic in unread_decided:
                                continue
                            if d.get("in_place"):
                                continue
                            role = str(d.get("role") or "").strip().lower()
                            if role == "user":
                                unread_decided.add(etopic)
                                continue
                            if role == "collie":
                                tone = str(d.get("tone") or d.get("kind") or "").strip().lower()
                                if tone in ("peer-note", "quota-switch"):
                                    continue
                                unread_decided.add(etopic)
                                unread_topics.add(etopic)

                    # 6b) Scan option entries & kv.pending_ids (including check:true ack cards) for open待拍板 items
                    card_cutoff = int(now - 30 * 86400)
                    card_rows: List[Tuple[Any, Any, Any, Any]] = list(
                        conn.execute(
                            f"SELECT id, at, {topic_col}, data FROM entries "
                            f"WHERE (at >= ? AND data LIKE '%\"options\"%') "
                            f"ORDER BY {order_col} DESC LIMIT 500",
                            (card_cutoff,),
                        )
                    )
                    seen_card_eids: Set[str] = {str(r[0]) for r in card_rows}
                    extra_pending = sorted(pid for pid in pending_ids if pid not in seen_card_eids and pid not in dismissed)
                    if extra_pending:
                        chunk_size = 400
                        for start in range(0, len(extra_pending), chunk_size):
                            chunk = extra_pending[start : start + chunk_size]
                            placeholders = ",".join("?" for _ in chunk)
                            for row in conn.execute(
                                f"SELECT id, at, {topic_col}, data FROM entries WHERE id IN ({placeholders})",
                                chunk,
                            ):
                                card_rows.append(row)
                                seen_card_eids.add(str(row[0]))

                    for eid, at_sec, topic_val, data_s in card_rows:
                        eid_s = str(eid)
                        if eid_s in dismissed:
                            continue
                        d = _safe_json_loads(data_s, {})
                        if not isinstance(d, dict):
                            continue
                        opts = d.get("options")
                        has_opts = isinstance(opts, list) and len(opts) > 0
                        is_live_pending_id = eid_s in pending_ids
                        if not has_opts and not is_live_pending_id:
                            continue
                        pick = d.get("pick")
                        if isinstance(pick, dict):
                            pstate = str(pick.get("state") or "").strip().lower()
                            if pstate in CLOSED_PICK_STATES or (pstate and pstate not in ("pending", "open")):
                                continue
                        elif pick:
                            continue

                        tok_info = token_meta_by_entry.get(eid_s)
                        if tok_info is not None:
                            tok_st, tok_exp = tok_info
                            if tok_st in CLOSED_TOKEN_STATUSES:
                                continue
                            if tok_exp > 0 and tok_exp < int(now):
                                continue

                        etopic = str(topic_val or d.get("topic") or "").strip() or "未分组待拍板"
                        ets = _parse_iso_ts(d.get("at")) or float(at_sec or now)
                        summary = _first_meaningful_line(d.get("text") or "", max_len=120)
                        if not summary and has_opts:
                            first_opt = opts[0]
                            opt_label = first_opt.get("label") if isinstance(first_opt, dict) else str(first_opt)
                            summary = redact_text(f"待拍板：{opt_label}", max_len=120)
                        card_obj = {
                            "entry_id": eid_s,
                            "summary": summary or f"待拍板卡片 {eid_s}",
                            "age_sec": max(0, int(now - ets)),
                            "options_count": len(opts) if has_opts else 0,
                            "kind": "opt" if has_opts else "check",
                        }
                        pending_cards_by_topic.setdefault(etopic, []).append(card_obj)

                        # Also ensure topic appears in recent_topics_meta
                        meta = recent_topics_meta.setdefault(etopic, {"entry_count": 0, "last_at": ets})
                        meta["last_at"] = max(meta["last_at"], ets)

                        traces.append(
                            {
                                "id": eid_s,
                                "at": _format_iso_local(ets),
                                "ts": int(ets),
                                "kind": "approval",
                                "level": "warn",
                                "topic": etopic,
                                "actor": "collie",
                                "summary": f"待拍板 ({eid_s}): {card_obj['summary']}",
                            }
                        )

                    # 6c) Recent entries for live traces (event role) + topic notebook recent_events (redacted 1-line excerpts)
                    thread_col = "thread" if "thread" in cols else "''"
                    for idx_row, (eid, at_sec, thread_val, topic_val, data_s) in enumerate(
                        conn.execute(
                            f"SELECT id, at, {thread_col}, {topic_col}, data FROM entries "
                            f"WHERE at >= ? ORDER BY {order_col} DESC LIMIT 320",
                            (int(cutoff_ts),),
                        )
                    ):
                        d = _safe_json_loads(data_s, {})
                        if not isinstance(d, dict):
                            continue
                        role = str(d.get("role") or "").strip().lower()
                        ets = _parse_iso_ts(d.get("at")) or float(at_sec or now)
                        etopic = str(topic_val or d.get("topic") or "").strip()
                        eid_s = str(eid)
                        summary = _first_meaningful_line(d.get("text") or "", max_len=120)

                        # Track newest entry_id, up to 3 redacted key excerpts, & dependency cue lines per topic
                        if etopic:
                            if etopic not in latest_entry_id_by_topic:
                                latest_entry_id_by_topic[etopic] = eid_s
                            if role in ("event", "collie", "user"):
                                raw_entry_txt = str(d.get("text") or "")
                                if raw_entry_txt and _ENTRY_DEP_CUE_RE.search(raw_entry_txt):
                                    dep_bucket_lines = entry_dep_lines_by_topic.setdefault(etopic, [])
                                    if len(dep_bucket_lines) < 24:
                                        for raw_ln in raw_entry_txt.splitlines():
                                            if len(dep_bucket_lines) >= 24:
                                                break
                                            if _ENTRY_DEP_CUE_RE.search(raw_ln):
                                                cleaned_ln = redact_text(raw_ln, max_len=140)
                                                if cleaned_ln and cleaned_ln not in dep_bucket_lines:
                                                    dep_bucket_lines.append(cleaned_ln)
                            if summary and role in ("event", "collie", "user"):
                                ev_list = recent_events_by_topic.setdefault(etopic, [])
                                if len(ev_list) < 3:
                                    ev_list.append(
                                        {
                                            "entry_id": eid_s,
                                            "role": role,
                                            "at": _format_iso_local(ets),
                                            "age_sec": max(0, int(now - ets)),
                                            "summary": redact_text(summary, max_len=110),
                                        }
                                    )

                        # Keep live traces strictly to `role == 'event'` (never dumping raw user chat into global traces)
                        if idx_row < 120 and role == "event" and summary:
                            low = summary.lower()
                            kind = "worker" if any(k in summary for k in ("派出", "已停止", "完成", "报告", "hub-", "mac-")) else "topic"
                            level = "error" if any(k in low for k in ("fail", "error", "异常", "超时", "失联")) else "info"
                            traces.append(
                                {
                                    "id": eid_s,
                                    "at": _format_iso_local(ets),
                                    "ts": int(ets),
                                    "kind": kind,
                                    "level": level,
                                    "topic": etopic,
                                    "actor": "event",
                                    "summary": summary,
                                }
                            )

            # 6d) Resolve in-flight / queued Router-busy triggers to topics (strict per-trigger reply match + anti-stale)
            entry_cols: Set[str] = set()
            if "entries" in tables:
                entry_cols = {r[1] for r in conn.execute("PRAGMA table_info(entries)")}

            if router_busy_candidates:
                entry_topic_cache: Dict[str, str] = {}
                thread_topic_cache: Dict[str, str] = {}

                def _lookup_entry_topic(eid_key: str, _depth: int = 0) -> str:
                    if not eid_key or _depth > 3 or "entries" not in tables or "id" not in entry_cols:
                        return ""
                    if eid_key in entry_topic_cache:
                        return entry_topic_cache[eid_key]
                    et_col = "topic" if "topic" in entry_cols else "''"
                    ed_col = "data" if "data" in entry_cols else "''"
                    row_e = conn.execute(
                        f"SELECT {et_col}, {ed_col} FROM entries WHERE id = ? LIMIT 1",
                        (eid_key,),
                    ).fetchone()
                    resolved_t = ""
                    parent_eid = ""
                    if row_e:
                        resolved_t = str(row_e[0] or "").strip()
                        if not resolved_t and row_e[1]:
                            ed = _safe_json_loads(row_e[1], {})
                            if isinstance(ed, dict):
                                resolved_t = str(ed.get("topic") or "").strip()
                                if not resolved_t:
                                    re_sub = ed.get("re")
                                    if isinstance(re_sub, dict):
                                        parent_eid = str(re_sub.get("entry") or "").strip()
                    if not resolved_t and parent_eid and parent_eid != eid_key:
                        entry_topic_cache[eid_key] = ""
                        resolved_t = _lookup_entry_topic(parent_eid, _depth + 1)
                    entry_topic_cache[eid_key] = resolved_t
                    return resolved_t

                def _lookup_thread_latest_topic(thr_key: str) -> str:
                    if (
                        not thr_key
                        or thr_key == "chat:main"
                        or "entries" not in tables
                        or "topic" not in entry_cols
                        or "thread" not in entry_cols
                    ):
                        return ""
                    if thr_key in thread_topic_cache:
                        return thread_topic_cache[thr_key]
                    ord_c = "n" if "n" in entry_cols else "at"
                    row_t = conn.execute(
                        f"SELECT topic FROM entries "
                        f"WHERE thread = ? AND topic IS NOT NULL AND topic != '' "
                        f"ORDER BY {ord_c} DESC LIMIT 1",
                        (thr_key,),
                    ).fetchone()
                    resolved_t = str(row_t[0] or "").strip() if row_t else ""
                    thread_topic_cache[thr_key] = resolved_t
                    return resolved_t

                # Pre-fetch Collie replies strictly after the minimum deliver_after / target-entry watermark
                da_watermarks: List[int] = []
                for c in router_busy_candidates:
                    if c.get("kind") != "active_turn":
                        continue
                    c_da = c.get("deliver_after_n")
                    if isinstance(c_da, int) and c_da > 0:
                        da_watermarks.append(c_da)
                    else:
                        c_eid = str(c.get("entry") or "").strip() or (
                            str(c.get("ref") or "").strip()
                            if _ENTRY_REF_RE.fullmatch(str(c.get("ref") or "").strip())
                            else ""
                        )
                        c_en = _entry_id_num(c_eid)
                        if c_en > 0:
                            da_watermarks.append(c_en)

                # Tuple: (r_n, r_topic, re_eid, re_worker, re_who, r_trigger)
                collie_replies_after: List[Tuple[int, str, str, str, str, str]] = []
                if da_watermarks and "entries" in tables and {"n", "data"}.issubset(entry_cols):
                    min_da = min(da_watermarks)
                    et_col = "topic" if "topic" in entry_cols else "''"
                    for r_n, r_topic, r_data in conn.execute(
                        f"SELECT n, {et_col}, data FROM entries WHERE n > ? ORDER BY n ASC LIMIT 200",
                        (min_da,),
                    ):
                        rd = _safe_json_loads(r_data, {})
                        if not isinstance(rd, dict):
                            continue
                        if str(rd.get("role") or "").strip().lower() != "collie":
                            continue
                        if rd.get("in_place"):
                            continue
                        tone = str(rd.get("tone") or rd.get("kind") or "").strip().lower()
                        if tone in ("peer-note", "quota-switch"):
                            continue
                        rt = str(r_topic or rd.get("topic") or "").strip()
                        re_obj = rd.get("re")
                        if isinstance(re_obj, dict):
                            re_eid = str(re_obj.get("entry") or "").strip()
                            re_worker = str(re_obj.get("worker") or "").strip()
                            re_who = str(re_obj.get("who") or "").strip()
                        else:
                            re_eid, re_worker, re_who = "", "", ""
                        r_trig = str(rd.get("trigger") or rd.get("trigger_id") or "").strip()
                        collie_replies_after.append((int(r_n or 0), rt, re_eid, re_worker, re_who, r_trig))

                for cand in router_busy_candidates:
                    tname = str(cand.get("topic") or "").strip()
                    cand_entry = str(cand.get("entry") or "").strip()
                    cand_ref = str(cand.get("ref") or "").strip()
                    cand_thread = str(cand.get("thread") or "").strip()
                    if not tname and cand_entry:
                        tname = _lookup_entry_topic(cand_entry)
                    if not tname and cand_ref:
                        tname = worker_to_topic.get(cand_ref, "") or timer_to_topic.get(cand_ref, "")
                        if not tname and _ENTRY_REF_RE.fullmatch(cand_ref):
                            tname = _lookup_entry_topic(cand_ref)
                    if not tname and cand_thread and str(cand.get("source") or "").strip().lower() != "system":
                        # Only fall back to thread's latest topic for dedicated non-main threads.
                        # NEVER fall back to an arbitrary latest topic on `chat:main`, which would
                        # hijack unrelated finished topics into `running` on untopicked triggers.
                        if cand_thread != "chat:main":
                            tname = _lookup_thread_latest_topic(cand_thread)
                    if not tname:
                        continue

                    if cand.get("kind") == "active_turn":
                        tid_s = str(cand.get("id") or "").strip()
                        cand_source = str(cand.get("source") or "").strip().lower()
                        target_eid = cand_entry or (cand_ref if _ENTRY_REF_RE.fullmatch(cand_ref) else "")
                        raw_da = cand.get("deliver_after_n")
                        da_n = int(raw_da) if isinstance(raw_da, int) and raw_da > 0 else _entry_id_num(target_eid)
                        if da_n > 0 and collie_replies_after:
                            already_replied = False
                            for r_n, r_topic, re_eid, re_worker, re_who, r_trig in collie_replies_after:
                                if r_n <= da_n:
                                    continue
                                if tid_s and r_trig and r_trig == tid_s:
                                    already_replied = True
                                    break
                                if target_eid:
                                    # Mid-turn follow-ups on the same topic MUST only clear when an explicit
                                    # reply targets target_eid (or worker ref for worker triggers without re.entry).
                                    if re_eid:
                                        if re_eid == target_eid:
                                            already_replied = True
                                            break
                                    elif cand_source == "worker" and cand_ref and re_worker == cand_ref:
                                        already_replied = True
                                        break
                                else:
                                    if cand_source == "worker" and cand_ref:
                                        if re_worker == cand_ref or (
                                            not re_eid and not re_worker and re_who != "定时" and r_topic == tname
                                        ):
                                            already_replied = True
                                            break
                                    elif not re_eid and r_topic == tname:
                                        already_replied = True
                                        break
                            if already_replied:
                                continue

                    at_ts_val = float(cand.get("at_ts") or now)
                    prev_rb = router_busy_by_topic.get(tname)
                    if prev_rb is None or at_ts_val < float(prev_rb.get("at_ts") or now):
                        router_busy_by_topic[tname] = {
                            "trigger_id": str(cand.get("id") or ""),
                            "kind": str(cand.get("kind") or "active_turn"),
                            "source": str(cand.get("source") or ""),
                            "entry_id": cand_entry,
                            "at_ts": at_ts_val,
                            "cue": ROUTER_BUSY_CUE,
                        }
                    if cand_entry and tname not in latest_entry_id_by_topic:
                        latest_entry_id_by_topic[tname] = cand_entry

            # 6e) Guarantee unstarved per-topic latest_entry_id & recent_events coverage for ALL tracked
            # topics (active 24h, unread, pinned_topics, open pending cards, open tasks, active-dep pinned,
            # timers, workers, router_busy) without any 24h cutoff or shared LIMIT starvation.
            if "entries" in tables and {"id", "at", "data", "topic"}.issubset(entry_cols):
                ord_col = "n" if "n" in entry_cols else "at"
                tracked_topics: Set[str] = set(recent_topics_meta.keys())
                tracked_topics.update(recent_main_topics)
                tracked_topics.update(unread_topics)
                tracked_topics.update(pinned_matched_topics)
                tracked_topics.update(pending_cards_by_topic.keys())
                tracked_topics.update(timers_by_topic.keys())
                tracked_topics.update(router_busy_by_topic.keys())
                for w in raw_workers:
                    if w["topic"] and (w["state"] == "flying" or w["_created_ts"] >= cutoff_ts):
                        tracked_topics.add(w["topic"])
                for (t24_val,) in conn.execute(
                    "SELECT DISTINCT topic FROM entries "
                    "WHERE at >= ? AND topic IS NOT NULL AND topic != ''",
                    (unarchived_cutoff,),
                ):
                    t24 = str(t24_val or "").strip()
                    if t24:
                        tracked_topics.add(t24)
                for task in open_tasks:
                    matched_t = _match_task_to_topic(task, tracked_topics, worker_to_topic, timer_to_topic)
                    if matched_t:
                        tracked_topics.add(matched_t)

                missing_tracked_topics = sorted(
                    t
                    for t in tracked_topics
                    if t and (t not in latest_entry_id_by_topic or t not in recent_events_by_topic)
                )
                if missing_tracked_topics:
                    per_topic_limit = 16
                    use_window_fn = sqlite3.sqlite_version_info >= (3, 25, 0)

                    def _absorb_topic_entry_row(eid_v: Any, at_v: Any, topic_v: Any, data_v: Any) -> None:
                        tname_s = str(topic_v or "").strip()
                        if not tname_s:
                            return
                        eid_str = str(eid_v or "")
                        if eid_str and tname_s not in latest_entry_id_by_topic:
                            latest_entry_id_by_topic[tname_s] = eid_str
                        ev_list = recent_events_by_topic.get(tname_s)
                        if ev_list is not None and len(ev_list) >= 3:
                            return
                        d_obj = _safe_json_loads(data_v, {})
                        if not isinstance(d_obj, dict):
                            return
                        role_s = str(d_obj.get("role") or "").strip().lower()
                        if role_s not in ("event", "collie", "user"):
                            return
                        ets_val = _parse_iso_ts(d_obj.get("at")) or float(at_v or now)
                        raw_entry_txt = str(d_obj.get("text") or "")
                        if raw_entry_txt and _ENTRY_DEP_CUE_RE.search(raw_entry_txt):
                            dep_bucket_lines = entry_dep_lines_by_topic.setdefault(tname_s, [])
                            if len(dep_bucket_lines) < 24:
                                for raw_ln in raw_entry_txt.splitlines():
                                    if len(dep_bucket_lines) >= 24:
                                        break
                                    if _ENTRY_DEP_CUE_RE.search(raw_ln):
                                        cleaned_ln = redact_text(raw_ln, max_len=140)
                                        if cleaned_ln and cleaned_ln not in dep_bucket_lines:
                                            dep_bucket_lines.append(cleaned_ln)
                        summary_s = _first_meaningful_line(raw_entry_txt, max_len=120)
                        if summary_s:
                            target_evs = recent_events_by_topic.setdefault(tname_s, [])
                            if len(target_evs) < 3:
                                target_evs.append(
                                    {
                                        "entry_id": eid_str,
                                        "role": role_s,
                                        "at": _format_iso_local(ets_val),
                                        "age_sec": max(0, int(now - ets_val)),
                                        "summary": redact_text(summary_s, max_len=110),
                                    }
                                )

                    if use_window_fn:
                        chunk_size = 400
                        for start in range(0, len(missing_tracked_topics), chunk_size):
                            chunk = missing_tracked_topics[start : start + chunk_size]
                            placeholders = ",".join("?" for _ in chunk)
                            for eid, at_sec, topic_val, data_s in conn.execute(
                                f"SELECT id, at, topic, data FROM ("
                                f"  SELECT id, at, topic, data, "
                                f"         ROW_NUMBER() OVER (PARTITION BY topic ORDER BY {ord_col} DESC, id DESC) AS rn "
                                f"  FROM entries "
                                f"  WHERE topic IS NOT NULL AND topic IN ({placeholders})"
                                f") sub WHERE rn <= ? ORDER BY topic, rn ASC",
                                [*chunk, per_topic_limit],
                            ):
                                _absorb_topic_entry_row(eid, at_sec, topic_val, data_s)
                    else:
                        for tname_q in missing_tracked_topics:
                            for eid, at_sec, topic_val, data_s in conn.execute(
                                f"SELECT id, at, topic, data FROM entries "
                                f"WHERE topic IS NOT NULL AND topic = ? "
                                f"ORDER BY {ord_col} DESC, id DESC LIMIT ?",
                                (tname_q, per_topic_limit),
                            ):
                                _absorb_topic_entry_row(eid, at_sec, topic_val, data_s)
        except (sqlite3.Error, OSError):
            db_degraded = True
        finally:
            try:
                conn.close()
            except Exception:
                pass

    # 7) Assemble universe of candidate topics (tasks/*.md already scanned upfront)
    known_topics: Set[str] = set(recent_topics_meta.keys())
    known_topics.update(pending_cards_by_topic.keys())
    known_topics.update(timers_by_topic.keys())
    known_topics.update(router_busy_by_topic.keys())
    known_topics.update(unread_topics)
    known_topics.update(pinned_matched_topics)
    for w in raw_workers:
        if w["topic"] and (w["state"] == "flying" or w["_created_ts"] >= cutoff_ts):
            known_topics.add(w["topic"])

    task_by_topic: Dict[str, Dict[str, Any]] = {}
    for task in open_tasks:
        matched_topic = _match_task_to_topic(task, known_topics, worker_to_topic, timer_to_topic)
        known_topics.add(matched_topic)
        # If multiple task files somehow map to the same topic, keep the more recently modified one
        prev = task_by_topic.get(matched_topic)
        if prev is None or task["mtime"] >= prev["mtime"]:
            task_by_topic[matched_topic] = task

    # Build worker groupings per topic (flying + recent finished/lost for topic notebooks)
    flying_workers_by_topic: Dict[str, List[Dict[str, Any]]] = {}
    recent_workers_by_topic: Dict[str, List[Dict[str, Any]]] = {}
    latest_worker_ts_by_topic: Dict[str, float] = {}
    for w in raw_workers:
        wt = w["topic"]
        if not wt:
            continue
        w_ts = max(float(w.get("_created_ts") or 0.0), float(w.get("_end_ts") or 0.0))
        if w_ts > latest_worker_ts_by_topic.get(wt, 0.0):
            latest_worker_ts_by_topic[wt] = w_ts
        if w["state"] == "flying":
            flying_workers_by_topic.setdefault(wt, []).append(w)
        if w["state"] == "flying" or w_ts >= cutoff_ts:
            recent_workers_by_topic.setdefault(wt, []).append(w)

    _w_ord = {"flying": 0, "lost": 1, "home": 2}
    for wt_list in recent_workers_by_topic.values():
        wt_list.sort(
            key=lambda w: (_w_ord.get(w["state"], 9), -float(w.get("_created_ts") or 0.0), w["name"])
        )

    # Build topic structures
    topics_map: Dict[str, Dict[str, Any]] = {}
    for tname in sorted(known_topics):
        t_cards = pending_cards_by_topic.get(tname, [])
        t_flying = flying_workers_by_topic.get(tname, [])
        t_router_busy = router_busy_by_topic.get(tname)
        t_timers = sorted(
            timers_by_topic.get(tname, []),
            key=lambda x: (x.get("countdown_sec", 0), x.get("id", "")),
        )
        task = task_by_topic.get(tname)

        task_progress: Optional[Dict[str, Any]] = None
        if task is not None:
            task_progress = {
                "done": int(task["done"]),
                "in_progress": int(task["in_progress"]),
                "todo": int(task["todo"]),
                "slug": str(task["slug"]),
            }

        last_at = float(recent_topics_meta.get(tname, {}).get("last_at", 0.0))
        if task is not None:
            last_at = max(last_at, float(task["mtime"]))
        if tname in latest_worker_ts_by_topic:
            last_at = max(last_at, latest_worker_ts_by_topic[tname])
        for w in t_flying:
            last_at = max(last_at, float(w["_created_ts"]))
        if t_router_busy is not None:
            last_at = max(last_at, float(t_router_busy.get("at_ts") or 0.0))

        router_busy_sec = (
            max(0, int(now - float(t_router_busy.get("at_ts") or now)))
            if t_router_busy is not None
            else 0
        )
        topics_map[tname] = {
            "id": f"topic:{tname}",
            "title": tname,
            "topic": tname,
            "state": "done",
            "bucket": "archived",
            "waiting_reason": "",
            "router_busy": t_router_busy is not None,
            "router_busy_cue": str(t_router_busy.get("cue") or ROUTER_BUSY_CUE) if t_router_busy is not None else "",
            "router_busy_since_sec": router_busy_sec,
            "router_busy_elapsed_sec": router_busy_sec,
            "depends_on": [],
            "depended_by": [],
            "blocks": [],
            "_depends_on_names": [],
            "_blocks_names": [],
            "pending_cards": t_cards,
            "workers": [
                {
                    "name": w["name"],
                    "kind": w["kind"],
                    "status": w["status"],
                    "state": w["state"],
                    "label": w["label"],
                    "machine": w["machine"],
                    "machine_label": w["machine_label"],
                    "elapsed_sec": w["elapsed_sec"],
                    "heartbeat_age_sec": w["heartbeat_age_sec"],
                    "phase_snippet": w["phase_snippet"],
                }
                for w in t_flying
            ],
            "timers": [
                {
                    "id": tm["id"],
                    "next_run": tm["next_run"],
                    "text": tm["text"],
                    "spec": tm["spec"],
                    "countdown_sec": tm["countdown_sec"],
                }
                for tm in t_timers
            ],
            "task_progress": task_progress,
            "_flying_workers": t_flying,
            "_router_busy": t_router_busy,
            "_task": task,
            "_last_at": last_at,
        }

    # 8) Extract topic dependency graph (`depends_on` / `depended_by` / `blocks`)
    edge_reasons = _extract_dependency_edges(topics_map, task_by_topic, entry_dep_lines_by_topic)

    # 9) 4-State Topic State Machine (strict priority: requires_action > running > waiting > done)
    # First pass classifies requires_action, running, and direct waiting signals.
    for tname, tobj in topics_map.items():
        if tobj["pending_cards"]:
            tobj["state"] = "requires_action"
            tobj["waiting_reason"] = ""
            continue

        if tobj["_flying_workers"] or tobj["_router_busy"]:
            tobj["state"] = "running"
            tobj["waiting_reason"] = ""
            continue

        # Check waiting signals: enabled timers, open task file with next/todo/wait-cues, or dependencies
        reasons: List[str] = []
        task = tobj.get("_task")
        if task is not None:
            next_txt = redact_text(task.get("next_text") or "", max_len=140)
            has_open_next = bool(next_txt) and not _DONE_NEXT_RE.match(next_txt)
            has_open_items = (task["todo"] > 0) or (task["in_progress"] > 0)
            has_wait_cue = bool(_WAIT_HINT_RE.search(next_txt)) or any(
                _WAIT_HINT_RE.search(item) for item in (task.get("todo_items") or [])
            )
            if has_open_next:
                reasons.append(next_txt)
            elif has_open_items:
                first_item = (task.get("in_prog_items") or task.get("todo_items") or [""])[0]
                reasons.append(redact_text(first_item, max_len=140) or f"仍有 {task['todo'] + task['in_progress']} 项待完成")
            elif has_wait_cue:
                reasons.append("任务处于等待/挂起状态")

        if tobj["timers"]:
            t0 = tobj["timers"][0]
            spec_part = t0.get("spec") or t0.get("next_run") or "定时"
            tm_reason = f"定时挂起 ({t0['id']} · {spec_part}): {t0['text']}" if t0.get("text") else f"定时挂起 ({t0['id']} · {spec_part})"
            if not reasons:
                reasons.append(redact_text(tm_reason, max_len=140))

        if reasons:
            tobj["state"] = "waiting"
            tobj["waiting_reason"] = reasons[0]
        else:
            tobj["state"] = "done"
            tobj["waiting_reason"] = ""

    # Second pass: if a `done` topic explicitly depends on a non-done upstream topic, promote to `waiting`
    for tname, tobj in topics_map.items():
        if tobj["state"] != "done":
            continue
        unresolved = [
            dep for dep in tobj["_depends_on_names"]
            if dep in topics_map and topics_map[dep]["state"] != "done"
        ]
        if unresolved:
            tobj["state"] = "waiting"
            tobj["waiting_reason"] = redact_text(
                f"等待前置话题完成: {', '.join(unresolved)}", max_len=140
            )

    # 10) Assign 3-Chamber bucket using the 3-Rule Anti-Miss Retention Policy:
    #     pending (待拍板) | running (工作中) | done_unarchived (已完成·未归档) | archived (已归档)
    #
    #     Rule 1 — Active Dependency Pin:
    #       Any done/waiting topic depended on by an active (`pending` or `running`) topic MUST stay
    #       in `done_unarchived` regardless of age, `last_read_entry_id`, or `tasks/done/*.md`.
    #     Rule 3 — Explicit Closure Instant Archive:
    #       If a done/waiting topic has a matching `memory/tasks/done/*.md` (`mtime + 300s >= last_at`)
    #       AND is NOT pinned by Rule 1 AND NOT explicitly pinned in `pinned_topics`, immediately
    #       classify it as `archived`.
    #     Rule 2 — 12-Hour Cooldown Window + Unread Highlight:
    #       Never auto-archive solely because global `last_read_entry_id` advanced past the topic.
    #       Keep in `done_unarchived` if pinned (`pinned_topics`), pinned by active dep (Rule 1),
    #       unread (`unread == True`), has an active one-shot timer (`in`/`at`), has an active
    #       non-parked open `tasks/*.md`, OR had `chat:main` activity within the last 12 hours
    #       (`DONE_COOLDOWN_WINDOW_SEC`).
    active_topic_names: Set[str] = {
        tname
        for tname, tobj in topics_map.items()
        if tobj["state"] in ("requires_action", "running")
    }
    for tname, tobj in topics_map.items():
        is_pinned = _is_topic_pinned(tname, pinned_topic_keys)
        is_unread = tname in unread_topics
        tobj["pinned"] = is_pinned
        tobj["unread"] = is_unread

        st = tobj["state"]
        if st == "requires_action":
            tobj["pinned_by_active_dep"] = False
            tobj["bucket"] = "pending"
            continue
        if st == "running":
            tobj["pinned_by_active_dep"] = False
            tobj["bucket"] = "running"
            continue

        # Rule 1: Active dependency pin (upstream of any currently active pending/running topic)
        is_pinned_by_active_dep = any(
            dep in active_topic_names for dep in tobj.get("_blocks_names", [])
        )
        tobj["pinned_by_active_dep"] = is_pinned_by_active_dep

        if is_pinned_by_active_dep or is_pinned:
            tobj["bucket"] = "done_unarchived"
            continue

        # Rule 3: Explicit closure instant archive via `memory/tasks/done/*.md`
        last_at = float(tobj.get("_last_at") or 0.0)
        done_md_mtime = done_topics_mtime.get(_norm_topic(tname), 0.0)
        explicitly_archived = done_md_mtime > 0.0 and (done_md_mtime + 300.0 >= last_at)
        if explicitly_archived:
            tobj["bucket"] = "archived"
            continue

        # Rule 2: 12-hour cooldown window + active retention signals
        if has_thread_col:
            in_recent_main_window = tname in recent_main_topics
            main_last_ts = float(recent_main_last_at.get(tname, 0.0))
        else:
            in_recent_main_window = tname in recent_topics_meta
            main_last_ts = float(recent_topics_meta.get(tname, {}).get("last_at", 0.0))

        has_waiting_timer = tname in waiting_timer_topics
        task_doc = tobj.get("_task")
        has_active_task_progress = False
        if task_doc is not None and in_recent_main_window:
            has_open_cb = (int(task_doc.get("in_progress") or 0) + int(task_doc.get("todo") or 0)) > 0
            next_raw = str(task_doc.get("next_text") or "")
            is_parked = (
                int(task_doc.get("in_progress") or 0) == 0
                and bool(_PARKED_TASK_HINT_RE.search(next_raw))
            )
            if has_open_cb and not is_parked:
                has_active_task_progress = True

        within_12h_cooldown = (
            main_last_ts > 0.0
            and (now - main_last_ts) <= DONE_COOLDOWN_WINDOW_SEC
        )

        if is_unread or has_waiting_timer or has_active_task_progress or within_12h_cooldown:
            tobj["bucket"] = "done_unarchived"
        else:
            tobj["bucket"] = "archived"

    # 10b) Materialize structured bidirectional dependency fields with final topic buckets & redacted reasons
    for tname, tobj in topics_map.items():
        tobj["depends_on"] = [
            {
                "topic": pre,
                "bucket": topics_map[pre]["bucket"],
                "reason": redact_text(edge_reasons.get((tname, pre), ""), max_len=120),
            }
            for pre in sorted(tobj["_depends_on_names"])
            if pre in topics_map
        ]
        tobj["depended_by"] = [
            {
                "topic": dep,
                "bucket": topics_map[dep]["bucket"],
                "reason": redact_text(edge_reasons.get((dep, tname), ""), max_len=120),
            }
            for dep in sorted(tobj["_blocks_names"])
            if dep in topics_map
        ]
        tobj["blocks"] = [entry["topic"] for entry in tobj["depended_by"]]

    # Sort topics: pending (待拍板) -> running (工作中) -> done_unarchived (未归档已完成) -> archived (已归档)
    bucket_order = {"pending": 0, "running": 1, "done_unarchived": 2, "archived": 3}
    state_order = {"requires_action": 0, "running": 1, "waiting": 2, "done": 3}
    sorted_topics_internal = sorted(
        topics_map.values(),
        key=lambda x: (
            bucket_order.get(x["bucket"], 9),
            state_order.get(x["state"], 9),
            -float(x.get("_last_at", 0.0)),
            x["topic"],
        ),
    )

    topics_out: List[Dict[str, Any]] = []
    counts = {
        # Legacy 4-state counts (strictly matches `by_state[state]`)
        "requires_action": 0,
        "running": 0,
        "waiting": 0,
        "done": 0,
        # 3-chamber connected tank + archive counts
        "pending": 0,
        "done_unarchived": 0,
        "archived": 0,
        # Auxiliary telemetry counts
        "workers_flying": 0,
        "timers_active": len(active_timers),
    }
    for tobj in sorted_topics_internal:
        st = tobj["state"]
        bkt = tobj["bucket"]
        tname = tobj["topic"]
        counts[st] = counts.get(st, 0) + 1
        if bkt in ("pending", "done_unarchived", "archived"):
            counts[bkt] = counts.get(bkt, 0) + 1
        last_at_val = float(tobj.get("_last_at") or 0.0)

        # Assemble strictly read-only 「话题本」 (Topic Notebook) payload
        task_doc = tobj.get("_task")
        done_brief = done_tasks_brief.get(_norm_topic(tname)) if task_doc is None else None
        nb_slug = ""
        nb_goal = ""
        nb_next = ""
        nb_checklist: List[Dict[str, str]] = []
        if task_doc is not None:
            nb_slug = str(task_doc.get("slug") or "")
            nb_goal = redact_text(task_doc.get("goal") or "", max_len=180)
            nb_next = redact_text(task_doc.get("next_text") or "", max_len=180)
            raw_cl = list(task_doc.get("checklist") or [])
            # Prioritize open/in-progress items + recent done items, max 8 entries
            open_cl = [x for x in raw_cl if x.get("status") != "done"]
            done_cl = [x for x in raw_cl if x.get("status") == "done"]
            keep_done = max(0, 8 - len(open_cl[:6]))
            nb_checklist = done_cl[-keep_done:] + open_cl[:6] if keep_done > 0 else open_cl[:8]
        elif done_brief is not None:
            nb_slug = str(done_brief.get("slug") or "")
            nb_goal = str(done_brief.get("goal") or "")
            nb_next = str(done_brief.get("next") or "")
            nb_checklist = list(done_brief.get("checklist") or [])[:6]

        t_cards = tobj["pending_cards"]
        pending_summary = str(t_cards[0].get("summary") or "") if t_cards else ""
        pending_entry_id = str(t_cards[0].get("entry_id") or "") if t_cards else ""
        latest_eid = latest_entry_id_by_topic.get(tname) or pending_entry_id

        nb_workers = [
            {
                "name": w["name"],
                "kind": w["kind"],
                "status": w["status"],
                "state": w["state"],
                "label": w["label"],
                "machine": w["machine"],
                "machine_label": w["machine_label"],
                "elapsed_sec": w["elapsed_sec"],
                "heartbeat_age_sec": w["heartbeat_age_sec"],
                "phase_snippet": w["phase_snippet"],
            }
            for w in recent_workers_by_topic.get(tname, [])[:5]
        ]
        nb_events = recent_events_by_topic.get(tname, [])[:3]

        notebook: Dict[str, Any] = {
            "task_slug": nb_slug,
            "goal": nb_goal,
            "next": nb_next,
            "checklist": nb_checklist,
            "pending_summary": pending_summary,
            "pending_entry_id": pending_entry_id,
            "recent_workers": nb_workers,
            "recent_events": nb_events,
            "latest_entry_id": latest_eid,
            "depends_on": list(tobj["depends_on"]),
            "depended_by": list(tobj["depended_by"]),
            "blocks": list(tobj["blocks"]),
        }

        item: Dict[str, Any] = {
            "id": tobj["id"],
            "title": tobj["title"],
            "topic": tname,
            "bucket": bkt,
            "state": st,
            "pinned": bool(tobj.get("pinned")),
            "unread": bool(tobj.get("unread")),
            "pinned_by_active_dep": bool(tobj.get("pinned_by_active_dep")),
            "router_busy": bool(tobj["router_busy"]),
            "router_busy_cue": str(tobj["router_busy_cue"]),
            "router_busy_since_sec": int(tobj["router_busy_since_sec"]),
            "router_busy_elapsed_sec": int(tobj["router_busy_elapsed_sec"]),
            "last_at_ts": int(last_at_val) if last_at_val > 0 else 0,
            "latest_entry_id": latest_eid,
            "waiting_reason": tobj["waiting_reason"],
            "depends_on": tobj["depends_on"],
            "depended_by": tobj["depended_by"],
            "blocks": tobj["blocks"],
            "pending_cards": t_cards,
            "workers": tobj["workers"],
            "timers": tobj["timers"],
            "task_progress": tobj["task_progress"],
            "notebook": notebook,
        }
        topics_out.append(item)

    # Build top-level workers list (all flying + recent home/lost bees)
    worker_state_order = {"flying": 0, "lost": 1, "home": 2}
    selected_workers = [
        w for w in raw_workers
        if w["state"] == "flying" or w["_created_ts"] >= recent_worker_cutoff
    ]
    selected_workers.sort(
        key=lambda w: (worker_state_order.get(w["state"], 9), -float(w["_created_ts"]), w["name"])
    )
    selected_workers = selected_workers[:MAX_RECENT_WORKERS]
    workers_out: List[Dict[str, Any]] = []
    for w in selected_workers:
        if w["state"] == "flying":
            counts["workers_flying"] += 1
        workers_out.append(
            {
                "name": w["name"],
                "kind": w["kind"],
                "status": w["status"],
                "state": w["state"],
                "topic": w["topic"],
                "label": w["label"],
                "machine": w["machine"],
                "machine_label": w["machine_label"],
                "model": w["model"],
                "elapsed_sec": w["elapsed_sec"],
                "heartbeat_age_sec": w["heartbeat_age_sec"],
                "phase_snippet": w["phase_snippet"],
            }
        )

    # Deduplicate and sort traces (newest first, max 30)
    seen_trace_ids: Set[str] = set()
    traces_dedup: List[Dict[str, Any]] = []
    for tr in sorted(traces, key=lambda x: (-int(x.get("ts", 0)), str(x.get("id", "")))):
        tid = str(tr.get("id") or "")
        if tid and tid in seen_trace_ids:
            continue
        if tid:
            seen_trace_ids.add(tid)
        traces_dedup.append(tr)
        if len(traces_dedup) >= max_traces:
            break

    # Build v0.9.6 real-time runtime pulse telemetry (running_tasks_count aligns live workers + active Router turns)
    local_tz = _dt.datetime.now().astimezone().tzinfo or _dt.timezone.utc
    local_day_start_ts = (
        _dt.datetime.fromtimestamp(now, tz=local_tz)
        .replace(hour=0, minute=0, second=0, microsecond=0)
        .timestamp()
    )

    flying_all = [w for w in raw_workers if w["state"] == "flying"]
    running_workers_count = len(flying_all)
    router_busy_topics = [
        t
        for t in topics_out
        if t.get("bucket") == "running" and t.get("router_busy")
    ]
    router_busy_count = len(router_busy_topics)
    router_busy_elapsed = [
        int(t.get("router_busy_elapsed_sec") or t.get("router_busy_since_sec") or 0)
        for t in router_busy_topics
    ]
    running_tasks_count = int(counts.get("running", running_workers_count))
    longest_running_sec = max(
        [int(w["elapsed_sec"]) for w in flying_all] + router_busy_elapsed,
        default=0,
    )

    blocked_count = 0
    for w in raw_workers:
        if w["status"] == "blocked" and (
            w["state"] == "flying" or float(w.get("_end_ts") or 0.0) >= recent_worker_cutoff
        ):
            blocked_count += 1
        elif w["state"] == "lost" and float(w.get("_end_ts") or 0.0) >= recent_worker_cutoff:
            blocked_count += 1

    upcoming_timers = [
        tm
        for tm in active_timers
        if tm.get("_next_ts") is not None and float(tm["_next_ts"]) >= now - 60.0
    ]
    upcoming_timers.sort(key=lambda tm: (float(tm["_next_ts"]), str(tm.get("id") or "")))
    next_timer_out: Optional[Dict[str, Any]] = None
    if upcoming_timers:
        nt = upcoming_timers[0]
        next_timer_out = {
            "id": nt["id"],
            "topic": nt["topic"],
            "spec": nt["spec"],
            "next_run": nt["next_run"],
            "next_time_hm": nt["next_time_hm"],
            "countdown_sec": int(nt["countdown_sec"]),
            "text": nt["text"],
        }

    completed_today_count = sum(
        1
        for w in raw_workers
        if w["state"] == "home"
        and w["status"] != "blocked"
        and float(w.get("_end_ts") or 0.0) >= local_day_start_ts
    )

    pulse: Dict[str, Any] = {
        "running_workers_count": running_workers_count,
        "running_tasks_count": running_tasks_count,
        "router_busy_count": router_busy_count,
        "longest_running_sec": longest_running_sec,
        "blocked_count": blocked_count,
        "next_timer": next_timer_out,
        "completed_today_count": completed_today_count,
    }

    snap_out: Dict[str, Any] = {
        "generated_at": _format_iso_local(now),
        "counts": counts,
        "pulse": pulse,
        "topics": topics_out,
        "workers": workers_out,
        "traces": traces_dedup,
        "version": __version__,
    }
    if db_degraded:
        snap_out["degraded"] = True
    return snap_out


def snapshot_fingerprint(snapshot: Dict[str, Any]) -> str:
    """Deterministic fingerprint excluding `generated_at` and ticking ages for SSE change detection."""
    pulse = snapshot.get("pulse") if isinstance(snapshot.get("pulse"), dict) else {}
    next_tm = pulse.get("next_timer") if isinstance(pulse.get("next_timer"), dict) else None
    stable = {
        "counts": snapshot.get("counts"),
        "pulse": {
            "running_workers_count": pulse.get("running_workers_count", 0),
            "running_tasks_count": pulse.get("running_tasks_count", 0),
            "router_busy_count": pulse.get("router_busy_count", 0),
            "blocked_count": pulse.get("blocked_count", 0),
            "completed_today_count": pulse.get("completed_today_count", 0),
            "next_timer_id": next_tm.get("id", "") if next_tm else "",
            "next_timer_next_run": next_tm.get("next_run", "") if next_tm else "",
        },
        "topics": [
            {
                "id": t.get("id"),
                "topic": t.get("topic"),
                "bucket": t.get("bucket"),
                "state": t.get("state"),
                "pinned": bool(t.get("pinned")),
                "unread": bool(t.get("unread")),
                "pinned_by_active_dep": bool(t.get("pinned_by_active_dep")),
                "router_busy": bool(t.get("router_busy")),
                "router_busy_cue": t.get("router_busy_cue") or "",
                "waiting_reason": t.get("waiting_reason"),
                "depends_on": [
                    (d.get("topic"), d.get("bucket"), d.get("reason"))
                    if isinstance(d, dict)
                    else d
                    for d in (t.get("depends_on") or [])
                ],
                "depended_by": [
                    (d.get("topic"), d.get("bucket"), d.get("reason"))
                    if isinstance(d, dict)
                    else d
                    for d in (t.get("depended_by") or [])
                ],
                "blocks": t.get("blocks"),
                "pending_cards": [
                    (c.get("entry_id"), c.get("summary")) for c in (t.get("pending_cards") or [])
                ],
                "workers": [
                    (w.get("name"), w.get("status"), w.get("phase_snippet"))
                    for w in (t.get("workers") or [])
                ],
                "timers": [
                    (tm.get("id"), tm.get("next_run"), tm.get("text"))
                    for tm in (t.get("timers") or [])
                ],
                "task_progress": t.get("task_progress"),
                "notebook_sig": (
                    (t.get("notebook") or {}).get("goal", ""),
                    (t.get("notebook") or {}).get("next", ""),
                    (t.get("notebook") or {}).get("latest_entry_id", ""),
                    len((t.get("notebook") or {}).get("checklist") or []),
                    [
                        (w.get("name"), w.get("status"), w.get("state"))
                        for w in ((t.get("notebook") or {}).get("recent_workers") or [])
                    ],
                ),
            }
            for t in (snapshot.get("topics") or [])
        ],
        "workers": [
            (w.get("name"), w.get("status"), w.get("state"), w.get("phase_snippet"))
            for w in (snapshot.get("workers") or [])
        ],
        "traces": [
            (tr.get("id"), tr.get("summary")) for tr in (snapshot.get("traces") or [])[:10]
        ],
    }
    return json.dumps(stable, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def main() -> int:
    snap = collect_snapshot()
    print(json.dumps(snap, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

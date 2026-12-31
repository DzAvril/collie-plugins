#!/usr/bin/env python3
"""Durable Managed Team Swarm store with native `swarm_board` compatibility.

Directory layout (100% compatible with Antigravity built-in `swarm_board`):
  <managed_root>/brain/v1/collie/managed/<slug>/.system_generated/swarm/
    ├── meta.json      # Managed Swarm control-plane metadata
    ├── members.json   # Native swarm_board roster + managed extension fields
    ├── board.jsonl    # Native swarm_board append-only message log
    └── plan.json      # Native swarm_board goal/tasks/threads (drives Hive & Overview)

Safety & concurrency invariants:
- Per-slug re-entrant lock prevents concurrent seq races or partial writes.
- All JSON files use atomic `tmp + os.replace` writes.
- Strict slug and member-name regex validation plus realpath containment.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import secrets
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from prompts import DEFAULT_TEMPLATE_ID, get_template

MANAGED_ID_PREFIX = "v1/collie/managed/"
MANAGED_AGENT_CONV_PREFIX = "v1/collie/managed-agent/"

SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{1,63}$")
MEMBER_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,23}$")
AGENT_KIND_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")
MACHINE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
EXTERNAL_SENDER = "collie-router"
EXTERNAL_SENDER_ALIASES = frozenset({"collie-router", "collie_router", "router", "human"})
RESERVED_MEMBER_NAMES = frozenset({"all", "human", "system", "everyone", "router", "collie-router", "collie_router"})
ALLOWED_ROLES = frozenset({"coordinator", "worker", "verifier", "researcher"})
BUILTIN_KINDS = ("claude", "codex", "antigravity")
RESERVED_KINDS = frozenset({"shell", "collie", "dream", "default", "none", "all"})
ALLOWED_KINDS = frozenset(BUILTIN_KINDS)  # Backwards-compatible alias for built-in engines


def is_external_sender(agent: str) -> bool:
    return str(agent or "").strip().lower() in EXTERNAL_SENDER_ALIASES


def normalize_board_sender(agent: str) -> str:
    clean = str(agent or "").strip().lower()
    if not clean or clean in EXTERNAL_SENDER_ALIASES:
        return EXTERNAL_SENDER
    return clean


def derive_ui_token(api_token: str) -> str:
    """Derive a per-instance browser UI CSRF/session token from the admin API token."""
    key = str(api_token or "").encode("utf-8")
    if not key:
        return ""
    mac = hmac.new(key, b"agy-swarm-viewer:ui-session:v1", hashlib.sha256).hexdigest()[:32]
    return f"swu.{mac}"


MEMBER_UID_RE = re.compile(r"^[0-9a-f]{8,64}$", re.IGNORECASE)


def derive_member_token(api_token: str, slug: str, member: str, member_uid: str) -> str:
    """Derive a scoped credential bound strictly to `(slug, member, member_uid)`."""
    key = str(api_token or "").encode("utf-8")
    clean_slug = validate_slug(slug)
    clean_member = validate_member_name(member, allow_coordinator=True)
    clean_uid = str(member_uid or "").strip().lower()
    if not clean_uid or not MEMBER_UID_RE.match(clean_uid):
        raise ValueError("valid member_uid is required to derive a member token")
    if not key:
        return ""
    msg = f"agy-swarm-viewer:member:v2:{clean_slug}:{clean_member}:{clean_uid}".encode("utf-8")
    mac = hmac.new(key, msg, hashlib.sha256).hexdigest()[:32]
    return f"swm.{clean_slug}.{clean_member}.{clean_uid}.{mac}"


def verify_member_token(api_token: str, token: str) -> Optional[Tuple[str, str, str]]:
    """Verify a scoped member token and return `(slug, member, member_uid)` if valid, else None."""
    raw = str(token or "").strip()
    if not api_token or not raw.startswith("swm."):
        return None
    parts = raw.split(".")
    if len(parts) != 5:
        return None
    _, slug, member, member_uid, _sig = parts
    try:
        expected = derive_member_token(api_token, slug, member, member_uid)
    except ValueError:
        return None
    if expected and hmac.compare_digest(raw, expected):
        return (slug, member, member_uid.lower())
    return None


def normalize_machine(raw: str) -> str:
    """Validate and normalize a target Collie machine identifier.

    Preserves the semantic distinction between:
    - ''       (unspecified -> inherit Hub default WorkerMachine)
    - 'hub'    (explicitly pin to local Hub; 'local' normalizes to 'hub')
    - 'auto'   (Collie automatic placement)
    - '<name>' (explicit remote machine ID or name)
    """
    s = str(raw or "").strip()
    if not s:
        return ""
    low = s.lower()
    if low in ("hub", "local"):
        return "hub"
    if low == "auto":
        return "auto"
    if not MACHINE_RE.match(s):
        raise ValueError(f"invalid machine name {s!r} (must match ^[A-Za-z0-9][A-Za-z0-9._-]{{0,63}}$)")
    return s


def is_remote_machine(machine: str) -> bool:
    s = str(machine or "").strip().lower()
    return bool(s and s not in ("hub", "local"))


def validate_agent_kind(raw: str, *, default: str = "claude") -> str:
    """Validate built-in or Collie bridge plugin agent kind (matches Collie pluginIDRe)."""
    clean = str(raw or "").strip().lower() or default
    if not AGENT_KIND_RE.match(clean) or clean in RESERVED_KINDS:
        raise ValueError(
            f"unsupported agent kind {clean!r} (must match ^[a-z0-9][a-z0-9_-]{{0,31}}$ and not be reserved)"
        )
    return clean


def discover_available_agent_kinds(collie_dir: Optional[Path] = None) -> List[Dict[str, str]]:
    """Return built-in agent kinds plus locally installed Collie bridge plugins (read-only)."""
    items: List[Dict[str, str]] = [
        {"id": k, "label": k, "source": "builtin"} for k in BUILTIN_KINDS
    ]
    seen = set(BUILTIN_KINDS)
    cdir = collie_dir or Path(
        os.environ.get("COLLIE_HOME") or os.environ.get("COLLIE_DIR") or str(Path.home() / ".collie")
    ).expanduser()
    plugins_dir = cdir / "plugins"
    if plugins_dir.is_dir():
        try:
            entries = sorted(os.listdir(plugins_dir))
        except OSError:
            entries = []
        for entry in entries:
            mf_path = plugins_dir / entry / "plugin.json"
            if not mf_path.is_file():
                continue
            mf = _read_json(mf_path)
            if not mf or str(mf.get("kind") or "").strip().lower() != "bridge":
                continue
            raw_id = str(mf.get("id") or entry).strip().lower()
            try:
                kid = validate_agent_kind(raw_id, default="")
            except ValueError:
                continue
            if kid in seen:
                continue
            seen.add(kid)
            name = str(mf.get("name") or "").strip()
            label = f"{kid} ({name})" if name and name.lower() != kid else kid
            items.append({"id": kid, "label": label, "source": "bridge"})
    return items

MAX_TITLE_CHARS = 80
MAX_GOAL_CHARS = 2000
MAX_BRIEF_CHARS = 2000
MAX_POST_CHARS = 16000


def default_managed_root(croot: Optional[Path] = None) -> Path:
    override = os.environ.get("AGY_SWARM_MANAGED_DIR", "").strip()
    if override:
        return Path(override).expanduser().resolve()
    if croot is not None:
        return (croot / "agy-swarm-viewer" / "managed").expanduser().resolve()
    raw = os.environ.get("COLLIE_HOME") or os.environ.get("COLLIE_DIR") or str(Path.home() / ".collie")
    return (Path(raw).expanduser() / "agy-swarm-viewer" / "managed").resolve()


def is_managed_id(conv_id: str) -> bool:
    return isinstance(conv_id, str) and conv_id.startswith(MANAGED_ID_PREFIX)


def managed_conv_id(slug: str) -> str:
    return f"{MANAGED_ID_PREFIX}{slug}"


def extract_managed_slug(raw_id_or_slug: str) -> str:
    s = str(raw_id_or_slug or "").strip()
    if s.startswith(MANAGED_ID_PREFIX):
        s = s[len(MANAGED_ID_PREFIX) :]
    return s.strip("/")


def validate_slug(slug: str) -> str:
    clean = extract_managed_slug(slug)
    if not clean or ".." in clean or not SLUG_RE.match(clean):
        raise ValueError(f"invalid swarm slug: {slug!r}")
    return clean


def validate_member_name(name: str, *, allow_coordinator: bool = True) -> str:
    clean = str(name or "").strip().lower()
    if not clean or not MEMBER_NAME_RE.match(clean):
        raise ValueError("invalid agent name (must match ^[a-z0-9][a-z0-9_-]{0,23}$)")
    if clean in RESERVED_MEMBER_NAMES:
        raise ValueError(f"agent name {clean!r} is reserved")
    if not allow_coordinator and clean == "coordinator":
        raise ValueError("agent name 'coordinator' is reserved for the coordinator")
    return clean


def _fmt_time(ts: Optional[float] = None) -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(ts if ts is not None else time.time()))


def _truncate(text: str, limit: int) -> str:
    s = str(text or "").strip()
    if len(s) <= limit:
        return s
    return s[: limit - 1].rstrip() + "…"


def _first_line(text: str, limit: int = 64) -> str:
    for line in str(text or "").splitlines():
        s = line.strip()
        if s:
            return _truncate(s, limit)
    return ""


def _atomic_write_json(path: Path, payload: Dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    raw = (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    tmp = path.with_name(f".{path.name}.tmp.{os.getpid()}.{secrets.token_hex(4)}")
    tmp.write_bytes(raw)
    os.replace(tmp, path)


def _read_json(path: Path) -> Optional[Dict[str, Any]]:
    if not path.is_file():
        return None
    try:
        obj = json.loads(path.read_text(encoding="utf-8", errors="replace"))
        return obj if isinstance(obj, dict) else None
    except (OSError, ValueError):
        return None


def _collie_worker_name(slug: str, member_name: str) -> str:
    short = slug.replace("_", "-")
    if short.startswith("sw-"):
        short = short[3:]
    short = short[-10:] if len(short) > 10 else short
    return f"sw-{short}-{member_name}"


def _member_conv_id(slug: str, member_name: str) -> str:
    if member_name == "coordinator":
        return managed_conv_id(slug)
    return f"{MANAGED_AGENT_CONV_PREFIX}{slug}-{member_name}"


def _format_model_display(kind: str, model: str, machine: str = "") -> str:
    k = (kind or "claude").strip().lower()
    m = (model or "").strip()
    base = f"{k} · {m}" if m else k
    mach = str(machine or "").strip()
    if is_remote_machine(mach):
        return f"{base} @ {mach}"
    return base


class ManagedSwarmStore:
    """Thread-safe file store for Managed Team Swarms."""

    def __init__(self, managed_root: Optional[Path] = None) -> None:
        self.root = (managed_root or default_managed_root()).expanduser().resolve()
        self.brain_dir = self.root / "brain"
        self.managed_base = self.brain_dir / "v1" / "collie" / "managed"
        self._locks_guard = threading.Lock()
        self._slug_locks: Dict[str, threading.RLock] = {}
        self.ensure_layout()

    def ensure_layout(self) -> None:
        self.managed_base.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(self.root, 0o700)
        except OSError:
            pass

    def _lock_for(self, slug: str) -> threading.RLock:
        with self._locks_guard:
            lk = self._slug_locks.get(slug)
            if lk is None:
                lk = threading.RLock()
                self._slug_locks[slug] = lk
            return lk

    def _swarm_dir(self, slug: str) -> Path:
        clean = validate_slug(slug)
        base_real = os.path.realpath(str(self.managed_base))
        target = self.managed_base / clean / ".system_generated" / "swarm"
        target_real = os.path.realpath(str(target))
        prefix = base_real if base_real.endswith(os.sep) else base_real + os.sep
        if not target_real.startswith(prefix):
            raise ValueError("swarm path escaped managed root")
        return target

    def exists(self, slug: str) -> bool:
        try:
            sdir = self._swarm_dir(slug)
        except ValueError:
            return False
        return (sdir / "meta.json").is_file() and (sdir / "members.json").is_file()

    def _generate_slug(self, title: str) -> str:
        stamp = time.strftime("%m%d", time.localtime())
        ascii_hint = re.sub(r"[^a-z0-9]+", "-", (title or "").lower()).strip("-")[:14].strip("-")
        for _ in range(16):
            rand = secrets.token_hex(3)
            cand = f"sw-{stamp}-{ascii_hint}-{rand}" if ascii_hint else f"sw-{stamp}-{rand}"
            cand = cand[:48].rstrip("-")
            if SLUG_RE.match(cand) and not self.exists(cand):
                return cand
        return f"sw-{secrets.token_hex(6)}"

    def _build_plan_doc(self, meta: Dict[str, Any], members: Dict[str, Dict[str, Any]]) -> Dict[str, Any]:
        tasks: Dict[str, str] = {}
        threads: List[Dict[str, Any]] = []
        used_titles: set[str] = set()
        for name, info in members.items():
            if name == "coordinator":
                continue
            brief = str(info.get("brief") or "").strip()
            role = str(info.get("swarm_role") or info.get("role") or "worker")
            tasks[name] = _truncate(brief or f"{role} Agent", 64)
            t_title = name
            idx = 2
            while t_title in used_titles:
                t_title = f"{name} #{idx}"
                idx += 1
            used_titles.add(t_title)
            model_disp = str(info.get("model") or info.get("kind") or "agent")
            threads.append({
                "id": f"th-{name}",
                "title": t_title,
                "goal": _truncate(f"[{role} · {model_disp}] {brief or name}", 80),
                "tasks": [name],
            })
        goal_line = _first_line(str(meta.get("goal") or ""), 96) or f"托管蜂群 · {len(members)} Agents"
        return {
            "goal": {
                "title": _truncate(str(meta.get("title") or meta.get("slug") or "Team Swarm"), 56),
                "line": goal_line,
            },
            "tasks": tasks,
            "threads": threads,
        }

    def _read_board_locked(self, sdir: Path) -> List[Dict[str, Any]]:
        bpath = sdir / "board.jsonl"
        if not bpath.is_file():
            return []
        out: List[Dict[str, Any]] = []
        try:
            for raw in bpath.read_text(encoding="utf-8", errors="replace").splitlines():
                if not raw.strip():
                    continue
                try:
                    obj = json.loads(raw)
                except ValueError:
                    continue
                if isinstance(obj, dict):
                    out.append(obj)
        except OSError:
            return []
        return out

    def _append_board_locked(self, sdir: Path, agent: str, text: str, ts: Optional[float] = None) -> Dict[str, Any]:
        existing = self._read_board_locked(sdir)
        next_seq = (int(existing[-1].get("seq") or len(existing)) + 1) if existing else 1
        entry = {
            "seq": next_seq,
            "agent": agent,
            "time": _fmt_time(ts),
            "text": _truncate(text, MAX_POST_CHARS),
        }
        bpath = sdir / "board.jsonl"
        bpath.parent.mkdir(parents=True, exist_ok=True)
        with bpath.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry, ensure_ascii=False) + "\n")
            fh.flush()
        return entry

    def create_swarm(
        self,
        *,
        title: str,
        goal: str = "",
        template: str = DEFAULT_TEMPLATE_ID,
        cwd: str = "",
        default_kind: str = "claude",
        default_model: str = "",
        default_effort: str = "",
        default_machine: str = "",
        workspace_mode: str = "inherit",
        topic: str = "",
        slug: str = "",
        custom_members: Optional[List[Dict[str, Any]]] = None,
    ) -> Dict[str, Any]:
        clean_title = _truncate(str(title or "").strip(), MAX_TITLE_CHARS)
        if not clean_title:
            raise ValueError("title is required")
        clean_goal = _truncate(str(goal or "").strip() or clean_title, MAX_GOAL_CHARS)
        kind = validate_agent_kind(default_kind, default="claude")
        clean_default_machine = normalize_machine(default_machine)
        explicit_swarm_cwd = str(cwd or "").strip()
        if explicit_swarm_cwd:
            clean_cwd = explicit_swarm_cwd
        elif is_remote_machine(clean_default_machine):
            clean_cwd = ""
        else:
            clean_cwd = os.getcwd()
        tpl = get_template(template)
        chosen_slug = validate_slug(slug) if slug else self._generate_slug(clean_title)

        with self._lock_for(chosen_slug):
            if self.exists(chosen_slug):
                raise ValueError(f"swarm {chosen_slug!r} already exists")
            now = round(time.time(), 3)
            sdir = self._swarm_dir(chosen_slug)
            sdir.mkdir(parents=True, exist_ok=True)

            conv_id = managed_conv_id(chosen_slug)
            meta: Dict[str, Any] = {
                "id": conv_id,
                "slug": chosen_slug,
                "title": clean_title,
                "goal": clean_goal,
                "template": tpl["id"],
                "status": "active",
                "cwd": clean_cwd,
                "default_kind": kind,
                "default_model": str(default_model or "").strip(),
                "default_effort": str(default_effort or "").strip(),
                "default_machine": clean_default_machine,
                "workspace_mode": str(workspace_mode or "inherit").strip() or "inherit",
                "topic": _truncate(str(topic or "").strip() or clean_title, 48),
                "created_at": now,
                "updated_at": now,
                "archived_at": 0.0,
            }

            raw_member_specs = custom_members if isinstance(custom_members, list) and custom_members else tpl["members"]
            members_map: Dict[str, Dict[str, Any]] = {}
            has_coord = False
            for spec in raw_member_specs:
                if not isinstance(spec, dict):
                    continue
                mname = validate_member_name(str(spec.get("name") or ""), allow_coordinator=True)
                semantic_role = str(spec.get("swarm_role") or spec.get("role") or ("coordinator" if mname == "coordinator" else "worker")).strip().lower()
                if semantic_role not in ALLOWED_ROLES:
                    semantic_role = "worker"
                if mname == "coordinator":
                    semantic_role = "coordinator"
                    has_coord = True
                board_role = "coordinator" if mname == "coordinator" else "worker"
                raw_mkind = str(spec.get("kind") or "").strip()
                mkind = validate_agent_kind(raw_mkind, default=kind) if raw_mkind else kind
                mmodel = str(spec.get("model") or default_model or "").strip()
                meffort = str(spec.get("effort") or default_effort or "").strip()
                if "machine" in spec and str(spec.get("machine") or "").strip():
                    mmachine = normalize_machine(str(spec.get("machine") or ""))
                else:
                    mmachine = clean_default_machine
                raw_mcwd = str(spec.get("cwd") or "").strip()
                if raw_mcwd:
                    mcwd = raw_mcwd
                elif is_remote_machine(mmachine):
                    # Only inherit swarm-level cwd on a remote member when it was explicitly supplied for the same machine.
                    mcwd = explicit_swarm_cwd if (explicit_swarm_cwd and mmachine == clean_default_machine) else ""
                else:
                    mcwd = clean_cwd or os.getcwd()
                mbrief = _truncate(str(spec.get("brief") or "").strip(), MAX_BRIEF_CHARS)
                members_map[mname] = {
                    "conversation_id": _member_conv_id(chosen_slug, mname),
                    "member_uid": secrets.token_hex(8),
                    "state_rev": 0,
                    "model": _format_model_display(mkind, mmodel, mmachine),
                    "role": board_role,
                    "swarm_role": semantic_role,
                    "wake_mode": "mentions",
                    "last_read_seq": 0,
                    "killed": False,
                    # Managed extension fields
                    "collie_worker": _collie_worker_name(chosen_slug, mname),
                    "kind": mkind,
                    "raw_model": mmodel,
                    "effort": meffort,
                    "machine": mmachine,
                    "cwd": mcwd,
                    "brief": mbrief,
                    "state": "pending",
                    "spawned": False,
                    "auto_start": bool(spec.get("auto_start", mname == "coordinator")),
                    "last_wake_seq": 0,
                    "last_wake_at": 0.0,
                    "last_error": "",
                    "created_at": _fmt_time(now),
                }

            if not has_coord:
                coord_cwd = (
                    explicit_swarm_cwd
                    if (is_remote_machine(clean_default_machine) and explicit_swarm_cwd)
                    else ("" if is_remote_machine(clean_default_machine) else (clean_cwd or os.getcwd()))
                )
                members_map = {
                    "coordinator": {
                        "conversation_id": _member_conv_id(chosen_slug, "coordinator"),
                        "member_uid": secrets.token_hex(8),
                        "state_rev": 0,
                        "model": _format_model_display(kind, str(default_model or "").strip(), clean_default_machine),
                        "role": "coordinator",
                        "swarm_role": "coordinator",
                        "wake_mode": "mentions",
                        "last_read_seq": 0,
                        "killed": False,
                        "collie_worker": _collie_worker_name(chosen_slug, "coordinator"),
                        "kind": kind,
                        "raw_model": str(default_model or "").strip(),
                        "effort": str(default_effort or "").strip(),
                        "machine": clean_default_machine,
                        "cwd": coord_cwd,
                        "brief": "负责拆解目标并协调成员 Agent 完成交付。",
                        "state": "pending",
                        "spawned": False,
                        "auto_start": True,
                        "last_wake_seq": 0,
                        "last_wake_at": 0.0,
                        "last_error": "",
                        "created_at": _fmt_time(now),
                    },
                    **members_map,
                }

            # Initial board message announcing the goal to @coordinator (authored by Collie Router)
            init_text = f"@coordinator 蜂群「{clean_title}」已创建。\n\n目标：{clean_goal}"
            first_msg = self._append_board_locked(sdir, EXTERNAL_SENDER, init_text, ts=now)
            members_doc = {"title": clean_title, "members": members_map}
            plan_doc = self._build_plan_doc(meta, members_map)

            _atomic_write_json(sdir / "meta.json", meta)
            _atomic_write_json(sdir / "members.json", members_doc)
            _atomic_write_json(sdir / "plan.json", plan_doc)

            return {
                "meta": meta,
                "members": members_map,
                "first_message": first_msg,
                "summary": self._summary_locked(sdir, meta, members_map),
            }

    def _normalize_legacy_swarm_locked(
        self,
        sdir: Path,
        meta: Dict[str, Any],
        members: Dict[str, Dict[str, Any]],
        board: List[Dict[str, Any]],
    ) -> Tuple[Dict[str, Dict[str, Any]], List[Dict[str, Any]]]:
        """Idempotently normalize legacy managed swarm files for native `swarm_board` compatibility.

        1. Native `swarm_board` (`main.mjs:isRoleWorker`) hides any member whose `role` is
           not `'coordinator'` or `'worker'` as a system roleWorker. Ensure team members
           always have `role == 'worker'` while preserving semantic role in `swarm_role`.
        2. Native `swarm_board` (`hive.js`) sets `closed = true` (`sc.finished = true`) iff
           no member is working and the final board post is by `'coordinator'` starting with
           `[done]`. Normalize archived swarms whose final `[archived]` post lacks `[done]`.
        """
        members_dirty = False
        board_dirty = False

        for mname, mobj in members.items():
            if not isinstance(mobj, dict):
                continue
            if not str(mobj.get("member_uid") or "").strip():
                mobj["member_uid"] = secrets.token_hex(8)
                members_dirty = True
            cur_role = str(mobj.get("role") or ("coordinator" if mname == "coordinator" else "worker")).strip().lower()
            expected_board_role = "coordinator" if mname == "coordinator" else "worker"
            if not mobj.get("swarm_role"):
                mobj["swarm_role"] = cur_role if cur_role in ALLOWED_ROLES else expected_board_role
                members_dirty = True
            if cur_role != expected_board_role:
                mobj["role"] = expected_board_role
                members_dirty = True

        if meta.get("status") == "archived":
            done_re = re.compile(r"^(?:@[A-Za-z0-9_-]+[\s,:–—-]*)*(?:\*\*|\*|`|_)?\[done\]", re.IGNORECASE)
            if board:
                last = board[-1]
                last_agent = str(last.get("agent") or "")
                last_text = str(last.get("text") or "")
                if last_agent != "coordinator" or not done_re.match(last_text):
                    if last_text.startswith("[archived]"):
                        norm_by = normalize_board_sender(last_agent) if last_agent else ""
                        by_prefix = f"(by @{norm_by}) " if norm_by and norm_by != "coordinator" else ""
                        last["agent"] = "coordinator"
                        last["text"] = f"[done] {by_prefix}{last_text}"
                        board_dirty = True
                    else:
                        entry = self._append_board_locked(sdir, "coordinator", "[done] [archived] 蜂群已结束并归档。")
                        board.append(entry)
            else:
                entry = self._append_board_locked(sdir, "coordinator", "[done] [archived] 蜂群已结束并归档。")
                board.append(entry)

            head_seq = int(board[-1].get("seq") or len(board)) if board else 0
            for mobj in members.values():
                if not isinstance(mobj, dict):
                    continue
                if mobj.get("wake_mode") != "mentions":
                    mobj["wake_mode"] = "mentions"
                    members_dirty = True
                if int(mobj.get("last_read_seq") or 0) < head_seq:
                    mobj["last_read_seq"] = head_seq
                    members_dirty = True
                if not mobj.get("killed") and mobj.get("state") in ("working", "waiting", "pending"):
                    mobj["state"] = "stopped"
                    members_dirty = True

        # Migrate legacy `agent: "human"` external posts to canonical `collie-router` so
        # swarm_board (Board, Filters, Mentions Graph) consistently presents Collie Router.
        for msg in board:
            if not isinstance(msg, dict):
                continue
            ag = str(msg.get("agent") or "").strip().lower()
            if ag == "human":
                msg["agent"] = EXTERNAL_SENDER
                board_dirty = True
            txt = str(msg.get("text") or "")
            if "(by @human)" in txt:
                msg["text"] = txt.replace("(by @human)", f"(by @{EXTERNAL_SENDER})")
                board_dirty = True

        if board_dirty:
            bpath = sdir / "board.jsonl"
            raw_board = ("\n".join(json.dumps(x, ensure_ascii=False) for x in board) + "\n").encode("utf-8")
            tmp = bpath.with_name(f".{bpath.name}.tmp.{os.getpid()}.{secrets.token_hex(4)}")
            tmp.write_bytes(raw_board)
            os.replace(tmp, bpath)
        if members_dirty:
            _atomic_write_json(sdir / "members.json", {"title": meta["title"], "members": members})
        return (members, board)

    def get_swarm(self, slug: str) -> Optional[Dict[str, Any]]:
        try:
            clean = validate_slug(slug)
        except ValueError:
            return None
        with self._lock_for(clean):
            sdir = self._swarm_dir(clean)
            meta = _read_json(sdir / "meta.json")
            roster = _read_json(sdir / "members.json")
            if not meta or not roster:
                return None
            members = roster.get("members") if isinstance(roster.get("members"), dict) else {}
            board = self._read_board_locked(sdir)
            members, board = self._normalize_legacy_swarm_locked(sdir, meta, members, board)
            return {
                "meta": meta,
                "members": members,
                "head_seq": int(board[-1].get("seq") or len(board)) if board else 0,
                "message_count": len(board),
                "summary": self._summary_locked(sdir, meta, members, board=board),
            }

    def read_board(self, slug: str, *, after_seq: int = 0, limit: int = 100) -> Tuple[List[Dict[str, Any]], int]:
        clean = validate_slug(slug)
        with self._lock_for(clean):
            sdir = self._swarm_dir(clean)
            if not (sdir / "meta.json").is_file():
                raise KeyError(f"swarm {clean!r} not found")
            msgs = self._read_board_locked(sdir)
            head_seq = int(msgs[-1].get("seq") or len(msgs)) if msgs else 0
            if after_seq > 0:
                msgs = [m for m in msgs if int(m.get("seq") or 0) > after_seq]
            if limit > 0 and len(msgs) > limit:
                msgs = msgs[-limit:]
            return (msgs, head_seq)

    def read_board_asc(
        self,
        slug: str,
        *,
        after_seq: int = 0,
        limit: int = 15,
    ) -> Tuple[List[Dict[str, Any]], int, int]:
        """Return `(oldest_unread_batch, head_seq, remaining_count)` in ascending seq order.

        Unlike `read_board` (which takes the latest tail for UI display), this method
        paginates strictly forward from `after_seq` so wake delivery never skips posts.
        """
        clean = validate_slug(slug)
        with self._lock_for(clean):
            sdir = self._swarm_dir(clean)
            if not (sdir / "meta.json").is_file():
                raise KeyError(f"swarm {clean!r} not found")
            msgs = self._read_board_locked(sdir)
            head_seq = int(msgs[-1].get("seq") or len(msgs)) if msgs else 0
            unread = [m for m in msgs if int(m.get("seq") or 0) > after_seq]
            if limit > 0 and len(unread) > limit:
                batch = unread[:limit]
                remaining = len(unread) - len(batch)
            else:
                batch = unread
                remaining = 0
            return (batch, head_seq, remaining)

    def verify_live_member(self, slug: str, member: str, member_uid: str) -> bool:
        """Return True iff `(slug, member)` exists, is not `killed`, and matches `member_uid`."""
        try:
            clean = validate_slug(slug)
            mname = validate_member_name(member, allow_coordinator=True)
        except ValueError:
            return False
        want_uid = str(member_uid or "").strip().lower()
        if not want_uid or not MEMBER_UID_RE.match(want_uid):
            return False
        with self._lock_for(clean):
            sdir = self._swarm_dir(clean)
            roster = _read_json(sdir / "members.json")
            if not roster:
                return False
            members = roster.get("members") if isinstance(roster.get("members"), dict) else {}
            mobj = members.get(mname)
            if not isinstance(mobj, dict) or mobj.get("killed"):
                return False
            cur_uid = str(mobj.get("member_uid") or "").strip().lower()
            return bool(cur_uid and hmac.compare_digest(cur_uid, want_uid))

    def append_message(
        self,
        slug: str,
        *,
        agent: str,
        text: str,
        expected_member_uid: str = "",
    ) -> Dict[str, Any]:
        clean = validate_slug(slug)
        raw_sender = str(agent or "").strip().lower()
        if not raw_sender:
            raise ValueError("agent is required")
        sender = EXTERNAL_SENDER if is_external_sender(raw_sender) else raw_sender
        clean_text = str(text or "").strip()
        if not clean_text:
            raise ValueError("text is required")
        with self._lock_for(clean):
            sdir = self._swarm_dir(clean)
            meta = _read_json(sdir / "meta.json")
            roster = _read_json(sdir / "members.json")
            if not meta or not roster:
                raise KeyError(f"swarm {clean!r} not found")
            if meta.get("status") in ("closing", "archived"):
                raise RuntimeError(f"swarm is {meta.get('status')}; posting is disabled")
            members = roster.get("members") if isinstance(roster.get("members"), dict) else {}
            if sender != EXTERNAL_SENDER:
                mobj = members.get(sender)
                if not isinstance(mobj, dict):
                    raise ValueError(f"unknown agent {sender!r} in swarm {clean!r}")
                if mobj.get("killed"):
                    raise PermissionError(f"agent {sender!r} is killed; posting is disabled")
                if expected_member_uid:
                    cur_uid = str(mobj.get("member_uid") or "").strip().lower()
                    if not cur_uid or not hmac.compare_digest(cur_uid, str(expected_member_uid).strip().lower()):
                        raise PermissionError(f"member credential for {sender!r} has been revoked or replaced")
            now = round(time.time(), 3)
            msg = self._append_board_locked(sdir, sender, clean_text, ts=now)
            if sender in members and isinstance(members[sender], dict):
                members[sender]["last_read_seq"] = max(int(members[sender].get("last_read_seq") or 0), msg["seq"])
                if not members[sender].get("killed"):
                    # After posting, Agent returns to waiting/mentions standby unless woken again
                    members[sender]["wake_mode"] = "mentions"
                    if members[sender].get("state") == "working":
                        members[sender]["state"] = "waiting"
                        members[sender]["state_rev"] = int(members[sender].get("state_rev") or 0) + 1
                _atomic_write_json(sdir / "members.json", {"title": meta["title"], "members": members})
            meta["updated_at"] = now
            _atomic_write_json(sdir / "meta.json", meta)
            return {"message": msg, "meta": meta, "members": members}

    def add_member(
        self,
        slug: str,
        *,
        name: str,
        role: str = "worker",
        brief: str = "",
        kind: str = "",
        model: str = "",
        effort: str = "",
        machine: str = "",
        cwd: str = "",
        auto_start: bool = True,
    ) -> Dict[str, Any]:
        clean = validate_slug(slug)
        mname = validate_member_name(name, allow_coordinator=False)
        clean_role = str(role or "worker").strip().lower()
        if clean_role not in ALLOWED_ROLES or clean_role == "coordinator":
            clean_role = "worker"
        raw_machine = str(machine or "").strip()
        explicit_machine = normalize_machine(raw_machine) if raw_machine else None
        with self._lock_for(clean):
            sdir = self._swarm_dir(clean)
            meta = _read_json(sdir / "meta.json")
            roster = _read_json(sdir / "members.json")
            if not meta or not roster:
                raise KeyError(f"swarm {clean!r} not found")
            if meta.get("status") in ("closing", "archived"):
                raise RuntimeError(f"swarm is {meta.get('status')}")
            members = roster.get("members") if isinstance(roster.get("members"), dict) else {}
            if mname in members and not members[mname].get("killed"):
                raise ValueError(f"agent {mname!r} already exists in swarm {clean!r}")

            mkind = validate_agent_kind(kind, default=str(meta.get("default_kind") or "claude"))
            mmodel = str(model or meta.get("default_model") or "").strip()
            meffort = str(effort or meta.get("default_effort") or "").strip()
            default_mach = normalize_machine(str(meta.get("default_machine") or ""))
            mmachine = default_mach if explicit_machine is None else explicit_machine
            raw_mcwd = str(cwd or "").strip()
            if raw_mcwd:
                mcwd = raw_mcwd
            elif is_remote_machine(mmachine):
                # Never copy Hub's Linux cwd onto a remote/cross-OS machine.
                mcwd = str(meta.get("cwd") or "").strip() if (mmachine == default_mach and is_remote_machine(default_mach)) else ""
            else:
                mcwd = str(meta.get("cwd") or "").strip() or os.getcwd()
            mbrief = _truncate(str(brief or "").strip(), MAX_BRIEF_CHARS)
            now = round(time.time(), 3)

            member_obj: Dict[str, Any] = {
                "conversation_id": _member_conv_id(clean, mname),
                "member_uid": secrets.token_hex(8),
                "state_rev": 0,
                "model": _format_model_display(mkind, mmodel, mmachine),
                "role": "worker",
                "swarm_role": clean_role,
                "wake_mode": "mentions",
                "last_read_seq": 0,
                "killed": False,
                "collie_worker": _collie_worker_name(clean, mname),
                "kind": mkind,
                "raw_model": mmodel,
                "effort": meffort,
                "machine": mmachine,
                "cwd": mcwd,
                "brief": mbrief,
                "state": "pending",
                "spawned": False,
                "auto_start": bool(auto_start),
                "last_wake_seq": 0,
                "last_wake_at": 0.0,
                "last_error": "",
                "created_at": _fmt_time(now),
            }
            members[mname] = member_obj
            meta["updated_at"] = now
            _atomic_write_json(sdir / "members.json", {"title": meta["title"], "members": members})
            _atomic_write_json(sdir / "plan.json", self._build_plan_doc(meta, members))
            _atomic_write_json(sdir / "meta.json", meta)
            return {"name": mname, "member": member_obj, "meta": meta, "members": members}

    def update_member(self, slug: str, name: str, updates: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        clean = validate_slug(slug)
        mname = str(name or "").strip().lower()
        with self._lock_for(clean):
            sdir = self._swarm_dir(clean)
            meta = _read_json(sdir / "meta.json")
            roster = _read_json(sdir / "members.json")
            if not meta or not roster:
                return None
            members = roster.get("members") if isinstance(roster.get("members"), dict) else {}
            if mname not in members or not isinstance(members[mname], dict):
                return None
            members[mname].update(updates)
            members[mname]["state_rev"] = int(members[mname].get("state_rev") or 0) + 1
            meta["updated_at"] = round(time.time(), 3)
            _atomic_write_json(sdir / "members.json", {"title": meta["title"], "members": members})
            _atomic_write_json(sdir / "meta.json", meta)
            return dict(members[mname])

    def sync_update_member_if_unchanged(
        self,
        slug: str,
        name: str,
        *,
        expected_rev: int,
        expected_state: str,
        expected_member_uid: str = "",
        updates: Dict[str, Any],
    ) -> bool:
        """Atomically apply a Hub state sync update ONLY if swarm is active and member has not advanced.

        Prevents a stale in-flight Hub poll snapshot from overwriting concurrent `stop`, `kill`,
        `wake`, `closing`, `archived`, or same-name delete-and-recreate transitions.
        """
        clean = validate_slug(slug)
        mname = str(name or "").strip().lower()
        with self._lock_for(clean):
            sdir = self._swarm_dir(clean)
            meta = _read_json(sdir / "meta.json")
            roster = _read_json(sdir / "members.json")
            if not meta or not roster:
                return False
            if meta.get("status") in ("closing", "archived"):
                return False
            members = roster.get("members") if isinstance(roster.get("members"), dict) else {}
            mobj = members.get(mname)
            if not isinstance(mobj, dict) or mobj.get("killed"):
                return False
            cur_rev = int(mobj.get("state_rev") or 0)
            cur_state = str(mobj.get("state") or "")
            cur_uid = str(mobj.get("member_uid") or "")
            if cur_rev != expected_rev or cur_state != expected_state or cur_uid != str(expected_member_uid or ""):
                return False
            mobj.update(updates)
            mobj["state_rev"] = cur_rev + 1
            meta["updated_at"] = round(time.time(), 3)
            _atomic_write_json(sdir / "members.json", {"title": meta["title"], "members": members})
            _atomic_write_json(sdir / "meta.json", meta)
            return True

    def update_meta(self, slug: str, updates: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        clean = validate_slug(slug)
        with self._lock_for(clean):
            sdir = self._swarm_dir(clean)
            meta = _read_json(sdir / "meta.json")
            if not meta:
                return None
            meta.update(updates)
            meta["updated_at"] = round(time.time(), 3)
            _atomic_write_json(sdir / "meta.json", meta)
            return dict(meta)

    def begin_closing_swarm(self, slug: str) -> Dict[str, Any]:
        """Transition an active swarm to `closing` state to block new posts and wakes."""
        clean = validate_slug(slug)
        with self._lock_for(clean):
            sdir = self._swarm_dir(clean)
            meta = _read_json(sdir / "meta.json")
            roster = _read_json(sdir / "members.json")
            if not meta or not roster:
                raise KeyError(f"swarm {clean!r} not found")
            members = roster.get("members") if isinstance(roster.get("members"), dict) else {}
            if meta.get("status") not in ("closing", "archived"):
                meta["status"] = "closing"
                meta["updated_at"] = round(time.time(), 3)
                _atomic_write_json(sdir / "meta.json", meta)
            return {"meta": dict(meta), "members": dict(members)}

    @staticmethod
    def _find_latest_done_post(board: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        """Find the latest non-archive `[done]` post on the board (preferring `@coordinator`)."""
        fallback: Optional[Dict[str, Any]] = None
        for entry in reversed(board):
            if not isinstance(entry, dict):
                continue
            txt = str(entry.get("text") or "").strip()
            if not txt or not txt.lower().startswith("[done]"):
                continue
            after_done = txt[6:].lstrip()
            if after_done.lower().startswith("[archived]"):
                continue
            if re.match(r"^\(by\s+@[^)]+\)\s*\[archived\]", after_done, flags=re.IGNORECASE):
                continue
            agent = str(entry.get("agent") or "").strip().lower()
            if agent == "coordinator":
                return dict(entry)
            if fallback is None:
                fallback = dict(entry)
        return fallback

    def close_swarm(self, slug: str, *, summary: str = "", by: str = EXTERNAL_SENDER) -> Dict[str, Any]:
        clean = validate_slug(slug)
        with self._lock_for(clean):
            sdir = self._swarm_dir(clean)
            meta = _read_json(sdir / "meta.json")
            roster = _read_json(sdir / "members.json")
            if not meta or not roster:
                raise KeyError(f"swarm {clean!r} not found")
            members = roster.get("members") if isinstance(roster.get("members"), dict) else {}
            now = round(time.time(), 3)
            already = meta.get("status") == "archived"
            prior_board = self._read_board_locked(sdir)
            latest_done_post = self._find_latest_done_post(prior_board)
            msg = None
            if not already:
                note = str(summary or "").strip() or "蜂群已结束并归档。"
                by_clean = normalize_board_sender(by) if (not by or is_external_sender(by)) else str(by).strip().lower()
                by_tag = f"(by @{by_clean}) " if by_clean and by_clean != "coordinator" else ""
                # Native swarm_board (`hive.js`) recognizes a finished swarm when the final
                # post is authored by `coordinator` and begins with `[done]`.
                msg = self._append_board_locked(sdir, "coordinator", f"[done] {by_tag}[archived] {note}", ts=now)
                meta["status"] = "archived"
                meta["archived_at"] = now
                meta["updated_at"] = now
                for mobj in members.values():
                    if isinstance(mobj, dict):
                        mobj["last_read_seq"] = max(int(mobj.get("last_read_seq") or 0), int(msg["seq"]))
                        if not mobj.get("killed"):
                            mobj["wake_mode"] = "mentions"
                            if mobj.get("state") in ("working", "waiting", "pending"):
                                mobj["state"] = "stopped"
                        mobj["state_rev"] = int(mobj.get("state_rev") or 0) + 1
                _atomic_write_json(sdir / "members.json", {"title": meta["title"], "members": members})
                _atomic_write_json(sdir / "meta.json", meta)
            return {
                "already_archived": already,
                "meta": meta,
                "members": members,
                "message": msg,
                "latest_done_post": latest_done_post,
                "summary": self._summary_locked(sdir, meta, members),
            }

    def _summary_locked(
        self,
        sdir: Path,
        meta: Dict[str, Any],
        members: Dict[str, Dict[str, Any]],
        *,
        board: Optional[List[Dict[str, Any]]] = None,
    ) -> Dict[str, Any]:
        msgs = board if board is not None else self._read_board_locked(sdir)
        head_seq = int(msgs[-1].get("seq") or len(msgs)) if msgs else 0
        total_agents = 0
        live_agents = 0
        working_agents = 0
        waiting_agents = 0
        stopped_agents = 0
        spawned_agents = 0
        killed_agents = 0
        engines: set[str] = set()
        machines: set[str] = set()

        for _mname, mobj in members.items():
            if not isinstance(mobj, dict):
                continue
            total_agents += 1
            k = str(mobj.get("kind") or "").strip().lower()
            if k:
                engines.add(k)
            mach = str(mobj.get("machine") or "").strip()
            if is_remote_machine(mach):
                machines.add(mach)
            if mobj.get("spawned"):
                spawned_agents += 1
            if mobj.get("killed"):
                killed_agents += 1
            else:
                st = str(mobj.get("state") or "").strip().lower()
                wm = str(mobj.get("wake_mode") or "").strip().lower()
                if st in ("stopped", "hibernated", "failed"):
                    stopped_agents += 1
                elif st == "working" or wm == "working":
                    live_agents += 1
                    working_agents += 1
                elif st == "pending" and not mobj.get("spawned"):
                    waiting_agents += 1
                else:
                    live_agents += 1
                    waiting_agents += 1

        all_stopped = (
            meta.get("status") != "archived"
            and total_agents > 0
            and live_agents == 0
            and (spawned_agents > 0 or stopped_agents > 0 or killed_agents == total_agents)
        )
        if meta.get("status") == "archived":
            status = "done"
        elif working_agents > 0:
            status = "active"
        elif live_agents > 0:
            status = "waiting"
        elif all_stopped:
            status = "stopped"
        else:
            status = "waiting"

        slug = str(meta.get("slug") or "")
        conv_id = str(meta.get("id") or managed_conv_id(slug))
        return {
            "id": conv_id,
            "slug": slug,
            "short_id": slug[:16],
            "title": str(meta.get("title") or slug),
            "goal": str(meta.get("goal") or ""),
            "template": str(meta.get("template") or DEFAULT_TEMPLATE_ID),
            "managed_status": str(meta.get("status") or "active"),
            "app_data_name": "collie-managed",
            "source_type": "managed",
            "source_kind": "managed",
            "remote_swarm_id": "",
            "status": status,
            "agent_count": total_agents,
            "live_agents": live_agents,
            "working_agents": working_agents,
            "waiting_agents": waiting_agents,
            "stopped_agents": stopped_agents,
            "killed_agents": killed_agents,
            "all_stopped": all_stopped,
            "engines": sorted(engines) or [str(meta.get("default_kind") or "claude")],
            "machines": sorted(machines),
            "default_machine": str(meta.get("default_machine") or ""),
            "head_seq": head_seq,
            "message_count": len(msgs),
            "has_view": False,
            "has_plan": (sdir / "plan.json").is_file(),
            "cwd": str(meta.get("cwd") or ""),
            "default_kind": str(meta.get("default_kind") or "claude"),
            "updated_at": round(float(meta.get("updated_at") or 0.0), 3),
            "created_at": round(float(meta.get("created_at") or 0.0), 3),
            "collie": {
                "worker_name": str((members.get("coordinator") or {}).get("collie_worker") or ""),
                "topic": str(meta.get("topic") or meta.get("title") or ""),
                "origin_entry": str(meta.get("anchor_entry_id") or ""),
                "anchor_entries": [
                    str(eid)
                    for eid in (meta.get("anchor_entry_id"), meta.get("close_anchor_entry_id"))
                    if str(eid or "").strip()
                ],
                "status": status,
                "ended": meta.get("status") == "archived" or all_stopped,
                "stopped": meta.get("status") == "archived" or all_stopped,
                "kind": ", ".join(sorted(engines)) or str(meta.get("default_kind") or "claude"),
                "match_via": "managed",
            },
        }

    def list_swarms(self) -> List[Dict[str, Any]]:
        if not self.managed_base.is_dir():
            return []
        items: List[Dict[str, Any]] = []
        try:
            entries = sorted(os.listdir(self.managed_base))
        except OSError:
            return []
        for entry in entries:
            if not SLUG_RE.match(entry):
                continue
            with self._lock_for(entry):
                sdir = self.managed_base / entry / ".system_generated" / "swarm"
                meta = _read_json(sdir / "meta.json")
                roster = _read_json(sdir / "members.json")
                if not meta or not roster:
                    continue
                members = roster.get("members") if isinstance(roster.get("members"), dict) else {}
                board = self._read_board_locked(sdir)
                members, board = self._normalize_legacy_swarm_locked(sdir, meta, members, board)
                items.append(self._summary_locked(sdir, meta, members, board=board))
        rank = {"active": 0, "waiting": 1, "stopped": 2, "done": 3}
        items.sort(key=lambda s: (rank.get(s["status"], 9), -float(s["updated_at"]), s["slug"]))
        return items

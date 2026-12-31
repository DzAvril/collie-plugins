"""Router-first workflow draft storage, atomic patch engine, semantic diff, and deterministic from-topic collector.

Three-state lifecycle:
- `draft`: sidecar YAML under `<state_dir>/drafts/<id>.yaml` with `draft_meta` header.
- `active`: promoted YAML under `<workflows_dir>/<id>.yaml` (existing files without `status` default to `active`).
- `archived`: archived YAML under `<workflows_dir>/<id>.yaml` with `status: archived`.

Previous active versions are backed up atomically under `<state_dir>/revisions/<id>/<version>.yaml`
(retaining the latest 10 revisions).
"""

from __future__ import annotations

import contextlib
import copy
import difflib
import fcntl
import hashlib
import json
import os
import re
import secrets
import shutil
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, Iterator, List, Mapping, Optional, Sequence, Set, Tuple
from urllib.parse import quote

import yaml

from . import schema as schema_mod
from .config import RunnerConfig
from .engines import get_valid_worker_kinds, is_valid_worker_kind
from .expressions import ExpressionError
from .hook import HookConfigError, resolve_hub_url
from .paths import RuntimePaths
from .schema import (
    ID_RE,
    InputValidationError,
    WorkflowSpec,
    WorkflowValidationError,
    _BlockDumper,
    _strict_yaml_load,
    compute_dag_layout,
    discover_workflows,
    validate_inputs,
    parse_workflow_dict,
)

PLUGIN_ID = "workflow-runner"
VALID_WORKFLOW_STATUSES = ("draft", "active", "archived")
VALID_EXECUTION_MODES = ("autonomous", "router_managed")
MAX_REVISIONS = 10

# Layout constants aligned with static/dag.js
_NODE_W = 244
_NODE_H_BASE = 104
_COL_GAP = 48
_ROW_GAP = 76
_PAD_X = 64
_PAD_Y = 56

_SAFETY_RANK = {
    "read_only": 0,
    "local_write": 1,
    "prod_write": 2,
    "external_send": 3,
}

_SAFETY_ESCALATION_REASONS = {
    "local_write": "新增本地写入能力 (local_write)",
    "prod_write": "新增线上/生产写入能力 (prod_write)",
    "external_send": "新增外发消息/外部写能力 (external_send)",
}

_VALID_PATCH_OPS = frozenset(
    {
        "set_meta",
        "set_defaults",
        "upsert_input",
        "remove_input",
        "add_step",
        "update_step",
        "remove_step",
        "rewire",
    }
)

_META_MUTABLE_KEYS = frozenset(
    {"name", "version", "description", "tags", "execution_mode", "status"}
)

_DEFAULTS_KEYS = frozenset(
    {"worker_kind", "effort", "timeout_sec", "stall_timeout_sec", "max_retries", "model", "cwd", "machine"}
)

_INPUT_SPEC_KEYS = frozenset({"type", "required", "default", "enum", "description"})

_SEMVER_RE = re.compile(r"^(\d+)\.(\d+)(?:\.(\d+))?$")
_SAFE_REV_VER_RE = re.compile(r"[^A-Za-z0-9._-]+")


class DraftError(RuntimeError):
    """Base error for workflow draft operations."""

    def __init__(
        self,
        message: str,
        *,
        code: Optional[str] = None,
        status: int = 400,
        details: Any = None,
    ):
        self.code = code
        self.status = status
        self.details = details
        super().__init__(message)


class DraftNotFoundError(DraftError):
    def __init__(self, message: str, *, code: str = "not_found"):
        super().__init__(message, code=code, status=404)


class DraftConflictError(DraftError):
    def __init__(self, message: str, *, code: str = "conflict", details: Any = None):
        super().__init__(message, code=code, status=409, details=details)


class DraftValidationError(DraftError):
    def __init__(self, errors: Sequence[str], *, code: str = "validation_error"):
        cleaned = [str(e) for e in errors if str(e).strip()] or ["草案校验失败"]
        self.errors: List[str] = cleaned
        super().__init__("; ".join(cleaned), code=code, status=400, details=cleaned)


# ---------------------------------------------------------------------------
# Helpers: time, hashing, locking, atomic I/O, URLs
# ---------------------------------------------------------------------------


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _content_sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _content_etag(text: str) -> str:
    return _content_sha256(text)[:24]


def _fsync_dir(directory: Path) -> None:
    try:
        dfd = os.open(directory, os.O_RDONLY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
    except OSError:
        pass


@contextlib.contextmanager
def workflows_lock(state_dir: Path) -> Iterator[None]:
    """Exclusive file lock shared with server.py (`<state_dir>/workflows.lock`)."""
    state_dir.mkdir(parents=True, exist_ok=True)
    lock_path = state_dir / "workflows.lock"
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)


def _atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_symlink():
        raise DraftError(f"拒绝写入符号链接文件: {path}", code="symlink_rejected")
    tmp = path.with_name(f".{path.name}.tmp.{os.getpid()}.{secrets.token_hex(6)}")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
        _fsync_dir(path.parent)
    finally:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass


def _validate_wf_id(wf_id: str) -> str:
    if not isinstance(wf_id, str) or not ID_RE.fullmatch(wf_id.strip()):
        raise DraftError(
            f"工作流 ID 非法: {wf_id!r}（仅允许小写字母、数字、连字符和下划线）",
            code="invalid_id",
        )
    return wf_id.strip()


def _safe_draft_path(drafts_dir: Path, wf_id: str) -> Path:
    wid = _validate_wf_id(wf_id)
    root = drafts_dir.expanduser().resolve()
    target = (root / f"{wid}.yaml").resolve()
    if target.parent != root or target.name != f"{wid}.yaml":
        raise DraftError("草案路径越界", code="path_traversal")
    if target.is_symlink():
        raise DraftError("拒绝访问符号链接草案文件", code="symlink_rejected")
    return target


def _safe_active_path(workflows_dir: Path, wf_id: str) -> Path:
    wid = _validate_wf_id(wf_id)
    root = workflows_dir.expanduser().resolve()
    target = (root / f"{wid}.yaml").resolve()
    if target.parent != root or target.name != f"{wid}.yaml":
        raise DraftError("工作流路径越界", code="path_traversal")
    if target.is_symlink():
        raise DraftError("拒绝访问符号链接工作流文件", code="symlink_rejected")
    return target


def build_review_url(collie_dir: Path, wf_id: str) -> str:
    """Compute Hub-proxied review URL `?wf=<id>&mode=review`, falling back gracefully if Hub addr is absent."""
    encoded = quote(wf_id, safe="")
    suffix = f"/plugins/{PLUGIN_ID}/?wf={encoded}&mode=review"
    try:
        hub_url = resolve_hub_url(collie_dir)
    except HookConfigError:
        hub_url = None
    if hub_url:
        return f"{hub_url.rstrip('/')}{suffix}"
    return suffix


def build_run_url(collie_dir: Path, run_id: str) -> str:
    """Compute Hub-proxied run URL `?run=<run_id>`, falling back gracefully if Hub addr is absent."""
    encoded = quote(run_id, safe="")
    suffix = f"/plugins/{PLUGIN_ID}/?run={encoded}"
    try:
        hub_url = resolve_hub_url(collie_dir)
    except HookConfigError:
        hub_url = None
    if hub_url:
        return f"{hub_url.rstrip('/')}{suffix}"
    return suffix


# ---------------------------------------------------------------------------
# YAML serialization & schema compatibility bridge
# ---------------------------------------------------------------------------


def _schema_allowed_root_keys() -> Set[str]:
    keys = getattr(schema_mod, "_ALLOWED_ROOT_YAML_KEYS", frozenset())
    return set(keys)


def _dump_yaml(doc: Mapping[str, Any]) -> str:
    text = yaml.dump(
        dict(doc),
        Dumper=_BlockDumper,
        allow_unicode=True,
        sort_keys=False,
        width=100,
        default_flow_style=False,
    )
    return text if text.endswith("\n") else text + "\n"


def _strip_draft_meta(raw: Mapping[str, Any]) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    doc = copy.deepcopy(dict(raw))
    raw_meta = doc.pop("draft_meta", None)
    meta = dict(raw_meta) if isinstance(raw_meta, Mapping) else {}
    return doc, meta


def _normalize_draft_meta(meta: Mapping[str, Any]) -> Dict[str, Any]:
    return {
        "base_version": meta.get("base_version"),
        "base_sha256": meta.get("base_sha256"),
        "origin_topic": meta.get("origin_topic"),
        "change_note": meta.get("change_note"),
        "review_comment": meta.get("review_comment"),
        "review_step_id": meta.get("review_step_id"),
        "updated_by": str(meta.get("updated_by") or "router"),
        "updated_at": str(meta.get("updated_at") or _utc_now_iso()),
    }


def _validate_workflow_dict(
    raw_doc: Mapping[str, Any],
    cfg: RunnerConfig,
    *,
    source_path: Optional[str] = None,
    allow_unregistered_worker_kind: bool = False,
) -> Tuple[WorkflowSpec, Dict[str, Any]]:
    """Validate workflow dict (stripping `draft_meta` first) cleanly before and after M2 schema lands."""
    clean, _ = _strip_draft_meta(raw_doc)
    extra_errors: List[str] = []

    raw_status = clean.get("status")
    if raw_status is not None:
        if not isinstance(raw_status, str) or raw_status.strip().lower() not in VALID_WORKFLOW_STATUSES:
            extra_errors.append(
                f"工作流 status 非法: {raw_status!r}，可选: {', '.join(VALID_WORKFLOW_STATUSES)}"
            )
        else:
            clean["status"] = raw_status.strip().lower()

    raw_mode = clean.get("execution_mode")
    if raw_mode is not None:
        if not isinstance(raw_mode, str) or raw_mode.strip().lower() not in VALID_EXECUTION_MODES:
            extra_errors.append(
                f"工作流 execution_mode 非法: {raw_mode!r}，可选: {', '.join(VALID_EXECUTION_MODES)}"
            )
        else:
            clean["execution_mode"] = raw_mode.strip().lower()

    if extra_errors:
        raise DraftValidationError(extra_errors)

    allowed_root = _schema_allowed_root_keys()
    to_parse = copy.deepcopy(clean)
    if "status" not in allowed_root:
        to_parse.pop("status", None)
    if "execution_mode" not in allowed_root:
        to_parse.pop("execution_mode", None)

    try:
        spec = parse_workflow_dict(
            to_parse,
            source_path=source_path,
            default_worker_kind=cfg.default_worker_kind,
            default_effort=cfg.default_effort,
            default_timeout_sec=cfg.default_timeout_sec,
            default_stall_timeout_sec=cfg.default_stall_timeout_sec,
            allow_unregistered_worker_kind=allow_unregistered_worker_kind,
            _from_yaml=True,
        )
    except WorkflowValidationError as exc:
        raise DraftValidationError(exc.errors) from exc
    except ExpressionError as exc:
        raise DraftValidationError([str(exc)]) from exc

    return spec, clean


def _order_workflow_doc(doc: Mapping[str, Any], *, draft_meta: Optional[Mapping[str, Any]] = None) -> Dict[str, Any]:
    """Produce a clean, human-readable key order for YAML serialization."""
    out: Dict[str, Any] = {}
    if draft_meta is not None:
        out["draft_meta"] = _normalize_draft_meta(draft_meta)
    for key in (
        "id",
        "name",
        "version",
        "status",
        "execution_mode",
        "description",
        "tags",
        "inputs",
        "defaults",
        "steps",
    ):
        if key in doc and doc[key] is not None:
            if key in ("description", "tags", "inputs", "defaults") and not doc[key]:
                continue
            out[key] = doc[key]
    for k, v in doc.items():
        if k not in out and k not in ("draft_meta", "description", "tags", "inputs", "defaults", "source_path", "topo_order"):
            out[k] = v
    return out


def _fill_missing_coords(doc: Dict[str, Any], spec: WorkflowSpec) -> None:
    """Assign clean topological x/y coordinates ONLY to steps that lack them, preserving existing coords."""
    raw_steps = doc.get("steps")
    if not isinstance(raw_steps, list):
        return

    layout = compute_dag_layout(spec)
    layers: List[List[str]] = layout["layers"]
    max_cols = max((len(row) for row in layers), default=1)
    total_w = max_cols * _NODE_W + max(0, max_cols - 1) * _COL_GAP

    suggested: Dict[str, Tuple[int, int]] = {}
    for row_idx, row_ids in enumerate(layers):
        row_w = len(row_ids) * _NODE_W + max(0, len(row_ids) - 1) * _COL_GAP
        start_x = _PAD_X + (total_w - row_w) // 2
        y = _PAD_Y + row_idx * (_NODE_H_BASE + _ROW_GAP)
        for col_idx, sid in enumerate(row_ids):
            x = start_x + col_idx * (_NODE_W + _COL_GAP)
            suggested[sid] = (int(x), int(y))

    occupied: Set[Tuple[int, int]] = set()
    for st in raw_steps:
        if isinstance(st, Mapping) and st.get("x") is not None and st.get("y") is not None:
            try:
                occupied.add((int(round(float(st["x"]))), int(round(float(st["y"])))))
            except (TypeError, ValueError):
                pass

    for st in raw_steps:
        if not isinstance(st, dict):
            continue
        if st.get("x") is not None and st.get("y") is not None:
            continue
        sid = str(st.get("id") or "")
        x, y = suggested.get(sid, (_PAD_X, _PAD_Y))
        while (x, y) in occupied:
            x += _NODE_W + _COL_GAP
        st["x"] = x
        st["y"] = y
        occupied.add((x, y))


# ---------------------------------------------------------------------------
# Active workflow discovery & revision backups
# ---------------------------------------------------------------------------


def _load_active_raw(
    workflows_dir: Path, wf_id: str, cfg: RunnerConfig
) -> Tuple[Optional[Path], Optional[Dict[str, Any]], Optional[WorkflowSpec], Optional[str]]:
    """Load an existing workflow from workflows_dir (tolerant of `status` even pre-M2)."""
    wid = _validate_wf_id(wf_id)
    root = workflows_dir.expanduser().resolve()
    if not root.is_dir():
        return None, None, None, None

    # First check direct valid discovery (resolves by internal `id:` field)
    specs, _ = discover_workflows(
        root,
        default_worker_kind=cfg.default_worker_kind,
        default_effort=cfg.default_effort,
        default_timeout_sec=cfg.default_timeout_sec,
            default_stall_timeout_sec=cfg.default_stall_timeout_sec,
    )
    for spec in specs:
        if spec.id == wid and spec.source_path:
            fpath = Path(spec.source_path).resolve()
            raw_text = fpath.read_text(encoding="utf-8")
            raw_doc = _strict_yaml_load(raw_text)
            if isinstance(raw_doc, Mapping):
                return fpath, dict(raw_doc), spec, raw_text

    # Fallback: scan files directly (handles files carrying `status: archived` when schema.py is pre-M2)
    for cand in sorted(p for p in root.iterdir() if p.suffix.lower() in (".yaml", ".yml") and not p.name.startswith(".")):
        if cand.is_symlink() or not cand.is_file():
            continue
        try:
            raw_text = cand.read_text(encoding="utf-8")
            loaded = _strict_yaml_load(raw_text)
        except (OSError, UnicodeDecodeError, yaml.YAMLError):
            continue
        if not isinstance(loaded, Mapping) or str(loaded.get("id") or "").strip() != wid:
            continue
        try:
            spec, clean = _validate_workflow_dict(loaded, cfg, source_path=str(cand.resolve()))
            return cand.resolve(), clean, spec, raw_text
        except DraftValidationError:
            return cand.resolve(), dict(loaded), None, raw_text

    return None, None, None, None


def _backup_revision(
    revisions_dir: Path,
    wf_id: str,
    active_yaml: str,
    version: str,
    *,
    max_revisions: int = MAX_REVISIONS,
) -> Path:
    wid = _validate_wf_id(wf_id)
    rev_dir = revisions_dir.expanduser().resolve() / wid
    rev_dir.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(rev_dir, 0o700)
    except OSError:
        pass

    safe_ver = _SAFE_REV_VER_RE.sub("_", (version or "0.0.0").strip()).strip("._-") or "0.0.0"
    target = rev_dir / f"{safe_ver}.yaml"
    if target.exists():
        ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
        target = rev_dir / f"{safe_ver}-{ts}.yaml"

    content = active_yaml if active_yaml.endswith("\n") else active_yaml + "\n"
    _atomic_write_text(target, content)

    # Retain only the newest `max_revisions` files
    existing = [p for p in rev_dir.iterdir() if p.is_file() and not p.is_symlink() and p.suffix == ".yaml"]
    if len(existing) > max_revisions:
        existing.sort(key=lambda p: (p.stat().st_mtime_ns, p.name))
        for old in existing[: len(existing) - max_revisions]:
            try:
                old.unlink()
            except OSError:
                pass
        _fsync_dir(rev_dir)

    return target


def list_revisions(paths: RuntimePaths, wf_id: str) -> List[Dict[str, Any]]:
    wid = _validate_wf_id(wf_id)
    rev_dir = paths.revisions_dir.expanduser().resolve() / wid
    if not rev_dir.is_dir():
        return []
    files = [p for p in rev_dir.iterdir() if p.is_file() and not p.is_symlink() and p.suffix == ".yaml"]
    files.sort(key=lambda p: (p.stat().st_mtime_ns, p.name), reverse=True)
    out: List[Dict[str, Any]] = []
    for p in files:
        st = p.stat()
        out.append(
            {
                "filename": p.name,
                "version": p.stem,
                "path": str(p),
                "size": st.st_size,
                "mtime": int(st.st_mtime),
            }
        )
    return out


def _bump_version(version: str, bump: Optional[str]) -> str:
    if not bump:
        return version
    b = bump.strip().lower()
    if b not in ("patch", "minor", "major"):
        raise DraftError(f"不支持的版本递增类型: {bump!r}（可选: patch, minor, major）", code="invalid_bump")
    m = _SEMVER_RE.fullmatch((version or "").strip())
    if not m:
        major, minor, patch = 0, 1, 0
    else:
        major = int(m.group(1))
        minor = int(m.group(2))
        patch = int(m.group(3) or 0)
    if b == "patch":
        patch += 1
    elif b == "minor":
        minor += 1
        patch = 0
    elif b == "major":
        major += 1
        minor = 0
        patch = 0
    return f"{major}.{minor}.{patch}"


# ---------------------------------------------------------------------------
# Atomic Patch Engine (8 ops)
# ---------------------------------------------------------------------------


def _apply_single_op(doc: Dict[str, Any], op_obj: Mapping[str, Any], idx: int) -> None:
    if not isinstance(op_obj, Mapping):
        raise DraftError(f"ops[{idx}] 必须为 JSON 对象", code="invalid_op")
    op = str(op_obj.get("op") or "").strip().lower()
    if op not in _VALID_PATCH_OPS:
        raise DraftError(
            f"ops[{idx}] 未知操作 {op!r}，支持: {', '.join(sorted(_VALID_PATCH_OPS))}",
            code="invalid_op",
        )

    if op == "set_meta":
        fields = op_obj.get("fields") or op_obj.get("meta") or op_obj.get("value")
        if fields is None:
            fields = {k: v for k, v in op_obj.items() if k != "op"}
        if not isinstance(fields, Mapping) or not fields:
            raise DraftError(f"ops[{idx}] set_meta 缺少要修改的字段", code="invalid_op")
        if "id" in fields and str(fields["id"]).strip() != str(doc.get("id") or "").strip():
            raise DraftError("set_meta 不允许修改工作流 id", code="invalid_op")
        unknown = sorted(k for k in fields if k not in _META_MUTABLE_KEYS and k != "id")
        if unknown:
            raise DraftError(
                f"ops[{idx}] set_meta 包含不支持的字段: {', '.join(unknown)}",
                code="invalid_op",
            )
        for k, v in fields.items():
            if k == "id":
                continue
            if v is None:
                doc.pop(k, None)
            else:
                doc[k] = copy.deepcopy(v)
        return

    if op == "set_defaults":
        fields = op_obj.get("defaults") or op_obj.get("fields") or op_obj.get("value")
        if fields is None:
            fields = {k: v for k, v in op_obj.items() if k != "op"}
        if not isinstance(fields, Mapping) or not fields:
            raise DraftError(f"ops[{idx}] set_defaults 缺少字段", code="invalid_op")
        unknown = sorted(k for k in fields if k not in _DEFAULTS_KEYS)
        if unknown:
            raise DraftError(
                f"ops[{idx}] set_defaults 包含不支持的字段: {', '.join(unknown)}",
                code="invalid_op",
            )
        defaults = dict(doc.get("defaults") or {})
        for k, v in fields.items():
            if v is None:
                defaults.pop(k, None)
            else:
                defaults[k] = copy.deepcopy(v)
        if defaults:
            doc["defaults"] = defaults
        else:
            doc.pop("defaults", None)
        return

    if op == "upsert_input":
        name = str(op_obj.get("name") or "").strip()
        if not name:
            raise DraftError(f"ops[{idx}] upsert_input 缺少 `name`", code="invalid_op")
        spec_fields = op_obj.get("spec") or op_obj.get("input") or op_obj.get("fields")
        if spec_fields is None:
            spec_fields = {k: v for k, v in op_obj.items() if k not in ("op", "name")}
        if not isinstance(spec_fields, Mapping):
            raise DraftError(f"ops[{idx}] upsert_input 的定义必须为对象", code="invalid_op")
        unknown = sorted(k for k in spec_fields if k not in _INPUT_SPEC_KEYS)
        if unknown:
            raise DraftError(
                f"ops[{idx}] upsert_input 包含未知字段: {', '.join(unknown)}",
                code="invalid_op",
            )
        inputs = dict(doc.get("inputs") or {})
        existing = dict(inputs.get(name) or {})
        for k, v in spec_fields.items():
            if v is None:
                existing.pop(k, None)
            else:
                existing[k] = copy.deepcopy(v)
        if "type" not in existing:
            existing["type"] = "string"
        inputs[name] = existing
        doc["inputs"] = inputs
        return

    if op == "remove_input":
        name = str(op_obj.get("name") or "").strip()
        if not name:
            raise DraftError(f"ops[{idx}] remove_input 缺少 `name`", code="invalid_op")
        inputs = dict(doc.get("inputs") or {})
        if name not in inputs:
            if op_obj.get("if_exists"):
                return
            raise DraftError(f"ops[{idx}] remove_input 未找到入参: {name!r}", code="invalid_op")
        inputs.pop(name, None)
        if inputs:
            doc["inputs"] = inputs
        else:
            doc.pop("inputs", None)
        return

    steps = list(doc.get("steps") or [])
    if not isinstance(doc.get("steps"), list):
        steps = []

    if op == "add_step":
        raw_step = op_obj.get("step")
        if raw_step is None:
            raw_step = {
                k: v for k, v in op_obj.items() if k not in ("op", "after", "before", "index")
            }
        if not isinstance(raw_step, Mapping):
            raise DraftError(f"ops[{idx}] add_step 缺少 step 对象", code="invalid_op")
        step_dict = copy.deepcopy(dict(raw_step))
        sid = str(step_dict.get("id") or "").strip()
        if not sid:
            raise DraftError(f"ops[{idx}] add_step 缺少步骤 `id`", code="invalid_op")
        if any(isinstance(s, Mapping) and str(s.get("id") or "") == sid for s in steps):
            raise DraftError(f"ops[{idx}] add_step 步骤 ID 已存在: {sid!r}", code="duplicate_step")
        step_dict.setdefault("title", sid)
        step_dict.setdefault("type", "auto")
        step_dict.setdefault("needs", [])
        step_dict.setdefault("safety", "read_only")

        after = op_obj.get("after")
        before = op_obj.get("before")
        insert_idx = op_obj.get("index")
        if after is not None:
            pos = next(
                (i for i, s in enumerate(steps) if isinstance(s, Mapping) and s.get("id") == after),
                None,
            )
            if pos is None:
                raise DraftError(f"ops[{idx}] add_step 找不到 after 目标步骤: {after!r}", code="invalid_op")
            steps.insert(pos + 1, step_dict)
        elif before is not None:
            pos = next(
                (i for i, s in enumerate(steps) if isinstance(s, Mapping) and s.get("id") == before),
                None,
            )
            if pos is None:
                raise DraftError(f"ops[{idx}] add_step 找不到 before 目标步骤: {before!r}", code="invalid_op")
            steps.insert(pos, step_dict)
        elif insert_idx is not None:
            if isinstance(insert_idx, bool) or not isinstance(insert_idx, int):
                raise DraftError(f"ops[{idx}] add_step 的 index 必须为整数", code="invalid_op")
            clamped = max(0, min(len(steps), insert_idx))
            steps.insert(clamped, step_dict)
        else:
            steps.append(step_dict)
        doc["steps"] = steps
        return

    if op == "update_step":
        sid = str(op_obj.get("step_id") or op_obj.get("id") or "").strip()
        if not sid:
            raise DraftError(f"ops[{idx}] update_step 缺少 `step_id` 或 `id`", code="invalid_op")
        target_idx = next(
            (i for i, s in enumerate(steps) if isinstance(s, Mapping) and str(s.get("id") or "") == sid),
            None,
        )
        if target_idx is None:
            raise DraftError(f"ops[{idx}] update_step 未找到步骤: {sid!r}", code="step_not_found")
        patch_fields = op_obj.get("fields") or op_obj.get("patch") or op_obj.get("changes")
        if patch_fields is None:
            patch_fields = {k: v for k, v in op_obj.items() if k not in ("op", "id", "step_id")}
        if not isinstance(patch_fields, Mapping) or not patch_fields:
            raise DraftError(f"ops[{idx}] update_step 缺少修改字段", code="invalid_op")
        if "id" in patch_fields and str(patch_fields["id"]).strip() != sid:
            raise DraftError(f"ops[{idx}] update_step 不允许重命名步骤 id", code="invalid_op")

        updated = copy.deepcopy(dict(steps[target_idx]))
        for k, v in patch_fields.items():
            if k == "id":
                continue
            if v is None:
                updated.pop(k, None)
            else:
                updated[k] = copy.deepcopy(v)
        steps[target_idx] = updated
        doc["steps"] = steps
        return

    if op == "remove_step":
        sid = str(op_obj.get("step_id") or op_obj.get("id") or "").strip()
        if not sid:
            raise DraftError(f"ops[{idx}] remove_step 缺少 `step_id` 或 `id`", code="invalid_op")
        target_idx = next(
            (i for i, s in enumerate(steps) if isinstance(s, Mapping) and str(s.get("id") or "") == sid),
            None,
        )
        if target_idx is None:
            raise DraftError(f"ops[{idx}] remove_step 未找到步骤: {sid!r}", code="step_not_found")
        steps.pop(target_idx)
        if op_obj.get("prune_edges"):
            for s in steps:
                if isinstance(s, dict) and isinstance(s.get("needs"), list):
                    s["needs"] = [d for d in s["needs"] if d != sid]
        doc["steps"] = steps
        return

    if op == "rewire":
        step_by_id: Dict[str, Dict[str, Any]] = {}
        for s in steps:
            if isinstance(s, dict) and s.get("id"):
                step_by_id[str(s["id"])] = s

        def _parse_edge(edge: Any) -> Tuple[str, str]:
            if isinstance(edge, (list, tuple)) and len(edge) == 2:
                return str(edge[0]).strip(), str(edge[1]).strip()
            if isinstance(edge, Mapping):
                return str(edge.get("from") or "").strip(), str(edge.get("to") or "").strip()
            raise DraftError(f"ops[{idx}] rewire 边格式非法: {edge!r}", code="invalid_op")

        # Form A: explicit step needs replacement
        if "needs" in op_obj:
            target_sid = str(op_obj.get("step_id") or op_obj.get("id") or op_obj.get("to") or "").strip()
            if not target_sid or target_sid not in step_by_id:
                raise DraftError(f"ops[{idx}] rewire 未找到目标步骤: {target_sid!r}", code="step_not_found")
            raw_needs = op_obj["needs"]
            if not isinstance(raw_needs, list) or any(not isinstance(d, str) or not d.strip() for d in raw_needs):
                raise DraftError(f"ops[{idx}] rewire 的 needs 必须为字符串列表", code="invalid_op")
            step_by_id[target_sid]["needs"] = list(dict.fromkeys(d.strip() for d in raw_needs))
            if "when" in op_obj:
                if op_obj["when"] is None or not str(op_obj["when"]).strip():
                    step_by_id[target_sid].pop("when", None)
                else:
                    step_by_id[target_sid]["when"] = str(op_obj["when"]).strip()
            doc["steps"] = steps
            return

        # Form B: add/remove edge lists or single from/to edge
        add_edges = list(op_obj.get("add") or [])
        remove_edges = list(op_obj.get("remove") or [])
        if "from" in op_obj and "to" in op_obj:
            action = str(op_obj.get("action") or "add").strip().lower()
            pair = (str(op_obj["from"]).strip(), str(op_obj["to"]).strip())
            if action == "remove":
                remove_edges.append(pair)
            elif action == "add":
                add_edges.append(pair)
            else:
                raise DraftError(f"ops[{idx}] rewire 不支持的 action: {action!r}", code="invalid_op")

        if not add_edges and not remove_edges:
            raise DraftError(
                f"ops[{idx}] rewire 需提供 `needs`、`add`/`remove` 或 `from`/`to`",
                code="invalid_op",
            )

        for e in remove_edges:
            src, dst = _parse_edge(e)
            if dst not in step_by_id:
                raise DraftError(f"ops[{idx}] rewire 未找到目标步骤: {dst!r}", code="step_not_found")
            cur = list(step_by_id[dst].get("needs") or [])
            step_by_id[dst]["needs"] = [d for d in cur if d != src]

        for e in add_edges:
            src, dst = _parse_edge(e)
            if src not in step_by_id:
                raise DraftError(f"ops[{idx}] rewire 未找到源步骤: {src!r}", code="step_not_found")
            if dst not in step_by_id:
                raise DraftError(f"ops[{idx}] rewire 未找到目标步骤: {dst!r}", code="step_not_found")
            cur = list(step_by_id[dst].get("needs") or [])
            if src not in cur:
                cur.append(src)
            step_by_id[dst]["needs"] = cur

        doc["steps"] = steps
        return


def apply_patch_ops(doc: Mapping[str, Any], ops: Sequence[Mapping[str, Any]]) -> Dict[str, Any]:
    """Apply an ordered list of atomic patch operations to a deep copy of `doc`."""
    if not isinstance(ops, list) or not ops:
        raise DraftError("`ops` 必须为非空操作列表", code="invalid_op")
    working = copy.deepcopy(dict(doc))
    for idx, op_obj in enumerate(ops):
        _apply_single_op(working, op_obj, idx)
    return working


# ---------------------------------------------------------------------------
# Structured Semantic Diff + Unified Diff
# ---------------------------------------------------------------------------


def _line_diff_counts(old_text: str, new_text: str) -> str:
    old_lines = (old_text or "").splitlines()
    new_lines = (new_text or "").splitlines()
    added = 0
    removed = 0
    for line in difflib.unified_diff(old_lines, new_lines, lineterm="", n=0):
        if line.startswith("+++") or line.startswith("---") or line.startswith("@@"):
            continue
        if line.startswith("+"):
            added += 1
        elif line.startswith("-"):
            removed += 1
    return f"+{added}/-{removed}"


def _step_semantic_view(step_dict: Mapping[str, Any], raw_step: Optional[Mapping[str, Any]] = None) -> Dict[str, Any]:
    """Normalize a step into comparable semantic fields (ignoring x/y visual coordinates)."""
    view: Dict[str, Any] = {}
    ignored = {"x", "y", "needs"}
    for k, v in step_dict.items():
        if k in ignored:
            continue
        view[k] = v
    # Also preserve M2 fields if raw_step carries them even before M2 updates StepSpec.to_dict()
    if isinstance(raw_step, Mapping):
        for extra_k in (
            "argv",
            "command",
            "parse_json",
            "allow_exit_codes",
            "method",
            "url",
            "headers",
            "body",
            "expect_status",
            "reopen_on",
            "allow_auto_write",
            "required_gate",
        ):
            if extra_k in raw_step and extra_k not in view:
                view[extra_k] = raw_step[extra_k]
    # Normalize defaults so null vs absent don't produce noisy diffs
    for opt_k in ("model", "cwd", "machine", "when", "output_schema", "reopen_on", "required_gate"):
        view.setdefault(opt_k, None)
    view.setdefault("skills", [])
    view.setdefault("options", [])
    return view


def _safety_reason(old_safety: Optional[str], new_safety: str) -> str:
    base = _SAFETY_ESCALATION_REASONS.get(new_safety, f"安全级别变更为 {new_safety}")
    if old_safety:
        return f"安全级别从 {old_safety} 升至 {new_safety}（{base}）"
    return base


def compute_semantic_diff(
    draft_spec: WorkflowSpec,
    draft_clean_doc: Mapping[str, Any],
    active_spec: Optional[WorkflowSpec],
    active_clean_doc: Optional[Mapping[str, Any]],
    *,
    draft_yaml: Optional[str] = None,
    active_yaml: Optional[str] = None,
) -> Tuple[Dict[str, Any], str]:
    """Compute structured semantic diff (Section 2.2) and clean unified YAML diff."""
    wf_id = draft_spec.id
    kind = "update" if active_spec is not None else "create"
    base_version = active_spec.version if active_spec is not None else None

    # Unified diff (strip draft_meta so diff focuses strictly on workflow content)
    draft_body_yaml = draft_yaml if draft_yaml is not None else _dump_yaml(_order_workflow_doc(draft_clean_doc))
    if active_yaml is not None:
        active_body_yaml = active_yaml
    elif active_clean_doc is not None:
        active_body_yaml = _dump_yaml(_order_workflow_doc(active_clean_doc))
    else:
        active_body_yaml = ""

    unified = "".join(
        difflib.unified_diff(
            active_body_yaml.splitlines(keepends=True),
            draft_body_yaml.splitlines(keepends=True),
            fromfile=f"active/{wf_id}.yaml" if active_spec else "/dev/null",
            tofile=f"draft/{wf_id}.yaml",
        )
    )

    # Meta changes
    meta_changes: List[Dict[str, Any]] = []
    if active_spec is not None:
        for field in ("name", "version", "description"):
            ov = getattr(active_spec, field, None)
            nv = getattr(draft_spec, field, None)
            if ov != nv:
                meta_changes.append({"field": field, "from": ov, "to": nv})
        if list(active_spec.tags) != list(draft_spec.tags):
            meta_changes.append({"field": "tags", "from": list(active_spec.tags), "to": list(draft_spec.tags)})
        old_mode = (active_clean_doc or {}).get("execution_mode", "autonomous")
        new_mode = draft_clean_doc.get("execution_mode", "autonomous")
        if old_mode != new_mode:
            meta_changes.append({"field": "execution_mode", "from": old_mode, "to": new_mode})

    # Inputs diff
    active_inputs = active_spec.inputs if active_spec is not None else {}
    draft_inputs = draft_spec.inputs
    inputs_changed: List[Dict[str, Any]] = []
    for name, ispec in draft_inputs.items():
        if name not in active_inputs:
            entry: Dict[str, Any] = {"name": name, "op": "added", "type": ispec.type}
            if ispec.required:
                entry["required"] = True
            if ispec.has_default:
                entry["default"] = ispec.default
            if ispec.enum is not None:
                entry["enum"] = list(ispec.enum)
            inputs_changed.append(entry)
        else:
            old_d = active_inputs[name].to_dict()
            new_d = ispec.to_dict()
            changes = []
            for f in sorted((set(old_d.keys()) | set(new_d.keys())) - {"name"}):
                if old_d.get(f) != new_d.get(f):
                    changes.append({"field": f, "from": old_d.get(f), "to": new_d.get(f)})
            if changes:
                inputs_changed.append({"name": name, "op": "modified", "changes": changes})
    for name, ispec in active_inputs.items():
        if name not in draft_inputs:
            inputs_changed.append({"name": name, "op": "removed", "type": ispec.type})

    # Steps diff
    active_steps_map = active_spec.step_map() if active_spec is not None else {}
    draft_steps_map = draft_spec.step_map()
    raw_active_by_id = {
        str(s.get("id")): s
        for s in ((active_clean_doc or {}).get("steps") or [])
        if isinstance(s, Mapping) and s.get("id")
    }
    raw_draft_by_id = {
        str(s.get("id")): s
        for s in (draft_clean_doc.get("steps") or [])
        if isinstance(s, Mapping) and s.get("id")
    }

    steps_added: List[Dict[str, Any]] = []
    steps_removed: List[Dict[str, Any]] = []
    steps_modified: List[Dict[str, Any]] = []
    safety_escalations: List[Dict[str, Any]] = []

    for st in draft_spec.steps:
        if st.id not in active_steps_map:
            steps_added.append(
                {
                    "id": st.id,
                    "title": st.title,
                    "type": st.type,
                    "safety": st.safety,
                }
            )
            if _SAFETY_RANK.get(st.safety, 0) > 0:
                safety_escalations.append(
                    {
                        "step_id": st.id,
                        "from": None,
                        "to": st.safety,
                        "reason": _safety_reason(None, st.safety),
                    }
                )
            continue

        old_st = active_steps_map[st.id]
        old_view = _step_semantic_view(old_st.to_dict(), raw_active_by_id.get(st.id))
        new_view = _step_semantic_view(st.to_dict(), raw_draft_by_id.get(st.id))
        changes: List[Dict[str, Any]] = []
        for field in sorted(set(old_view.keys()) | set(new_view.keys())):
            ov = old_view.get(field)
            nv = new_view.get(field)
            if ov == nv:
                continue
            if field in ("prompt", "command") and isinstance(ov, str) and isinstance(nv, str):
                changes.append(
                    {
                        "field": field,
                        "diff_lines": _line_diff_counts(ov, nv),
                        "from": ov,
                        "to": nv,
                    }
                )
            else:
                changes.append({"field": field, "from": ov, "to": nv})
        if changes:
            steps_modified.append({"id": st.id, "title": st.title, "changes": changes})

        old_rank = _SAFETY_RANK.get(old_st.safety, 0)
        new_rank = _SAFETY_RANK.get(st.safety, 0)
        if new_rank > old_rank or (
            old_st.safety in ("prod_write", "external_send")
            and st.safety in ("prod_write", "external_send")
            and old_st.safety != st.safety
        ):
            safety_escalations.append(
                {
                    "step_id": st.id,
                    "from": old_st.safety,
                    "to": st.safety,
                    "reason": _safety_reason(old_st.safety, st.safety),
                }
            )
        old_auto_write = bool(old_view.get("allow_auto_write", False))
        new_auto_write = bool(new_view.get("allow_auto_write", False))
        if not old_auto_write and new_auto_write:
            safety_escalations.append(
                {
                    "step_id": st.id,
                    "from": "gate_required",
                    "to": "allow_auto_write",
                    "reason": "开启 allow_auto_write，绕过前置人工门禁硬校验",
                }
            )

    if active_spec is not None:
        for st in active_spec.steps:
            if st.id not in draft_steps_map:
                steps_removed.append(
                    {
                        "id": st.id,
                        "title": st.title,
                        "type": st.type,
                        "safety": st.safety,
                    }
                )

    # Edge changes
    active_edges: Set[Tuple[str, str]] = set()
    if active_spec is not None:
        for st in active_spec.steps:
            for dep in st.needs:
                active_edges.add((dep, st.id))
    draft_edges: Set[Tuple[str, str]] = set()
    for st in draft_spec.steps:
        for dep in st.needs:
            draft_edges.add((dep, st.id))

    edge_changes: List[Dict[str, str]] = []
    for src, dst in sorted(draft_edges - active_edges):
        edge_changes.append({"op": "added", "from": src, "to": dst})
    for src, dst in sorted(active_edges - draft_edges):
        edge_changes.append({"op": "removed", "from": src, "to": dst})

    # Human-readable summary
    if kind == "create":
        parts = [f"新建工作流 · +{len(steps_added)} 步"]
        if safety_escalations:
            parts.append(f"{len(safety_escalations)} 项安全变化")
        summary = " · ".join(parts)
    else:
        parts = [
            f"+{len(steps_added)} 步",
            f"改 {len(steps_modified)} 步",
            f"{len(steps_removed)} 删除",
        ]
        if safety_escalations:
            parts.append(f"{len(safety_escalations)} 项安全变化")
        summary = " · ".join(parts)

    has_changes = bool(
        kind == "create"
        or meta_changes
        or inputs_changed
        or steps_added
        or steps_removed
        or steps_modified
        or edge_changes
        or safety_escalations
    )

    semantic: Dict[str, Any] = {
        "workflow_id": wf_id,
        "kind": kind,
        "base_version": base_version,
        "summary": summary,
        "has_changes": has_changes,
        "meta_changes": meta_changes,
        "inputs_changed": inputs_changed,
        "steps": {
            "added": steps_added,
            "removed": steps_removed,
            "modified": steps_modified,
        },
        "edge_changes": edge_changes,
        "safety_escalations": safety_escalations,
    }
    return semantic, unified


# ---------------------------------------------------------------------------
# Draft CRUD & Lifecycle Operations
# ---------------------------------------------------------------------------


def _read_draft_file(draft_path: Path) -> Tuple[str, Dict[str, Any], Dict[str, Any]]:
    if not draft_path.is_file():
        raise DraftNotFoundError(f"未找到待审草案: {draft_path.stem}")
    try:
        raw_text = draft_path.read_text(encoding="utf-8")
        loaded = _strict_yaml_load(raw_text)
    except (OSError, UnicodeDecodeError, yaml.YAMLError) as exc:
        raise DraftError(f"读取草案失败 ({draft_path.name}): {exc}", code="corrupt_draft") from exc
    if not isinstance(loaded, Mapping):
        raise DraftError(f"草案顶层必须为对象: {draft_path.name}", code="corrupt_draft")
    clean, meta = _strip_draft_meta(loaded)
    return raw_text, clean, _normalize_draft_meta(meta)


def _check_base_drift(draft_meta: Mapping[str, Any], active_yaml: Optional[str]) -> bool:
    base_sha = draft_meta.get("base_sha256")
    if not base_sha:
        return active_yaml is not None
    if active_yaml is None:
        return True
    return _content_sha256(active_yaml) != base_sha


def _build_draft_response(
    paths: RuntimePaths,
    cfg: RunnerConfig,
    wf_id: str,
    *,
    draft_path: Path,
    raw_draft_yaml: str,
    clean_doc: Dict[str, Any],
    draft_meta: Dict[str, Any],
    draft_spec: WorkflowSpec,
) -> Dict[str, Any]:
    active_path, active_doc, active_spec, active_yaml = _load_active_raw(
        cfg.workflows_dir, wf_id, cfg
    )
    clean_draft_yaml = _dump_yaml(_order_workflow_doc(clean_doc))
    sem_diff, unified = compute_semantic_diff(
        draft_spec,
        clean_doc,
        active_spec,
        active_doc,
        draft_yaml=clean_draft_yaml,
        active_yaml=active_yaml,
    )
    base_drift = _check_base_drift(draft_meta, active_yaml)
    active_payload = None
    if active_spec is not None and active_path is not None and active_yaml is not None:
        active_payload = {
            "id": active_spec.id,
            "version": active_spec.version,
            "status": (active_doc or {}).get("status", "active"),
            "etag": _content_etag(active_yaml),
            "source_path": str(active_path),
            "spec": active_spec.to_dict(),
            "yaml": active_yaml,
            "dag": compute_dag_layout(active_spec),
        }

    return {
        "ok": True,
        "id": wf_id,
        "etag": _content_etag(raw_draft_yaml),
        "source_path": str(draft_path),
        "review_url": build_review_url(paths.collie_dir, wf_id),
        "draft_meta": draft_meta,
        "draft": {
            "id": draft_spec.id,
            "name": draft_spec.name,
            "version": draft_spec.version,
            "status": "draft",
            "spec": draft_spec.to_dict(),
            "doc": clean_doc,
            "yaml": raw_draft_yaml,
            "dag": compute_dag_layout(draft_spec),
        },
        "active": active_payload,
        "semantic_diff": sem_diff,
        "unified_diff": unified,
        "validation": {"ok": True, "errors": []},
        "base_drift": base_drift,
    }


def list_drafts(paths: RuntimePaths, cfg: RunnerConfig) -> Dict[str, Any]:
    drafts_dir = paths.drafts_dir.expanduser().resolve()
    drafts: List[Dict[str, Any]] = []
    invalid: List[Dict[str, Any]] = []

    if drafts_dir.is_dir():
        files = sorted(
            p
            for p in drafts_dir.iterdir()
            if p.suffix.lower() in (".yaml", ".yml") and not p.name.startswith(".")
        )
        for fpath in files:
            if fpath.is_symlink() or not fpath.is_file():
                continue
            wf_id = fpath.stem
            try:
                raw_text, clean_doc, meta = _read_draft_file(fpath)
                spec, validated_doc = _validate_workflow_dict(
                    clean_doc,
                    cfg,
                    source_path=str(fpath),
                    allow_unregistered_worker_kind=True,
                )
                _, active_doc, active_spec, active_yaml = _load_active_raw(
                    cfg.workflows_dir, spec.id, cfg
                )
                sem_diff, _ = compute_semantic_diff(
                    spec,
                    validated_doc,
                    active_spec,
                    active_doc,
                )
                drafts.append(
                    {
                        "id": spec.id,
                        "name": spec.name,
                        "version": spec.version,
                        "etag": _content_etag(raw_text),
                        "kind": sem_diff["kind"],
                        "origin_topic": meta.get("origin_topic"),
                        "change_note": meta.get("change_note"),
                        "review_comment": meta.get("review_comment"),
                        "updated_by": meta.get("updated_by"),
                        "updated_at": meta.get("updated_at"),
                        "base_drift": _check_base_drift(meta, active_yaml),
                        "review_url": build_review_url(paths.collie_dir, spec.id),
                        "diff_summary": sem_diff["summary"],
                        "diff_counts": {
                            "added": len(sem_diff["steps"]["added"]),
                            "modified": len(sem_diff["steps"]["modified"]),
                            "removed": len(sem_diff["steps"]["removed"]),
                            "safety_escalations": len(sem_diff["safety_escalations"]),
                        },
                        "step_count": len(spec.steps),
                        "source_path": str(fpath),
                    }
                )
            except (DraftError, WorkflowValidationError) as exc:
                invalid.append({"id": wf_id, "path": str(fpath), "error": str(exc)})

    drafts.sort(key=lambda d: str(d.get("updated_at") or ""), reverse=True)
    return {
        "drafts_dir": str(drafts_dir),
        "drafts": drafts,
        "invalid": invalid,
        "count": len(drafts),
    }


def get_draft(paths: RuntimePaths, cfg: RunnerConfig, wf_id: str) -> Dict[str, Any]:
    wid = _validate_wf_id(wf_id)
    draft_path = _safe_draft_path(paths.drafts_dir, wid)
    raw_text, clean_doc, meta = _read_draft_file(draft_path)
    spec, validated_doc = _validate_workflow_dict(
        clean_doc,
        cfg,
        source_path=str(draft_path),
        allow_unregistered_worker_kind=True,
    )
    return _build_draft_response(
        paths,
        cfg,
        wid,
        draft_path=draft_path,
        raw_draft_yaml=raw_text,
        clean_doc=validated_doc,
        draft_meta=meta,
        draft_spec=spec,
    )


def diff_draft(paths: RuntimePaths, cfg: RunnerConfig, wf_id: str) -> Dict[str, Any]:
    detail = get_draft(paths, cfg, wf_id)
    return {
        "ok": True,
        "id": detail["id"],
        "etag": detail["etag"],
        "review_url": detail["review_url"],
        "base_drift": detail["base_drift"],
        "semantic_diff": detail["semantic_diff"],
        "unified_diff": detail["unified_diff"],
        "validation": detail["validation"],
    }


def create_draft(
    paths: RuntimePaths,
    cfg: RunnerConfig,
    wf_id: str,
    *,
    spec_dict: Optional[Mapping[str, Any]] = None,
    from_active: bool = False,
    origin_topic: Optional[str] = None,
    change_note: Optional[str] = None,
    updated_by: str = "router",
    overwrite: bool = False,
) -> Dict[str, Any]:
    wid = _validate_wf_id(wf_id)
    if from_active and spec_dict is not None:
        raise DraftError("不能同时指定 `from_active` 与 `spec` 数据", code="invalid_args")
    if not from_active and spec_dict is None:
        raise DraftError("必须提供 `spec` 定义或指定 `from_active=True`", code="invalid_args")

    paths.drafts_dir.mkdir(parents=True, exist_ok=True)
    draft_path = _safe_draft_path(paths.drafts_dir, wid)

    with workflows_lock(paths.state_dir):
        if draft_path.exists() and not overwrite:
            raise DraftConflictError(
                f"草案 {wid!r} 已存在（如需局部修改请使用 draft patch，或传 overwrite=True 覆盖）",
                code="draft_exists",
            )

        active_path, active_doc, active_spec, active_yaml = _load_active_raw(
            cfg.workflows_dir, wid, cfg
        )

        if from_active:
            if active_doc is None or active_spec is None or active_yaml is None:
                raise DraftNotFoundError(f"未找到可克隆的线上工作流: {wid!r}")
            doc = copy.deepcopy(active_doc)
        else:
            if not isinstance(spec_dict, Mapping):
                raise DraftError("工作流定义必须为 JSON 对象", code="invalid_spec")
            doc, _ = _strip_draft_meta(spec_dict)
            if "id" in doc and str(doc["id"]).strip() and str(doc["id"]).strip() != wid:
                raise DraftError(
                    f"工作流定义中的 id ({doc['id']!r}) 与目标 id ({wid!r}) 不一致",
                    code="id_mismatch",
                )
            doc["id"] = wid
            doc.setdefault("name", wid)
            doc.setdefault("version", active_spec.version if active_spec else "0.1.0")
            if isinstance(doc.get("steps"), list):
                for st in doc["steps"]:
                    if isinstance(st, dict):
                        st.setdefault("title", str(st.get("id") or ""))
                        st.setdefault("type", "auto")
                        st.setdefault("needs", [])
                        st.setdefault("safety", "read_only")

        doc["status"] = "draft"

        # Validate BEFORE touching disk
        spec, validated_doc = _validate_workflow_dict(doc, cfg, source_path=str(draft_path))
        _fill_missing_coords(validated_doc, spec)
        # Re-validate after coordinate auto-fill
        spec, validated_doc = _validate_workflow_dict(validated_doc, cfg, source_path=str(draft_path))

        meta = _normalize_draft_meta(
            {
                "base_version": active_spec.version if active_spec else None,
                "base_sha256": _content_sha256(active_yaml) if active_yaml else None,
                "origin_topic": origin_topic.strip() if isinstance(origin_topic, str) and origin_topic.strip() else None,
                "change_note": change_note.strip() if isinstance(change_note, str) and change_note.strip() else None,
                "review_comment": None,
                "review_step_id": None,
                "updated_by": updated_by or "router",
                "updated_at": _utc_now_iso(),
            }
        )
        full_yaml = _dump_yaml(_order_workflow_doc(validated_doc, draft_meta=meta))
        _atomic_write_text(draft_path, full_yaml)

    return _build_draft_response(
        paths,
        cfg,
        wid,
        draft_path=draft_path,
        raw_draft_yaml=full_yaml,
        clean_doc=validated_doc,
        draft_meta=meta,
        draft_spec=spec,
    )


def patch_draft(
    paths: RuntimePaths,
    cfg: RunnerConfig,
    wf_id: str,
    *,
    ops: Optional[Sequence[Mapping[str, Any]]] = None,
    spec_dict: Optional[Mapping[str, Any]] = None,
    change_note: Optional[str] = None,
    expected_etag: Optional[str] = None,
    updated_by: str = "router",
) -> Dict[str, Any]:
    wid = _validate_wf_id(wf_id)
    if ops is None and spec_dict is None:
        raise DraftError("patch 需提供 `ops` 操作列表或 `spec` 对象", code="invalid_args")
    if ops is not None and spec_dict is not None:
        raise DraftError("不能同时提供 `ops` 与 `spec`", code="invalid_args")
    if expected_etag is not None and not isinstance(expected_etag, str):
        raise DraftError("`expected_etag` 必须为字符串", code="invalid_args")

    draft_path = _safe_draft_path(paths.drafts_dir, wid)

    with workflows_lock(paths.state_dir):
        raw_text, current_doc, meta = _read_draft_file(draft_path)
        if expected_etag and _content_etag(raw_text) != expected_etag:
            raise DraftConflictError(
                "草案已在其他会话被修改，请刷新后重试",
                code="etag_conflict",
            )

        if ops is not None:
            candidate_doc = apply_patch_ops(current_doc, ops)
        else:
            if not isinstance(spec_dict, Mapping):
                raise DraftError("`spec` 必须为 JSON 对象", code="invalid_spec")
            candidate_doc, _ = _strip_draft_meta(spec_dict)
            if "id" in candidate_doc and str(candidate_doc["id"]).strip() != wid:
                raise DraftError(
                    f"路径 ID ({wid!r}) 与定义中的 id ({candidate_doc['id']!r}) 不一致",
                    code="id_mismatch",
                )
            candidate_doc["id"] = wid
            # Preserve existing x/y coordinates for matching step IDs if omitted in form submission
            old_coords = {
                str(s["id"]): (s["x"], s["y"])
                for s in (current_doc.get("steps") or [])
                if isinstance(s, Mapping) and s.get("id") and s.get("x") is not None and s.get("y") is not None
            }
            if isinstance(candidate_doc.get("steps"), list):
                for s in candidate_doc["steps"]:
                    if isinstance(s, dict) and s.get("x") is None and s.get("y") is None:
                        coords = old_coords.get(str(s.get("id") or ""))
                        if coords:
                            s["x"], s["y"] = coords

        candidate_doc["status"] = "draft"

        # Validate strictly BEFORE writing — rejects invalid patch leaving draft & active untouched
        spec, validated_doc = _validate_workflow_dict(
            candidate_doc, cfg, source_path=str(draft_path)
        )
        _fill_missing_coords(validated_doc, spec)
        spec, validated_doc = _validate_workflow_dict(
            validated_doc, cfg, source_path=str(draft_path)
        )

        if change_note is not None and change_note.strip():
            meta["change_note"] = change_note.strip()
        meta["updated_by"] = updated_by or "router"
        meta["updated_at"] = _utc_now_iso()

        full_yaml = _dump_yaml(_order_workflow_doc(validated_doc, draft_meta=meta))
        _atomic_write_text(draft_path, full_yaml)

    return _build_draft_response(
        paths,
        cfg,
        wid,
        draft_path=draft_path,
        raw_draft_yaml=full_yaml,
        clean_doc=validated_doc,
        draft_meta=meta,
        draft_spec=spec,
    )


def approve_draft(
    paths: RuntimePaths,
    cfg: RunnerConfig,
    wf_id: str,
    *,
    bump: Optional[str] = None,
    expected_etag: Optional[str] = None,
    force: bool = False,
    validate_start_inputs: Optional[Mapping[str, Any]] = None,
) -> Dict[str, Any]:
    """Validate and atomically promote `drafts/<id>.yaml` -> `workflows/<id>.yaml`, backing up prior active."""
    wid = _validate_wf_id(wf_id)
    if expected_etag is not None and not isinstance(expected_etag, str):
        raise DraftError("`expected_etag` 必须为字符串", code="invalid_args")

    draft_path = _safe_draft_path(paths.drafts_dir, wid)
    cfg.workflows_dir.mkdir(parents=True, exist_ok=True)

    with workflows_lock(paths.state_dir):
        raw_text, clean_doc, meta = _read_draft_file(draft_path)
        if expected_etag and _content_etag(raw_text) != expected_etag:
            raise DraftConflictError(
                "草案已在其他会话被修改，请刷新后重试批准",
                code="etag_conflict",
            )

        active_path, active_doc, active_spec, active_yaml = _load_active_raw(
            cfg.workflows_dir, wid, cfg
        )

        if _check_base_drift(meta, active_yaml) and not force:
            raise DraftConflictError(
                "线上工作流在草案创建后已被其他变更修改，请先核对差异或使用 --force/force=true 强制批准",
                code="base_drift",
            )

        promoted_doc = copy.deepcopy(clean_doc)
        if bump:
            promoted_doc["version"] = _bump_version(str(promoted_doc.get("version") or "0.1.0"), bump)

        if "status" in _schema_allowed_root_keys():
            promoted_doc["status"] = "active"
        else:
            promoted_doc.pop("status", None)

        spec, validated_doc = _validate_workflow_dict(promoted_doc, cfg)
        if validate_start_inputs is not None:
            try:
                validate_inputs(spec, validate_start_inputs)
            except InputValidationError as exc:
                raise DraftError(str(exc), code="invalid_inputs") from exc
        sem_diff, unified = compute_semantic_diff(
            spec,
            validated_doc,
            active_spec,
            active_doc,
        )

        revision_backup: Optional[str] = None
        if active_yaml is not None and active_spec is not None:
            rev_path = _backup_revision(
                paths.revisions_dir,
                wid,
                active_yaml,
                active_spec.version,
                max_revisions=MAX_REVISIONS,
            )
            revision_backup = str(rev_path)

        target_path = active_path if active_path is not None else _safe_active_path(cfg.workflows_dir, wid)
        promoted_yaml = _dump_yaml(_order_workflow_doc(validated_doc))
        _atomic_write_text(target_path, promoted_yaml)

        # Remove sidecar draft after atomic promotion succeeds
        try:
            draft_path.unlink()
            _fsync_dir(draft_path.parent)
        except OSError:
            pass

    return {
        "ok": True,
        "id": spec.id,
        "name": spec.name,
        "version": spec.version,
        "status": "active",
        "previous_version": active_spec.version if active_spec else None,
        "revision_backup": revision_backup,
        "source_path": str(target_path),
        "etag": _content_etag(promoted_yaml),
        "yaml": promoted_yaml,
        "review_url": build_review_url(paths.collie_dir, spec.id),
        "spec": spec.to_dict(),
        "semantic_diff": sem_diff,
        "unified_diff": unified,
        "validation": {"ok": True, "errors": []},
    }


def _invoke_draft_feedback_hook(
    collie_dir: Path,
    wf_id: str,
    comment: str,
    *,
    step_id: Optional[str] = None,
    origin_topic: Optional[str] = None,
    review_url: Optional[str] = None,
    change_note: Optional[str] = None,
    timeout_sec: float = 10.0,
    hook_notifier: Optional[Callable[..., Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    fn = hook_notifier
    if fn is None:
        from . import hook as hook_mod

        fn = getattr(hook_mod, "notify_draft_feedback", None)
    if fn is None:
        return {
            "dispatched": False,
            "skipped": True,
            "action": "draft_feedback",
            "reason": "hook_not_available",
        }
    return fn(
        collie_dir,
        wf_id,
        comment,
        step_id=step_id,
        origin_topic=origin_topic,
        review_url=review_url,
        change_note=change_note,
        timeout_sec=timeout_sec,
    )


def reject_draft(
    paths: RuntimePaths,
    cfg: RunnerConfig,
    wf_id: str,
    *,
    comment: str,
    step_id: Optional[str] = None,
    notify: bool = True,
    updated_by: str = "human",
    hook_notifier: Optional[Callable[..., Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    wid = _validate_wf_id(wf_id)
    clean_comment = str(comment or "").strip()
    if not clean_comment:
        raise DraftError("退回草案必须提供非空批注 `comment`", code="comment_required")

    clean_step = step_id.strip() if isinstance(step_id, str) and step_id.strip() else None
    draft_path = _safe_draft_path(paths.drafts_dir, wid)

    with workflows_lock(paths.state_dir):
        raw_text, clean_doc, meta = _read_draft_file(draft_path)
        spec, validated_doc = _validate_workflow_dict(
            clean_doc,
            cfg,
            source_path=str(draft_path),
            allow_unregistered_worker_kind=True,
        )
        if clean_step is not None and clean_step not in spec.step_map():
            raise DraftError(f"草案 {wid!r} 中不存在步骤: {clean_step!r}", code="step_not_found")

        meta["review_comment"] = clean_comment
        meta["review_step_id"] = clean_step
        meta["updated_by"] = updated_by or "human"
        meta["updated_at"] = _utc_now_iso()

        full_yaml = _dump_yaml(_order_workflow_doc(validated_doc, draft_meta=meta))
        _atomic_write_text(draft_path, full_yaml)

    review_url = build_review_url(paths.collie_dir, wid)
    if notify:
        hook_res = _invoke_draft_feedback_hook(
            paths.collie_dir,
            wid,
            clean_comment,
            step_id=clean_step,
            origin_topic=meta.get("origin_topic"),
            review_url=review_url,
            change_note=meta.get("change_note"),
            hook_notifier=hook_notifier,
        )
    else:
        hook_res = {
            "dispatched": False,
            "skipped": True,
            "action": "draft_feedback",
            "reason": "disabled",
        }

    resp = _build_draft_response(
        paths,
        cfg,
        wid,
        draft_path=draft_path,
        raw_draft_yaml=full_yaml,
        clean_doc=validated_doc,
        draft_meta=meta,
        draft_spec=spec,
    )
    resp["comment"] = clean_comment
    resp["step_id"] = clean_step
    resp["hook"] = hook_res
    return resp


def discard_draft(
    paths: RuntimePaths,
    wf_id: str,
    *,
    expected_etag: Optional[str] = None,
) -> Dict[str, Any]:
    wid = _validate_wf_id(wf_id)
    if expected_etag is not None and not isinstance(expected_etag, str):
        raise DraftError("`expected_etag` 必须为字符串", code="invalid_args")

    draft_path = _safe_draft_path(paths.drafts_dir, wid)
    with workflows_lock(paths.state_dir):
        if not draft_path.is_file():
            raise DraftNotFoundError(f"未找到待审草案: {wid!r}")
        if expected_etag:
            raw_text = draft_path.read_text(encoding="utf-8")
            if _content_etag(raw_text) != expected_etag:
                raise DraftConflictError(
                    "草案已在其他会话被修改，请刷新后重试丢弃",
                    code="etag_conflict",
                )
        draft_path.unlink()
        _fsync_dir(draft_path.parent)

    return {"ok": True, "id": wid, "discarded": True}


def archive_workflow(
    paths: RuntimePaths,
    cfg: RunnerConfig,
    wf_id: str,
    *,
    expected_etag: Optional[str] = None,
) -> Dict[str, Any]:
    """Atomically mark an active workflow `status: archived`, preserving the file and backing up a revision."""
    wid = _validate_wf_id(wf_id)
    if expected_etag is not None and not isinstance(expected_etag, str):
        raise DraftError("`expected_etag` 必须为字符串", code="invalid_args")

    with workflows_lock(paths.state_dir):
        active_path, active_doc, active_spec, active_yaml = _load_active_raw(
            cfg.workflows_dir, wid, cfg
        )
        if active_path is None or active_doc is None or active_yaml is None:
            raise DraftNotFoundError(f"未找到工作流: {wid!r}")
        if expected_etag and _content_etag(active_yaml) != expected_etag:
            raise DraftConflictError(
                "工作流已在其他会话被修改，请刷新后重试归档",
                code="etag_conflict",
            )

        version = active_spec.version if active_spec else str(active_doc.get("version") or "0.1.0")
        rev_path = _backup_revision(
            paths.revisions_dir,
            wid,
            active_yaml,
            version,
            max_revisions=MAX_REVISIONS,
        )

        archived_doc = copy.deepcopy(active_doc)
        archived_doc["status"] = "archived"
        spec, validated_doc = _validate_workflow_dict(
            archived_doc,
            cfg,
            source_path=str(active_path),
            allow_unregistered_worker_kind=True,
        )
        archived_yaml = _dump_yaml(_order_workflow_doc(validated_doc))
        _atomic_write_text(active_path, archived_yaml)

    return {
        "ok": True,
        "id": spec.id,
        "name": spec.name,
        "version": spec.version,
        "status": "archived",
        "revision_backup": str(rev_path),
        "source_path": str(active_path),
        "etag": _content_etag(archived_yaml),
    }


# ---------------------------------------------------------------------------
# Deterministic `from-topic` Collector (ZERO LLM client)
# ---------------------------------------------------------------------------


def _default_cmd_runner(cmd: Sequence[str], *, timeout: float = 15.0) -> Tuple[int, str, str]:
    try:
        proc = subprocess.run(
            list(cmd),
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        return int(proc.returncode), proc.stdout or "", proc.stderr or ""
    except (OSError, subprocess.SubprocessError) as exc:
        return 127, "", str(exc)


def _resolve_collie_bin(paths: RuntimePaths, collie_bin: Optional[str] = None) -> str:
    if collie_bin and collie_bin.strip():
        return collie_bin.strip()
    env_bin = (os.environ.get("COLLIE_BIN") or "").strip()
    if env_bin:
        return env_bin
    candidate = paths.home / ".local" / "bin" / "collie"
    if candidate.is_file() and os.access(str(candidate), os.X_OK):
        return str(candidate)
    found = shutil.which("collie")
    return found or "collie"


def _escape_template_braces(text: str) -> str:
    """Neutralize raw `{{` / `}}` from historical chat/task text so generated skeleton passes static checks."""
    return text.replace("{{", "{ {").replace("}}", "} }")


def _slugify_step_id(raw: str, prefix: str, used: Set[str]) -> str:
    cleaned = re.sub(r"[^a-z0-9_-]+", "_", (raw or "").lower()).strip("_-")
    if not cleaned or not re.match(r"^[a-z0-9]", cleaned):
        cleaned = prefix
    cand = cleaned[:48]
    if not ID_RE.fullmatch(cand):
        cand = prefix
    base = cand
    n = 2
    while cand in used:
        suffix = f"_{n}"
        cand = f"{base[: 60 - len(suffix)]}{suffix}"
        n += 1
    used.add(cand)
    return cand


def _parse_worker_show_text(worker_name: str, text: str) -> Dict[str, Any]:
    """Deterministically parse `collie show <worker_name>` text output."""
    info: Dict[str, Any] = {
        "worker": worker_name,
        "worker_kind": None,
        "model": None,
        "label": None,
        "topic": None,
        "machine": None,
        "cwd": None,
        "skills": [],
        "created_at": None,
        "task_summary": "",
        "last_report": "",
    }
    lines = text.splitlines()
    mode: Optional[str] = None
    task_lines: List[str] = []
    report_lines: List[str] = []

    for line in lines:
        stripped = line.strip()
        if mode is None:
            m_hdr = re.match(r"^worker\s+(\S+)\s+\(([^)]+)\)", stripped)
            if m_hdr:
                kind_part = m_hdr.group(2).strip()
                if "/" in kind_part:
                    k, m = [p.strip() for p in kind_part.split("/", 1)]
                    info["worker_kind"] = k or None
                    info["model"] = m or None
                else:
                    info["worker_kind"] = kind_part or None
                continue
            if stripped.startswith("label:"):
                info["label"] = stripped.split(":", 1)[1].strip() or None
                continue
            if stripped.startswith("topic:"):
                info["topic"] = stripped.split(":", 1)[1].strip() or None
                continue
            if stripped.startswith("model:"):
                info["model"] = stripped.split(":", 1)[1].strip() or None
                continue
            if stripped.startswith("skills:"):
                raw_sk = stripped.split(":", 1)[1].strip()
                info["skills"] = [s.strip() for s in re.split(r"[,，\s]+", raw_sk) if s.strip()]
                continue
            if "machine:" in stripped:
                m_mach = re.search(r"\bmachine:\s*(\S+)", stripped)
                if m_mach:
                    mach = m_mach.group(1).strip()
                    if mach and mach not in ("hub", "local", "-"):
                        info["machine"] = mach
            if "cwd:" in stripped:
                m_cwd = re.search(r"\bcwd:\s*(\S+)", stripped)
                if m_cwd:
                    cwd_val = m_cwd.group(1).strip()
                    if cwd_val and not cwd_val.endswith("/.collie/router"):
                        info["cwd"] = cwd_val
            if "model:" in stripped and not info["model"]:
                m_mod = re.search(r"\bmodel:\s*(\S+)", stripped)
                if m_mod:
                    info["model"] = m_mod.group(1).strip()
            if stripped.startswith("created:"):
                info["created_at"] = stripped.split(":", 1)[1].strip()
                continue
            if stripped == "task:":
                mode = "task"
                continue
            if re.match(r"^last report\b.*:$", stripped):
                mode = "report"
                continue
        elif mode == "task":
            if re.match(r"^last report\b.*:$", stripped):
                mode = "report"
                continue
            if stripped.startswith("(task folded:") or stripped.startswith("transcript:") or stripped.startswith("follow-up:"):
                mode = None
                continue
            if stripped:
                task_lines.append(stripped)
        elif mode == "report":
            if stripped.startswith("transcript:") or stripped.startswith("follow-up:"):
                mode = None
                continue
            if stripped:
                report_lines.append(stripped)

    # Also detect skill names mentioned in task text like `skill: foo` or `skills: [...]`
    full_task = " ".join(task_lines).strip()
    if not info["skills"] and full_task:
        found_skills = re.findall(r"(?:skill[s]?[:：]\s*|/skills/)([a-z0-9][a-z0-9_-]{1,40})", full_task, re.I)
        if found_skills:
            info["skills"] = list(dict.fromkeys(found_skills))

    info["task_summary"] = full_task[:320]
    info["last_report"] = " ".join(report_lines).strip()[:280]
    return info


def _parse_topic_decisions(text: str) -> List[Dict[str, Any]]:
    """Deterministically extract human decision points (`options:` / `pick:`) from `collie show --same-topic`."""
    decisions: List[Dict[str, Any]] = []
    entry_re = re.compile(r"^\s*\[(e\d+)\]\s+(\S+)\s+role:\s*(\S+)(?:\s+topic:\s*(.+))?$")
    blocks: List[Dict[str, Any]] = []
    cur: Optional[Dict[str, Any]] = None

    for line in text.splitlines():
        m = entry_re.match(line)
        if m:
            if cur is not None:
                blocks.append(cur)
            cur = {
                "entry_id": m.group(1),
                "at": m.group(2),
                "role": m.group(3),
                "topic": (m.group(4) or "").strip(),
                "options": [],
                "pick": None,
                "lines": [],
            }
            continue
        if cur is None:
            continue
        s = line.strip()
        if s.startswith("options:"):
            raw_opts = s.split(":", 1)[1].strip()
            opts = [o.strip() for o in raw_opts.split("|") if o.strip()]
            cur["options"] = opts
        elif s.startswith("pick:"):
            cur["pick"] = s.split(":", 1)[1].strip()
        elif s and not s.startswith(("in_reply_to:", "files:", "```")):
            cur["lines"].append(s)

    if cur is not None:
        blocks.append(cur)

    for b in blocks:
        if len(b["options"]) >= 2:
            prompt_excerpt = " ".join(b["lines"][:3]).strip()[:240] or "请确认下一步决策："
            decisions.append(
                {
                    "entry_id": b["entry_id"],
                    "at": b["at"],
                    "options": b["options"],
                    "pick": b["pick"],
                    "prompt_summary": prompt_excerpt,
                }
            )
    return decisions


def collect_from_topic(
    paths: RuntimePaths,
    cfg: RunnerConfig,
    topic: str,
    wf_id: str,
    *,
    limit: int = 30,
    collie_bin: Optional[str] = None,
    cmd_runner: Optional[Callable[[Sequence[str]], Tuple[int, str, str]]] = None,
    name: Optional[str] = None,
    note: Optional[str] = None,
    overwrite: bool = False,
    updated_by: str = "from-topic",
) -> Dict[str, Any]:
    """Deterministic trajectory collector (ZERO LLM calls): collie search + collie show -> skeleton draft."""
    clean_topic = str(topic or "").strip()
    if not clean_topic:
        raise DraftError("Topic 名称不能为空", code="invalid_topic")
    wid = _validate_wf_id(wf_id)
    eff_limit = max(1, min(50, int(limit)))

    runner = cmd_runner or _default_cmd_runner
    cli = _resolve_collie_bin(paths, collie_bin)

    # 1. Search topic entries
    rc_topic, out_topic, err_topic = runner(
        [cli, "search", "--scope", "topic", "--limit", str(eff_limit), "--json", clean_topic]
    )
    topic_results: List[Dict[str, Any]] = []
    if rc_topic == 0 and out_topic.strip():
        try:
            parsed = json.loads(out_topic)
            if isinstance(parsed, Mapping) and isinstance(parsed.get("results"), list):
                topic_results = [r for r in parsed["results"] if isinstance(r, Mapping)]
        except ValueError:
            topic_results = []

    # 2. Search workers associated with this topic
    rc_workers, out_workers, _ = runner(
        [cli, "search", "--scope", "worker", "--limit", str(eff_limit), "--json", clean_topic]
    )
    worker_results: List[Dict[str, Any]] = []
    if rc_workers == 0 and out_workers.strip():
        try:
            parsed = json.loads(out_workers)
            if isinstance(parsed, Mapping) and isinstance(parsed.get("results"), list):
                worker_results = [r for r in parsed["results"] if isinstance(r, Mapping)]
        except ValueError:
            worker_results = []

    if rc_topic != 0 and rc_workers != 0 and not topic_results and not worker_results:
        raise DraftError(
            f"调用 collie search 失败: {(err_topic or 'collie CLI 不可用').strip()}",
            code="collie_cli_error",
        )

    # Collect unique worker entries sorted chronologically
    worker_candidates: List[Dict[str, Any]] = []
    seen_workers: Set[str] = set()
    for item in worker_results:
        route = item.get("route") if isinstance(item.get("route"), Mapping) else {}
        wname = str(route.get("worker") or item.get("id") or "").strip()
        if not wname or wname in seen_workers:
            continue
        seen_workers.add(wname)
        worker_candidates.append(
            {
                "worker": wname,
                "title": str(item.get("title") or wname).strip(),
                "at": str(route.get("created_at") or item.get("at") or ""),
                "snippet": str(item.get("snippet") or "").strip(),
            }
        )
    worker_candidates.sort(key=lambda w: w["at"])

    # 3. Inspect each worker via `collie show <worker>`
    worker_records: List[Dict[str, Any]] = []
    exact_topic_workers: List[Dict[str, Any]] = []
    for cand in worker_candidates[:eff_limit]:
        rc_w, out_w, _ = runner([cli, "show", cand["worker"]])
        parsed_w = _parse_worker_show_text(cand["worker"], out_w) if rc_w == 0 and out_w.strip() else {
            "worker": cand["worker"],
            "worker_kind": None,
            "model": None,
            "label": cand["title"],
            "topic": None,
            "machine": None,
            "cwd": None,
            "skills": [],
            "created_at": cand["at"],
            "task_summary": cand["snippet"][:320],
            "last_report": "",
        }
        if not parsed_w.get("label"):
            parsed_w["label"] = cand["title"]
        if not parsed_w.get("task_summary"):
            parsed_w["task_summary"] = cand["snippet"][:320]
        parsed_w["at"] = cand["at"] or parsed_w.get("created_at") or ""
        worker_records.append(parsed_w)
        if parsed_w.get("topic") and parsed_w["topic"] == clean_topic:
            exact_topic_workers.append(parsed_w)

    if exact_topic_workers:
        worker_records = exact_topic_workers

    # 4. Inspect topic entries via `collie show --same-topic` for human decision points
    entry_ids: List[str] = []
    for item in topic_results:
        route = item.get("route") if isinstance(item.get("route"), Mapping) else {}
        item_topic = str(route.get("topic") or item.get("title") or item.get("id") or "").strip()
        eid = str(route.get("entry") or "").strip()
        if eid and eid not in entry_ids:
            if item_topic == clean_topic or not entry_ids:
                entry_ids.append(eid)

    decisions: List[Dict[str, Any]] = []
    seen_decision_ids: Set[str] = set()
    for eid in entry_ids[:2]:
        rc_e, out_e, _ = runner([cli, "show", "--same-topic", "-C", "10", eid])
        if rc_e == 0 and out_e.strip():
            for dec in _parse_topic_decisions(out_e):
                if dec["entry_id"] not in seen_decision_ids:
                    seen_decision_ids.add(dec["entry_id"])
                    decisions.append(dec)
    decisions.sort(key=lambda d: str(d.get("at") or ""))

    if not worker_records and not decisions and not topic_results:
        raise DraftError(
            f"未在 Topic {clean_topic!r} 中找到可用历史轨迹（0 个相关记录与 Worker）",
            code="empty_topic",
        )

    # 5. Build deterministic valid skeleton workflow
    events: List[Tuple[str, str, Dict[str, Any]]] = []
    for idx, w in enumerate(worker_records):
        events.append((str(w.get("at") or f"0_{idx:04d}"), "worker", w))
    for idx, d in enumerate(decisions):
        events.append((str(d.get("at") or f"1_{idx:04d}"), "decision", d))
    events.sort(key=lambda item: item[0])

    steps: List[Dict[str, Any]] = []
    used_step_ids: Set[str] = set()
    prev_step_id: Optional[str] = None
    valid_kinds = set(get_valid_worker_kinds())

    for _, etype, payload in events:
        if etype == "worker":
            sid = _slugify_step_id(payload["worker"], f"step_{len(steps) + 1}", used_step_ids)
            raw_kind = str(payload.get("worker_kind") or "").strip()
            wkind = (
                raw_kind
                if raw_kind and (raw_kind in valid_kinds or is_valid_worker_kind(raw_kind))
                else cfg.default_worker_kind
            )
            title = str(payload.get("label") or payload["worker"]).strip()[:80]
            task_excerpt = _escape_template_braces(
                str(payload.get("task_summary") or f"执行任务：{title}").strip()
            )
            step: Dict[str, Any] = {
                "id": sid,
                "title": title,
                "type": "auto",
                "needs": [prev_step_id] if prev_step_id else [],
                "safety": "read_only",
                "worker_kind": wkind,
                "effort": cfg.default_effort,
                "timeout_sec": cfg.default_timeout_sec,
                "prompt": (
                    f"目标：`{{{{ inputs.target }}}}`\n"
                    f"历史轨迹摘要（源 Worker `{payload['worker']}`）：{task_excerpt}\n"
                    f"请完成该步骤并将结构化结果写入 `{{{{ steps.{sid}.artifact_path }}}}/output.json`。"
                ),
            }
            if payload.get("model"):
                step["model"] = str(payload["model"])
            if payload.get("cwd"):
                step["cwd"] = str(payload["cwd"])
            if payload.get("machine"):
                step["machine"] = str(payload["machine"])
            if payload.get("skills"):
                step["skills"] = list(payload["skills"])
            steps.append(step)
            prev_step_id = sid
        else:
            sid = _slugify_step_id(f"gate_{payload['entry_id']}", f"gate_{len(steps) + 1}", used_step_ids)
            dedup_opts: List[Dict[str, str]] = []
            seen_lbl: Set[str] = set()
            for opt_lbl in payload["options"]:
                clean_lbl = opt_lbl.strip()[:80]
                if clean_lbl and clean_lbl not in seen_lbl:
                    seen_lbl.add(clean_lbl)
                    dedup_opts.append({"label": clean_lbl})
            if len(dedup_opts) < 2:
                dedup_opts = [{"label": "批准继续"}, {"label": "暂缓中止"}]
            prompt_text = _escape_template_braces(payload.get("prompt_summary") or "请确认下一步决策：")
            steps.append(
                {
                    "id": sid,
                    "title": f"人工拍板 ({payload['entry_id']})",
                    "type": "gate",
                    "needs": [prev_step_id] if prev_step_id else [],
                    "safety": "read_only",
                    "prompt": f"针对 `{{{{ inputs.target }}}}` 进行人工确认：\n{prompt_text}",
                    "options": dedup_opts,
                }
            )
            prev_step_id = sid

    # Minimal valid skeleton if topic existed in search results but had 0 workers & 0 decisions
    if not steps:
        steps = [
            {
                "id": "analyze_topic",
                "title": f"执行 {clean_topic[:40]} 主流程",
                "type": "auto",
                "needs": [],
                "safety": "read_only",
                "worker_kind": cfg.default_worker_kind,
                "effort": cfg.default_effort,
                "timeout_sec": cfg.default_timeout_sec,
                "prompt": (
                    f"基于 Topic「{_escape_template_braces(clean_topic)}」处理目标 `{{{{ inputs.target }}}}`，"
                    "并将结果写入 `{{ steps.analyze_topic.artifact_path }}/output.json`。"
                ),
            },
            {
                "id": "confirm_gate",
                "title": "人工验收拍板",
                "type": "gate",
                "needs": ["analyze_topic"],
                "safety": "read_only",
                "prompt": "请审核 `{{ steps.analyze_topic.summary }}` 并拍板：",
                "options": [
                    {"label": "确认通过"},
                    {"label": "退回返工"},
                ],
            },
        ]

    wf_doc: Dict[str, Any] = {
        "id": wid,
        "name": (name or "").strip() or f"{clean_topic} 工作流",
        "version": "0.1.0",
        "description": f"从 Topic「{clean_topic}」历史轨迹确定性抽取的初始草案骨架",
        "tags": ["from-topic"],
        "inputs": {
            "target": {
                "type": "string",
                "required": True,
                "description": f"执行目标（来源 Topic：{clean_topic}）",
            }
        },
        "steps": steps,
    }

    change_note_text = (
        note.strip()
        if isinstance(note, str) and note.strip()
        else f"从 Topic「{clean_topic}」抽取（{len(worker_records)} 个 Worker，{len(decisions)} 个决策点）"
    )
    created = create_draft(
        paths,
        cfg,
        wid,
        spec_dict=wf_doc,
        origin_topic=clean_topic,
        change_note=change_note_text,
        updated_by=updated_by,
        overwrite=overwrite,
    )
    created["trajectory"] = {
        "topic": clean_topic,
        "topic_entries_found": len(topic_results),
        "workers": worker_records,
        "decisions": decisions,
    }
    return created

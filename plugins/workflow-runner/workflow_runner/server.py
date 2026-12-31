"""Loopback-only stdlib HTTP server for Collie Workflow Runner visual DAG editor & run dashboard.

Security & Collie invariants:
- Binds strictly to 127.0.0.1 (never 0.0.0.0).
- Browsing & polling endpoints (GET) are strictly read-only against SQLite and disk,
  and NEVER wake Collie Router or write to herd.db.
- Strict path traversal & symlink defense (dir_fd + O_NOFOLLOW) for workflow YAML files and run artifacts.
- Direct API authentication guard (Collie Hub trusted proxy OR owner token) + strict same-origin mutation checks.
- Strict CSP (`style-src 'self'`), X-Content-Type-Options, Referrer-Policy, zero external CDN dependencies.
"""

from __future__ import annotations

import contextlib
import errno
import fcntl
import hashlib
import hmac
import ipaddress
import json
import os
import re
import secrets
import stat
import threading
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, Iterator, List, Mapping, Optional, Tuple
from urllib.parse import parse_qs, unquote, urlsplit

from . import __version__
from . import proxy_guard
from .config import ConfigError, RunnerConfig, load_config
from .drafts import (
    DraftError,
    DraftValidationError,
    approve_draft as drafts_approve,
    build_run_url,
    create_draft as drafts_create,
    discard_draft as drafts_discard,
    get_draft as drafts_get,
    list_drafts as drafts_list,
    patch_draft as drafts_patch,
    reject_draft as drafts_reject,
)
from .engine import EngineConflictError, EngineError, WorkflowEngine
from .engines import discover_engines
from .executor import (
    WorkflowDispatcher,
    reconcile_cancelled_worker_stops,
    stop_cancelled_workers,
    stop_workers,
)
from .expressions import ExpressionError
from .hook import notify_draft_feedback, notify_router, read_collie_token, should_notify_router
from .paths import RuntimePaths, ensure_runtime_dirs, resolve_paths
from .render import render_collie_steps
from .schema import (
    ID_RE,
    RUN_ID_RE,
    VALID_RUN_STATUSES,
    InputValidationError,
    WorkflowSpec,
    WorkflowValidationError,
    collect_workflow_warnings,
    compute_dag_layout,
    discover_workflows,
    load_workflow_file,
    parse_workflow_dict,
    parse_workflow_yaml,
    serialize_workflow_draft_yaml,
    serialize_workflow_yaml,
    validate_run_id,
)
from .store import WorkflowStore

PLUGIN_ID = "workflow-runner"
PREFIX = f"/plugins/{PLUGIN_ID}"
PLUGIN_ROOT = Path(__file__).resolve().parent.parent
STATIC_DIR = PLUGIN_ROOT / "static"
BUILTIN_WORKFLOWS_DIR = PLUGIN_ROOT / "workflows"

ASSETS: Dict[str, Tuple[str, str]] = {
    "/": ("index.html", "text/html"),
    "/index.html": ("index.html", "text/html"),
    "/style.css": ("style.css", "text/css"),
    "/appearance.js": ("appearance.js", "text/javascript"),
    "/dag.js": ("dag.js", "text/javascript"),
    "/review.js": ("review.js", "text/javascript"),
    "/app.js": ("app.js", "text/javascript"),
    "/icon.svg": ("icon.svg", "image/svg+xml"),
}

MAX_BODY_BYTES = 512 * 1024
MAX_ARTIFACT_BYTES = 256 * 1024
MAX_DOWNLOAD_BYTES = 16 * 1024 * 1024
DOWNLOAD_CHUNK_BYTES = 64 * 1024
REDACTED_EVENT_PAYLOAD_KEYS = frozenset({"claim_id", "provided_claim_id", "request_id"})
STEP_ID_RE = ID_RE
ARTIFACT_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
SAFE_YAML_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:yaml|yml)$", re.I)
CHALLENGE_RE = re.compile(r"^[0-9a-f]{32}$")
LOOPBACK_HOST_RE = re.compile(r"^(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$", re.I)

# Workflow Runner uses exclusively relative URLs (./, api/...), so strict `script-src 'self'`
# works across Collie Hub upgrades without hardcoding a brittle proxy-shim SHA-256 hash.
# Operators who explicitly wish to allowlist a specific Hub inline shim may set COLLIE_WF_HUB_SCRIPT_HASH.
_CSP_HASH_RE = re.compile(r"^'sha(?:256|384|512)-[A-Za-z0-9+/=]{32,128}'$")


def _optional_hub_script_hash() -> Optional[str]:
    raw = (os.environ.get("COLLIE_WF_HUB_SCRIPT_HASH") or "").strip()
    if raw and _CSP_HASH_RE.fullmatch(raw):
        return raw
    return None


class RequestError(Exception):
    def __init__(self, status: int, message: str, *, code: Optional[str] = None, details: Any = None):
        self.status = status
        self.code = code
        self.details = details
        super().__init__(message)


def _content_etag(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:24]


def _fsync_dir(directory: Path) -> None:
    try:
        dfd = os.open(directory, os.O_RDONLY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
    except OSError:
        pass


def _parse_http_origin(raw: str) -> Optional[Tuple[str, str, str]]:
    """Validate an Origin header value and return (normalized_origin, netloc_lower, hostname_lower)."""
    s = (raw or "").strip()
    if not s or s.lower() == "null":
        return None
    parts = urlsplit(s)
    scheme = parts.scheme.lower()
    if scheme not in ("http", "https"):
        return None
    if not parts.netloc or parts.username is not None or parts.password is not None:
        return None
    if parts.path != "" or parts.query or parts.fragment:
        return None
    hostname = (parts.hostname or "").lower()
    if not hostname:
        return None
    netloc = parts.netloc.lower()
    return f"{scheme}://{netloc}", netloc, hostname


def _parse_http_referer_origin(raw: str) -> Optional[Tuple[str, str, str]]:
    """Extract (normalized_origin, netloc_lower, hostname_lower) from a Referer URL."""
    s = (raw or "").strip()
    if not s:
        return None
    parts = urlsplit(s)
    scheme = parts.scheme.lower()
    if scheme not in ("http", "https"):
        return None
    if not parts.netloc or parts.username is not None or parts.password is not None:
        return None
    hostname = (parts.hostname or "").lower()
    if not hostname:
        return None
    netloc = parts.netloc.lower()
    return f"{scheme}://{netloc}", netloc, hostname


def _is_loopback_host(hostname: str) -> bool:
    h = (hostname or "").strip().lower().strip("[]")
    if not h:
        return False
    if h == "localhost":
        return True
    try:
        return bool(ipaddress.ip_address(h).is_loopback)
    except ValueError:
        return False


def _allowed_proxy_hosts(
    host: str,
    x_forwarded_host: Optional[str],
    forwarded: Optional[str],
) -> set[str]:
    allowed: set[str] = set()
    if host:
        allowed.add(host.strip().lower())
    if x_forwarded_host:
        for item in x_forwarded_host.split(","):
            cand = item.strip().lower()
            if cand and " " not in cand and "/" not in cand:
                allowed.add(cand)
    if forwarded:
        for m in re.finditer(r'(?:^|[;,\s])host=("?)([^";,\s]+)\1', forwarded, re.I):
            cand = m.group(2).strip().lower()
            if cand and "/" not in cand:
                allowed.add(cand)
    return allowed


def _safe_workflow_path(workflows_dir: Path, wf_id: str) -> Path:
    if not isinstance(wf_id, str) or not ID_RE.fullmatch(wf_id):
        raise RequestError(400, f"工作流 ID 非法: {wf_id!r}（仅允许小写字母、数字、连字符和下划线）")
    root = workflows_dir.expanduser().resolve()
    target = (root / f"{wf_id}.yaml").resolve()
    if target.parent != root or target.name != f"{wf_id}.yaml":
        raise RequestError(400, "工作流路径越界")
    if target.is_symlink():
        raise RequestError(400, "拒绝访问符号链接工作流文件")
    return target


def _resolve_managed_workflow(
    workflows_dir: Path,
    wf_ref: str,
    cfg: RunnerConfig,
) -> Tuple[Optional[Path], Optional[WorkflowSpec], Optional[str]]:
    """Unified managed-directory workflow resolver.

    1. Resolves valid workflows strictly by internal parsed `id:` (never returns wrong file on filename mismatch).
    2. For broken/invalid YAML files (including non-ID_RE filenames like `My_Bad.yaml`), resolves by
       exact basename or stem only when no valid workflow owns that ID.
    Returns (path, valid_spec_or_none, raw_error_or_none).
    """
    if not isinstance(wf_ref, str) or not wf_ref.strip() or "/" in wf_ref or "\\" in wf_ref or ".." in wf_ref:
        raise RequestError(400, f"工作流标识非法: {wf_ref!r}")
    ref = wf_ref.strip()
    is_valid_id = bool(ID_RE.fullmatch(ref))
    is_valid_filename = bool(SAFE_YAML_NAME_RE.fullmatch(ref))
    if not is_valid_id and not is_valid_filename:
        raise RequestError(400, f"工作流 ID 非法: {wf_ref!r}")

    root = workflows_dir.expanduser().resolve()
    if not root.is_dir():
        return None, None, None

    # Check if an exact symlink exists for this ref
    for cand_name in ([ref] if is_valid_filename else [f"{ref}.yaml", f"{ref}.yml"]):
        cand = root / cand_name
        if cand.is_symlink():
            raise RequestError(400, "拒绝访问符号链接工作流文件")

    specs, errors = discover_workflows(
        root,
        default_worker_kind=cfg.default_worker_kind,
        default_effort=cfg.default_effort,
        default_timeout_sec=cfg.default_timeout_sec,
        default_stall_timeout_sec=cfg.default_stall_timeout_sec,
    )

    if is_valid_id:
        for spec in specs:
            if spec.id == ref and spec.source_path:
                return Path(spec.source_path).resolve(), spec, None

    # Fallback: match an invalid YAML file by filename (or stem when ID_RE matched)
    for err in errors:
        p = Path(err["path"])
        if p.is_symlink():
            if p.name == ref or p.stem == ref:
                raise RequestError(400, "拒绝访问符号链接工作流文件")
            continue
        if p.parent.resolve() != root:
            continue
        if p.name == ref or (is_valid_id and p.stem == ref):
            return p.resolve(), None, err["error"]

    return None, None, None


@contextlib.contextmanager
def _workflows_lock(state_dir: Path) -> Iterator[None]:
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


def _atomic_write_text(path: Path, text: str, *, exclusive: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_symlink():
        raise RequestError(400, "拒绝覆盖符号链接文件")
    if exclusive:
        try:
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
        except FileExistsError:
            raise RequestError(409, f"工作流文件已存在: {path.name}") from None
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(text)
                fh.flush()
                os.fsync(fh.fileno())
            _fsync_dir(path.parent)
        except Exception:
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass
            raise
        return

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


def _open_verified_artifact_dir(
    runs_root: Path,
    artifact_dir_str: str,
    *,
    expected_run_id: Optional[str] = None,
    expected_step_id: Optional[str] = None,
) -> int:
    """Step through artifact_dir_str from runs_root using dir_fd + O_NOFOLLOW | O_DIRECTORY.

    Never resolves symlinks on artifact_dir_str before traversal so cross-run symlinks
    (e.g. runs/run-a/step/attempt-1 -> runs/run-b/...) are unconditionally blocked by ELOOP.
    """
    if not isinstance(artifact_dir_str, str) or not artifact_dir_str or "\x00" in artifact_dir_str:
        raise RequestError(404, "产物目录不存在")
    if any(seg in (".", "..") for seg in artifact_dir_str.replace("\\", "/").split("/")):
        raise RequestError(400, "产物目录路径包含非法跳转")

    raw_root = runs_root.expanduser()
    root = raw_root.resolve()
    raw_art = Path(artifact_dir_str).expanduser()
    if any(part in (".", "..") for part in raw_art.parts):
        raise RequestError(400, "产物目录路径越界")

    rel: Optional[Path] = None
    for base in (root, raw_root):
        try:
            rel = raw_art.relative_to(base)
            break
        except ValueError:
            continue
    if rel is None or len(rel.parts) < 2:
        raise RequestError(404, "产物目录不存在")

    rel_parts = rel.parts
    if expected_run_id is not None and rel_parts[0] != expected_run_id:
        raise RequestError(400, "产物目录不属于当前 Run")
    if expected_step_id is not None and rel_parts[1] != expected_step_id:
        raise RequestError(400, "产物目录不属于当前步骤")
    for part in rel_parts:
        if not part or part in (".", "..") or "/" in part or "\\" in part:
            raise RequestError(400, "产物目录路径段非法")

    dir_flags = os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_DIRECTORY", 0)
    try:
        cur_fd = os.open(root, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    except FileNotFoundError:
        raise RequestError(404, "产物目录不存在") from None
    except NotADirectoryError:
        raise RequestError(404, "产物目录不存在") from None
    except OSError as exc:
        raise RequestError(400, f"无法打开产物根目录: {exc}") from exc

    for part in rel_parts:
        try:
            nxt_fd = os.open(part, dir_flags, dir_fd=cur_fd)
        except FileNotFoundError:
            os.close(cur_fd)
            raise RequestError(404, "产物目录不存在") from None
        except NotADirectoryError:
            os.close(cur_fd)
            raise RequestError(400, "产物目录路径包含非法节点或符号链接") from None
        except OSError as exc:
            os.close(cur_fd)
            if exc.errno == errno.ELOOP:
                raise RequestError(400, "拒绝访问符号链接产物目录") from None
            raise RequestError(400, f"无法打开产物目录: {exc}") from exc
        os.close(cur_fd)
        cur_fd = nxt_fd
    return cur_fd


def _list_step_artifacts(
    runs_root: Path,
    artifact_dir_str: str,
    *,
    expected_run_id: Optional[str] = None,
    expected_step_id: Optional[str] = None,
) -> List[Dict[str, Any]]:
    """Safely enumerate non-symlink regular files inside a step's verified artifact directory fd."""
    if not artifact_dir_str:
        return []
    try:
        dfd = _open_verified_artifact_dir(
            runs_root,
            artifact_dir_str,
            expected_run_id=expected_run_id,
            expected_step_id=expected_step_id,
        )
    except RequestError:
        return []
    try:
        files: List[Dict[str, Any]] = []
        for name in sorted(os.listdir(dfd)):
            if name.startswith("."):
                continue
            if not ARTIFACT_NAME_RE.fullmatch(name) or ".." in name:
                continue
            try:
                st = os.lstat(name, dir_fd=dfd)
            except OSError:
                continue
            if not stat.S_ISREG(st.st_mode):
                continue
            files.append(
                {
                    "name": name,
                    "size": st.st_size,
                    "mtime": int(st.st_mtime),
                }
            )
        return files
    except OSError:
        return []
    finally:
        os.close(dfd)


def _read_step_artifact(
    runs_root: Path,
    artifact_dir_str: str,
    filename: str,
    *,
    expected_run_id: Optional[str] = None,
    expected_step_id: Optional[str] = None,
    max_bytes: int = MAX_ARTIFACT_BYTES,
) -> Dict[str, Any]:
    if not ARTIFACT_NAME_RE.fullmatch(filename) or ".." in filename:
        raise RequestError(400, "产物文件名无效")
    dfd = _open_verified_artifact_dir(
        runs_root,
        artifact_dir_str,
        expected_run_id=expected_run_id,
        expected_step_id=expected_step_id,
    )
    try:
        try:
            fd = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=dfd)
        except FileNotFoundError:
            raise RequestError(404, f"产物文件不存在: {filename}") from None
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                raise RequestError(400, "拒绝读取符号链接产物文件") from None
            raise RequestError(400, f"拒绝读取产物文件: {exc}") from exc
        with os.fdopen(fd, "rb") as fh:
            info = os.fstat(fh.fileno())
            if not stat.S_ISREG(info.st_mode):
                raise RequestError(400, "产物不是普通文件")
            raw = fh.read(max_bytes + 1)
    finally:
        os.close(dfd)

    truncated = len(raw) > max_bytes
    data = raw[:max_bytes]
    text = data.decode("utf-8", errors="replace")
    parsed_json = None
    if filename.endswith(".json") and not truncated:
        try:
            parsed_json = json.loads(text)
        except ValueError:
            parsed_json = None
    return {
        "name": filename,
        "size": info.st_size,
        "truncated": truncated,
        "max_bytes": max_bytes,
        "content": text,
        "json": parsed_json,
    }


def _open_step_artifact_download(
    runs_root: Path,
    artifact_dir_str: str,
    filename: str,
    *,
    expected_run_id: Optional[str] = None,
    expected_step_id: Optional[str] = None,
    max_bytes: int = MAX_DOWNLOAD_BYTES,
) -> Tuple[int, str, int]:
    """Open a verified non-symlink regular artifact file for binary streaming download.

    Enforces `max_bytes` strictly with HTTP 413 Payload Too Large (never silently truncates).
    Caller takes ownership of the returned file descriptor and must close it.
    """
    if not ARTIFACT_NAME_RE.fullmatch(filename) or ".." in filename:
        raise RequestError(400, "产物文件名无效")
    dfd = _open_verified_artifact_dir(
        runs_root,
        artifact_dir_str,
        expected_run_id=expected_run_id,
        expected_step_id=expected_step_id,
    )
    try:
        try:
            fd = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=dfd)
        except FileNotFoundError:
            raise RequestError(404, f"产物文件不存在: {filename}") from None
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                raise RequestError(400, "拒绝下载符号链接产物文件") from None
            raise RequestError(400, f"拒绝读取产物文件: {exc}") from exc
    finally:
        os.close(dfd)

    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise RequestError(400, "产物不是普通文件")
        if info.st_size > max_bytes:
            raise RequestError(
                413,
                f"产物文件过大（{info.st_size} 字节，下载上限 {max_bytes // (1024 * 1024)} MiB），请直接从本地产物目录读取",
                code="payload_too_large",
            )
        return fd, filename, int(info.st_size)
    except Exception:
        os.close(fd)
        raise


def _workflow_summary(spec: WorkflowSpec) -> Dict[str, Any]:
    dag = compute_dag_layout(spec)
    return {
        "id": spec.id,
        "name": spec.name,
        "version": spec.version,
        "status": spec.status,
        "execution_mode": spec.execution_mode,
        "description": spec.description,
        "tags": list(spec.tags),
        "source_path": spec.source_path,
        "input_count": len(spec.inputs),
        "stats": dag["stats"],
    }


def _starter_workflow_dict(wf_id: str, name: str) -> Dict[str, Any]:
    return {
        "id": wf_id,
        "name": name or wf_id,
        "version": "0.1.0",
        "description": "通过 Workflow Runner 可视化编辑器创建的工作流",
        "tags": ["custom"],
        "inputs": {
            "target": {
                "type": "string",
                "required": True,
                "description": "目标对象标识",
            }
        },
        "steps": [
            {
                "id": "collect_context",
                "title": "信息采集与分析",
                "type": "auto",
                "needs": [],
                "safety": "read_only",
                "worker_kind": "claude",
                "effort": "high",
                "max_retries": 0,
                "prompt": "请对目标 `{{ inputs.target }}` 进行只读核查，并将结果写入 `{{ steps.collect_context.artifact_path }}/output.json`。",
            },
            {
                "id": "review_gate",
                "title": "人工拍板确认",
                "type": "gate",
                "needs": ["collect_context"],
                "safety": "read_only",
                "prompt": "已完成 `{{ inputs.target }}` 的分析：{{ steps.collect_context.summary }}\n请确认后续动作：",
                "options": [
                    {"label": "批准继续", "description": "进入下一步执行"},
                    {"label": "中止结束", "description": "跳过后续步骤并结束"},
                ],
            },
            {
                "id": "finalize_report",
                "title": "汇总交付结论",
                "type": "auto",
                "needs": ["review_gate"],
                "when": "{{ steps.review_gate.choice == '批准继续' }}",
                "safety": "local_write",
                "worker_kind": "claude",
                "effort": "medium",
                "max_retries": 0,
                "prompt": "根据人工决策 `{{ steps.review_gate.choice }}` 整理最终报告并写入 `{{ steps.finalize_report.artifact_path }}/output.json`。",
            },
        ],
    }


def _load_builtin_templates(cfg: RunnerConfig) -> List[Dict[str, Any]]:
    templates: List[Dict[str, Any]] = [
        {
            "id": "starter",
            "name": "空白三步基础模板（采集 → 卡点 → 归档）",
            "description": "极简 3 步起点，适合快速从零编排自定义工作流。",
            "tags": ["starter"],
            "step_count": 3,
            "gate_count": 1,
        }
    ]
    if BUILTIN_WORKFLOWS_DIR.is_dir():
        for p in sorted(BUILTIN_WORKFLOWS_DIR.glob("*.yaml")):
            if p.is_symlink() or not p.is_file():
                continue
            try:
                spec = load_workflow_file(
                    p,
                    default_worker_kind=cfg.default_worker_kind,
                    default_effort=cfg.default_effort,
                    default_timeout_sec=cfg.default_timeout_sec,
        default_stall_timeout_sec=cfg.default_stall_timeout_sec,
                )
                templates.append(
                    {
                        "id": spec.id,
                        "name": spec.name,
                        "description": spec.description,
                        "tags": list(spec.tags),
                        "step_count": len(spec.steps),
                        "gate_count": sum(1 for s in spec.steps if s.type == "gate"),
                    }
                )
            except WorkflowValidationError:
                continue
    return templates


def _build_template_workflow_dict(template_id: str, wf_id: str, name: str, cfg: RunnerConfig) -> Dict[str, Any]:
    tpl = (template_id or "starter").strip()
    if tpl == "starter":
        return _starter_workflow_dict(wf_id, name)
    if not ID_RE.fullmatch(tpl):
        raise RequestError(400, f"无效模板 ID: {tpl!r}")
    src = (BUILTIN_WORKFLOWS_DIR / f"{tpl}.yaml").resolve()
    if src.parent != BUILTIN_WORKFLOWS_DIR.resolve() or not src.is_file() or src.is_symlink():
        raise RequestError(404, f"未找到内置模板: {tpl!r}")
    spec = load_workflow_file(
        src,
        default_worker_kind=cfg.default_worker_kind,
        default_effort=cfg.default_effort,
        default_timeout_sec=cfg.default_timeout_sec,
        default_stall_timeout_sec=cfg.default_stall_timeout_sec,
    )
    doc = spec.to_edit_dict()
    doc["id"] = wf_id
    doc["name"] = name or spec.name
    doc.pop("source_path", None)
    doc.pop("topo_order", None)
    return doc


class WorkflowApp:
    """Stateless-per-request application facade over WorkflowEngine and workflows_dir."""

    def __init__(
        self,
        *,
        paths: Optional[RuntimePaths] = None,
        instance_id: Optional[str] = None,
        api_token: Optional[str] = None,
        require_direct_auth: bool = False,
        hook_notifier: Optional[Callable[..., Dict[str, Any]]] = None,
        draft_feedback_notifier: Optional[Callable[..., Dict[str, Any]]] = None,
        dispatcher: Optional[WorkflowDispatcher] = None,
    ):
        self.paths = paths or resolve_paths()
        self.instance_id = instance_id or secrets.token_hex(32)
        self.api_token = api_token
        self.require_direct_auth = require_direct_auth
        self._hook_notifier = hook_notifier or notify_router
        self._draft_feedback_notifier = draft_feedback_notifier or notify_draft_feedback
        self.dispatcher = dispatcher

    def _notify_router(
        self,
        *,
        action: str,
        run_detail: Mapping[str, Any],
        action_result: Optional[Mapping[str, Any]] = None,
        idempotency_key: Optional[str] = None,
        enabled: bool = True,
    ) -> Dict[str, Any]:
        exec_mode = str(run_detail.get("execution_mode") or "autonomous").strip().lower()
        dispatcher_active = self.dispatcher is not None
        if dispatcher_active and exec_mode == "autonomous":
            self.dispatcher.wakeup()
        if not enabled:
            return {
                "dispatched": False,
                "skipped": True,
                "action": action,
                "reason": "disabled_by_request",
            }
        if not should_notify_router(
            action,
            execution_mode=exec_mode,
            dispatcher_active=dispatcher_active,
        ):
            return {
                "dispatched": False,
                "skipped": True,
                "action": action,
                "reason": "autonomous_suppressed",
            }
        return self._hook_notifier(
            self.paths.collie_dir,
            action=action,
            run_detail=run_detail,
            action_result=action_result,
            idempotency_key=idempotency_key,
        )

    def _config(self) -> RunnerConfig:
        return load_config(self.paths)

    def _engine(self, cfg: Optional[RunnerConfig] = None) -> WorkflowEngine:
        return WorkflowEngine(paths=self.paths, config=cfg or self._config())

    # ---- Health, Meta & Templates (strictly read-only) ----

    def health_proof(self, challenge: str) -> Dict[str, Any]:
        if not CHALLENGE_RE.fullmatch(challenge):
            raise RequestError(400, "challenge 参数无效")
        proof = hmac.new(
            self.instance_id.encode("ascii"),
            challenge.encode("ascii"),
            hashlib.sha256,
        ).hexdigest()
        return {
            "ok": True,
            "proof": proof,
            "version": __version__,
            "dispatcher_active": bool(self.dispatcher is not None and self.dispatcher.is_running),
        }

    def get_meta(self) -> Dict[str, Any]:
        cfg = self._config()
        specs, errors = discover_workflows(
            cfg.workflows_dir,
            default_worker_kind=cfg.default_worker_kind,
            default_effort=cfg.default_effort,
            default_timeout_sec=cfg.default_timeout_sec,
        default_stall_timeout_sec=cfg.default_stall_timeout_sec,
        )
        stats = WorkflowStore(self.paths.db_path).summary_stats_readonly()
        drafts_info = drafts_list(self.paths, cfg)
        return {
            "version": __version__,
            "plugin_id": PLUGIN_ID,
            "workflows_dir": str(cfg.workflows_dir),
            "default_worker_kind": cfg.default_worker_kind,
            "default_effort": cfg.default_effort,
            "default_timeout_sec": cfg.default_timeout_sec,
            "default_stall_timeout_sec": cfg.default_stall_timeout_sec,
            "refresh_seconds": cfg.refresh_seconds,
            "workflow_count": len(specs),
            "invalid_workflow_count": len(errors),
            "draft_count": drafts_info["count"],
            "stats": stats,
        }

    def list_templates(self) -> Dict[str, Any]:
        cfg = self._config()
        templates = _load_builtin_templates(cfg)
        return {"templates": templates, "count": len(templates)}

    def get_engines(self) -> Dict[str, Any]:
        cfg = self._config()
        info = discover_engines(default_worker_kind=cfg.default_worker_kind)
        return {
            "current": info["current"],
            "default_worker_kind": cfg.default_worker_kind,
            "engines": info["engines"],
        }

    # ---- Workflows CRUD & Validation ----

    def list_workflows(self) -> Dict[str, Any]:
        cfg = self._config()
        specs, errors = discover_workflows(
            cfg.workflows_dir,
            default_worker_kind=cfg.default_worker_kind,
            default_effort=cfg.default_effort,
            default_timeout_sec=cfg.default_timeout_sec,
        default_stall_timeout_sec=cfg.default_stall_timeout_sec,
        )
        invalid_items: List[Dict[str, Any]] = []
        for err in errors:
            p = Path(err["path"])
            invalid_items.append(
                {
                    "id": p.name,
                    "stem": p.stem,
                    "filename": p.name,
                    "path": err["path"],
                    "error": err["error"],
                }
            )
        return {
            "workflows_dir": str(cfg.workflows_dir),
            "workflows": [_workflow_summary(s) for s in specs],
            "invalid": invalid_items,
        }

    def get_workflow(self, wf_id: str) -> Dict[str, Any]:
        cfg = self._config()
        ref = wf_id.strip() if isinstance(wf_id, str) else ""
        fpath, _, _ = _resolve_managed_workflow(cfg.workflows_dir, wf_id, cfg)
        if fpath is None:
            raise RequestError(404, f"未找到工作流: {wf_id}")
        if fpath.is_symlink():
            raise RequestError(400, "拒绝访问符号链接工作流文件")
        try:
            raw_yaml = fpath.read_text(encoding="utf-8")
        except FileNotFoundError:
            raise RequestError(404, f"未找到工作流: {wf_id}") from None
        except (OSError, UnicodeDecodeError) as exc:
            raise RequestError(500, f"读取工作流失败: {exc}") from exc

        etag = _content_etag(raw_yaml)
        try:
            spec = parse_workflow_yaml(
                raw_yaml,
                source_path=str(fpath),
                default_worker_kind=cfg.default_worker_kind,
                default_effort=cfg.default_effort,
                default_timeout_sec=cfg.default_timeout_sec,
                default_stall_timeout_sec=cfg.default_stall_timeout_sec,
            )
            # Verify parsed workflow ID still matches the requested workflow ID (guards against
            # concurrent ID replacement between discovery and file read).
            if ID_RE.fullmatch(ref) and ref != fpath.name and spec.id != ref:
                raise RequestError(404, f"未找到工作流: {wf_id}")
            return {
                "id": spec.id,
                "valid": True,
                "etag": etag,
                "source_path": str(fpath),
                "spec": spec.to_edit_dict(),
                "yaml": raw_yaml,
                "dag": compute_dag_layout(spec),
                "errors": [],
                "warnings": collect_workflow_warnings(spec),
            }
        except WorkflowValidationError as exc:
            return {
                "id": fpath.name,
                "valid": False,
                "etag": etag,
                "source_path": str(fpath),
                "spec": None,
                "yaml": raw_yaml,
                "dag": None,
                "errors": list(exc.errors),
            }

    def _validate_payload(self, body: Mapping[str, Any], cfg: RunnerConfig) -> Tuple[WorkflowSpec, str]:
        has_yaml = "yaml" in body and body["yaml"] is not None
        has_wf = "workflow" in body and body["workflow"] is not None
        if not has_yaml and not has_wf:
            raise RequestError(400, "请求体需提供 `yaml` 字符串或 `workflow` 对象")

        if has_yaml:
            raw_yaml = body["yaml"]
            if not isinstance(raw_yaml, str):
                raise RequestError(400, "`yaml` 字段必须为字符串")
            spec = parse_workflow_yaml(
                raw_yaml,
                default_worker_kind=cfg.default_worker_kind,
                default_effort=cfg.default_effort,
                default_timeout_sec=cfg.default_timeout_sec,
                default_stall_timeout_sec=cfg.default_stall_timeout_sec,
            )
            return spec, raw_yaml

        wf_obj = body["workflow"]
        if not isinstance(wf_obj, Mapping):
            raise RequestError(400, "`workflow` 字段必须为对象")
        spec = parse_workflow_dict(
            wf_obj,
            default_worker_kind=cfg.default_worker_kind,
            default_effort=cfg.default_effort,
            default_timeout_sec=cfg.default_timeout_sec,
            default_stall_timeout_sec=cfg.default_stall_timeout_sec,
        )
        return spec, serialize_workflow_yaml(spec)

    def validate_workflow(self, body: Mapping[str, Any]) -> Dict[str, Any]:
        cfg = self._config()
        try:
            spec, yaml_text = self._validate_payload(body, cfg)
            return {
                "ok": True,
                "valid": True,
                "spec": spec.to_edit_dict(),
                "yaml": yaml_text,
                "canonical_yaml": serialize_workflow_yaml(spec),
                "dag": compute_dag_layout(spec),
                "errors": [],
                "warnings": collect_workflow_warnings(spec),
            }
        except WorkflowValidationError as exc:
            raw_wf = body.get("workflow")
            draft_yaml = (
                serialize_workflow_draft_yaml(raw_wf)
                if isinstance(raw_wf, Mapping)
                else None
            )
            return {
                "ok": True,
                "valid": False,
                "spec": None,
                "yaml": body.get("yaml") if isinstance(body.get("yaml"), str) else None,
                "draft_yaml": draft_yaml,
                "dag": None,
                "errors": list(exc.errors),
            }
        except ExpressionError as exc:
            raw_wf = body.get("workflow")
            draft_yaml = (
                serialize_workflow_draft_yaml(raw_wf)
                if isinstance(raw_wf, Mapping)
                else None
            )
            return {
                "ok": True,
                "valid": False,
                "spec": None,
                "yaml": body.get("yaml") if isinstance(body.get("yaml"), str) else None,
                "draft_yaml": draft_yaml,
                "dag": None,
                "errors": [str(exc)],
            }

    def create_workflow(self, body: Mapping[str, Any]) -> Dict[str, Any]:
        cfg = self._config()
        if "yaml" not in body and "workflow" not in body:
            wf_id = str(body.get("id") or "").strip()
            name = str(body.get("name") or wf_id).strip()
            template_id = str(body.get("template") or "starter").strip()
            if not ID_RE.fullmatch(wf_id):
                raise RequestError(400, f"工作流 ID 非法: {wf_id!r}（仅允许小写字母、数字、连字符和下划线）")
            body = {"workflow": _build_template_workflow_dict(template_id, wf_id, name, cfg)}

        try:
            spec, yaml_text = self._validate_payload(body, cfg)
        except WorkflowValidationError as exc:
            raise RequestError(400, str(exc), code="validation_error", details=exc.errors) from exc
        except ExpressionError as exc:
            raise RequestError(400, str(exc), code="validation_error") from exc

        target = _safe_workflow_path(cfg.workflows_dir, spec.id)
        content = yaml_text if yaml_text.endswith("\n") else yaml_text + "\n"

        with _workflows_lock(self.paths.state_dir):
            existing, _, _ = _resolve_managed_workflow(cfg.workflows_dir, spec.id, cfg)
            if existing is not None or target.exists():
                raise RequestError(409, f"工作流 {spec.id!r} 已存在", code="already_exists")
            _atomic_write_text(target, content, exclusive=True)

        saved_spec = parse_workflow_yaml(
            content,
            source_path=str(target),
            default_worker_kind=cfg.default_worker_kind,
            default_effort=cfg.default_effort,
            default_timeout_sec=cfg.default_timeout_sec,
            default_stall_timeout_sec=cfg.default_stall_timeout_sec,
        )
        return {
            "ok": True,
            "id": saved_spec.id,
            "etag": _content_etag(content),
            "source_path": str(target),
            "spec": saved_spec.to_edit_dict(),
            "yaml": content,
            "dag": compute_dag_layout(saved_spec),
        }

    def save_workflow(self, wf_id: str, body: Mapping[str, Any]) -> Dict[str, Any]:
        cfg = self._config()
        try:
            spec, yaml_text = self._validate_payload(body, cfg)
        except WorkflowValidationError as exc:
            raise RequestError(400, str(exc), code="validation_error", details=exc.errors) from exc
        except ExpressionError as exc:
            raise RequestError(400, str(exc), code="validation_error") from exc

        expected_etag = body.get("expected_etag")
        if expected_etag is not None and not isinstance(expected_etag, str):
            raise RequestError(400, "`expected_etag` 必须为字符串")

        # Support saving a previously broken file opened by filename (e.g. `My_Bad.yaml`)
        is_filename_ref = bool(SAFE_YAML_NAME_RE.fullmatch(wf_id)) and not bool(ID_RE.fullmatch(wf_id))
        if not is_filename_ref and spec.id != wf_id:
            raise RequestError(
                400,
                f"路径 ID ({wf_id!r}) 与定义中的 id ({spec.id!r}) 不一致",
                code="id_mismatch",
            )

        content = yaml_text if yaml_text.endswith("\n") else yaml_text + "\n"
        with _workflows_lock(self.paths.state_dir):
            existing, _, _ = _resolve_managed_workflow(cfg.workflows_dir, wf_id, cfg)
            if is_filename_ref and existing is None:
                if expected_etag:
                    raise RequestError(
                        409,
                        "目标工作流已被删除，请刷新或另存为新工作流",
                        code="deleted_conflict",
                    )
                raise RequestError(404, f"未找到待修复的工作流文件: {wf_id}")

            target = _safe_workflow_path(cfg.workflows_dir, spec.id)
            root = cfg.workflows_dir.expanduser().resolve()
            write_path = existing if (existing is not None and existing.parent == root) else target
            if write_path.is_symlink():
                raise RequestError(400, "拒绝写入符号链接文件")

            # Prevent hijacking an existing workflow ID owned by another file (e.g. while fixing broken YAML)
            owner_path, _, _ = _resolve_managed_workflow(cfg.workflows_dir, spec.id, cfg)
            if owner_path is not None and owner_path.resolve() != write_path.resolve():
                raise RequestError(
                    409,
                    f"工作流 ID {spec.id!r} 已被其他文件占用（{owner_path.name}），拒绝覆盖或劫持",
                    code="id_conflict",
                )

            if expected_etag:
                if not write_path.is_file():
                    raise RequestError(
                        409,
                        "目标工作流已被删除，请刷新或另存为新工作流",
                        code="deleted_conflict",
                    )
                try:
                    cur_text = write_path.read_text(encoding="utf-8")
                except OSError as exc:
                    raise RequestError(500, f"读取现有工作流失败: {exc}") from exc
                if _content_etag(cur_text) != expected_etag:
                    raise RequestError(
                        409,
                        "工作流已在其他会话被修改，请刷新后重试保存",
                        code="etag_conflict",
                    )

            _atomic_write_text(write_path, content)

        saved_spec = parse_workflow_yaml(
            content,
            source_path=str(write_path),
            default_worker_kind=cfg.default_worker_kind,
            default_effort=cfg.default_effort,
            default_timeout_sec=cfg.default_timeout_sec,
            default_stall_timeout_sec=cfg.default_stall_timeout_sec,
        )
        return {
            "ok": True,
            "id": saved_spec.id,
            "etag": _content_etag(content),
            "source_path": str(write_path),
            "spec": saved_spec.to_edit_dict(),
            "yaml": content,
            "dag": compute_dag_layout(saved_spec),
        }

    def delete_workflow(self, wf_id: str, *, expected_etag: Optional[str] = None) -> Dict[str, Any]:
        if expected_etag is not None and not isinstance(expected_etag, str):
            raise RequestError(400, "`expected_etag` 必须为字符串")
        cfg = self._config()
        root = cfg.workflows_dir.expanduser().resolve()
        with _workflows_lock(self.paths.state_dir):
            existing, _, _ = _resolve_managed_workflow(cfg.workflows_dir, wf_id, cfg)
            if existing is None:
                raise RequestError(404, f"未找到工作流: {wf_id}")
            if existing.parent != root or existing.is_symlink():
                raise RequestError(400, "拒绝删除越界或符号链接文件")
            if expected_etag:
                try:
                    cur_text = existing.read_text(encoding="utf-8")
                except OSError as exc:
                    raise RequestError(500, f"读取现有工作流失败: {exc}") from exc
                if _content_etag(cur_text) != expected_etag:
                    raise RequestError(
                        409,
                        "工作流已在其他会话被修改，请刷新后重试删除",
                        code="etag_conflict",
                    )
            existing.unlink()
            _fsync_dir(root)
        return {"ok": True, "id": wf_id, "deleted": True}

    # ---- Drafts (Router-first review & light tuning) ----

    def _raise_draft_error(self, exc: DraftError) -> None:
        details = exc.errors if isinstance(exc, DraftValidationError) else exc.details
        raise RequestError(exc.status, str(exc), code=exc.code, details=details) from exc

    def _extract_draft_spec_dict(self, body: Mapping[str, Any], cfg: RunnerConfig) -> Optional[Mapping[str, Any]]:
        if "spec" in body and body["spec"] is not None:
            if not isinstance(body["spec"], Mapping):
                raise RequestError(400, "`spec` 必须为 JSON 对象")
            return body["spec"]
        if "workflow" in body and body["workflow"] is not None:
            if not isinstance(body["workflow"], Mapping):
                raise RequestError(400, "`workflow` 必须为 JSON 对象")
            return body["workflow"]
        if "yaml" in body and body["yaml"] is not None:
            if not isinstance(body["yaml"], str):
                raise RequestError(400, "`yaml` 必须为字符串")
            try:
                spec = parse_workflow_yaml(
                    body["yaml"],
                    default_worker_kind=cfg.default_worker_kind,
                    default_effort=cfg.default_effort,
                    default_timeout_sec=cfg.default_timeout_sec,
                    default_stall_timeout_sec=cfg.default_stall_timeout_sec,
                )
            except (WorkflowValidationError, ExpressionError) as exc:
                errs = list(exc.errors) if isinstance(exc, WorkflowValidationError) else [str(exc)]
                raise RequestError(400, str(exc), code="validation_error", details=errs) from exc
            doc = spec.to_edit_dict()
            doc.pop("source_path", None)
            doc.pop("topo_order", None)
            if isinstance(doc.get("inputs"), dict):
                doc["inputs"] = {
                    k: {ik: iv for ik, iv in v.items() if ik != "name"} if isinstance(v, Mapping) else v
                    for k, v in doc["inputs"].items()
                }
            return doc
        return None

    def list_drafts(self) -> Dict[str, Any]:
        cfg = self._config()
        return drafts_list(self.paths, cfg)

    def get_draft(self, wf_id: str) -> Dict[str, Any]:
        cfg = self._config()
        try:
            return drafts_get(self.paths, cfg, wf_id)
        except DraftError as exc:
            self._raise_draft_error(exc)
            raise  # unreachable

    def create_draft(self, body: Mapping[str, Any]) -> Dict[str, Any]:
        cfg = self._config()
        from_active = body.get("from_active", False)
        if not isinstance(from_active, bool):
            raise RequestError(400, "`from_active` 必须为布尔值")
        overwrite = body.get("overwrite", False)
        if not isinstance(overwrite, bool):
            raise RequestError(400, "`overwrite` 必须为布尔值")

        spec_dict = self._extract_draft_spec_dict(body, cfg)
        wf_id = str(body.get("id") or body.get("workflow_id") or "").strip()
        if not wf_id and isinstance(spec_dict, Mapping):
            wf_id = str(spec_dict.get("id") or "").strip()
        if not wf_id:
            raise RequestError(400, "缺少必填字段 `id`")

        origin_topic = body.get("origin_topic") if "origin_topic" in body else body.get("topic")
        if origin_topic is not None and not isinstance(origin_topic, str):
            raise RequestError(400, "`origin_topic` 必须为字符串")
        change_note = body.get("change_note") if "change_note" in body else body.get("note")
        if change_note is not None and not isinstance(change_note, str):
            raise RequestError(400, "`change_note` 必须为字符串")
        updated_by = body.get("updated_by") or "router"
        if not isinstance(updated_by, str):
            raise RequestError(400, "`updated_by` 必须为字符串")

        try:
            return drafts_create(
                self.paths,
                cfg,
                wf_id,
                spec_dict=spec_dict,
                from_active=from_active,
                origin_topic=origin_topic,
                change_note=change_note,
                updated_by=updated_by,
                overwrite=overwrite,
            )
        except DraftError as exc:
            self._raise_draft_error(exc)
            raise  # unreachable

    def patch_draft(self, wf_id: str, body: Mapping[str, Any]) -> Dict[str, Any]:
        cfg = self._config()
        ops = body.get("ops")
        if ops is not None and not isinstance(ops, list):
            raise RequestError(400, "`ops` 必须为操作列表")
        spec_dict = self._extract_draft_spec_dict(body, cfg)
        expected_etag = body.get("expected_etag")
        if expected_etag is not None and not isinstance(expected_etag, str):
            raise RequestError(400, "`expected_etag` 必须为字符串")
        change_note = body.get("change_note") if "change_note" in body else body.get("note")
        if change_note is not None and not isinstance(change_note, str):
            raise RequestError(400, "`change_note` 必须为字符串")
        updated_by = body.get("updated_by") or ("human" if spec_dict is not None else "router")
        if not isinstance(updated_by, str):
            raise RequestError(400, "`updated_by` 必须为字符串")

        try:
            return drafts_patch(
                self.paths,
                cfg,
                wf_id,
                ops=ops,
                spec_dict=spec_dict,
                change_note=change_note,
                expected_etag=expected_etag,
                updated_by=updated_by,
            )
        except DraftError as exc:
            self._raise_draft_error(exc)
            raise  # unreachable

    def approve_draft(self, wf_id: str, body: Mapping[str, Any]) -> Dict[str, Any]:
        cfg = self._config()
        bump = body.get("bump")
        if bump is not None and not isinstance(bump, str):
            raise RequestError(400, "`bump` 必须为字符串")
        expected_etag = body.get("expected_etag")
        if expected_etag is not None and not isinstance(expected_etag, str):
            raise RequestError(400, "`expected_etag` 必须为字符串")
        force = body.get("force", False)
        if not isinstance(force, bool):
            raise RequestError(400, "`force` 必须为布尔值")
        start_after = body.get("start_after", False)
        if not isinstance(start_after, bool):
            raise RequestError(400, "`start_after` 必须为布尔值")
        raw_inputs = body.get("inputs") or {}
        if start_after and not isinstance(raw_inputs, Mapping):
            raise RequestError(400, "`inputs` 必须为 JSON 对象")
        notify = body.get("notify_router", True)
        if not isinstance(notify, bool):
            raise RequestError(400, "`notify_router` 必须为布尔值")
        topic = body.get("topic")
        if topic is not None and not isinstance(topic, str):
            raise RequestError(400, "`topic` 必须为字符串")

        # Preserve draft origin_topic for start_after if caller didn't override topic
        inherited_topic = topic
        if start_after and not inherited_topic:
            try:
                cur_draft = drafts_get(self.paths, cfg, wf_id)
                inherited_topic = (cur_draft.get("draft_meta") or {}).get("origin_topic")
            except DraftError:
                pass

        try:
            res = drafts_approve(
                self.paths,
                cfg,
                wf_id,
                bump=bump,
                expected_etag=expected_etag,
                force=force,
                validate_start_inputs=dict(raw_inputs) if start_after else None,
            )
        except DraftError as exc:
            self._raise_draft_error(exc)
            raise  # unreachable

        if start_after:
            start_body: Dict[str, Any] = {
                "workflow_id": res["id"],
                "inputs": dict(raw_inputs),
                "notify_router": notify,
            }
            if inherited_topic:
                start_body["topic"] = inherited_topic
            approved_spec: Optional[WorkflowSpec] = None
            approved_yaml = res.get("yaml")
            if isinstance(approved_yaml, str) and approved_yaml.strip():
                approved_spec = parse_workflow_yaml(
                    approved_yaml,
                    source_path=str(res.get("source_path") or ""),
                    default_worker_kind=cfg.default_worker_kind,
                    default_effort=cfg.default_effort,
                    default_timeout_sec=cfg.default_timeout_sec,
                    default_stall_timeout_sec=cfg.default_stall_timeout_sec,
                )
            try:
                run_res = self.start_run(start_body, spec_override=approved_spec)
            except Exception as start_exc:
                res["approved"] = True
                res["start_failed"] = True
                res["start_error"] = str(start_exc)
                return res
            res["approved"] = True
            res["start_failed"] = False
            res["started"] = run_res["started"]
            res["run"] = run_res["run"]
            res["run_url"] = build_run_url(self.paths.collie_dir, run_res["started"]["run_id"])
            res["hook"] = run_res["hook"]
        return res

    def reject_draft(self, wf_id: str, body: Mapping[str, Any]) -> Dict[str, Any]:
        cfg = self._config()
        comment = body.get("comment")
        if not isinstance(comment, str) or not comment.strip():
            raise RequestError(400, "退回草案必须提供非空批注 `comment`", code="comment_required")
        step_id = body.get("step_id")
        if step_id is not None and not isinstance(step_id, str):
            raise RequestError(400, "`step_id` 必须为字符串")
        notify = body.get("notify_router", True)
        if not isinstance(notify, bool):
            raise RequestError(400, "`notify_router` 必须为布尔值")

        try:
            return drafts_reject(
                self.paths,
                cfg,
                wf_id,
                comment=comment,
                step_id=step_id,
                notify=notify,
                updated_by="human",
                hook_notifier=self._draft_feedback_notifier,
            )
        except DraftError as exc:
            self._raise_draft_error(exc)
            raise  # unreachable

    def discard_draft(self, wf_id: str, *, expected_etag: Optional[str] = None) -> Dict[str, Any]:
        if expected_etag is not None and not isinstance(expected_etag, str):
            raise RequestError(400, "`expected_etag` 必须为字符串")
        try:
            return drafts_discard(self.paths, wf_id, expected_etag=expected_etag)
        except DraftError as exc:
            self._raise_draft_error(exc)
            raise  # unreachable

    # ---- Runs (GET strictly read-only; POST/DELETE calls WorkflowEngine) ----

    def list_runs(self, query: Mapping[str, str]) -> Dict[str, Any]:
        cfg = self._config()
        engine = self._engine(cfg)
        status = (query.get("status") or "").strip() or None
        if status is not None and status not in VALID_RUN_STATUSES:
            raise RequestError(
                400,
                f"无效的 status 筛选值: {status!r}，可选: {', '.join(VALID_RUN_STATUSES)}",
            )
        workflow_id = (query.get("workflow_id") or "").strip() or None
        limit_raw = (query.get("limit") or "50").strip()
        try:
            limit = max(1, min(200, int(limit_raw)))
        except ValueError:
            raise RequestError(400, "limit 参数必须为整数") from None
        if workflow_id is not None and not ID_RE.fullmatch(workflow_id):
            raise RequestError(400, "workflow_id 参数非法")
        runs = engine.list_runs(status=status, workflow_id=workflow_id, limit=limit, readonly=True)
        return {"runs": runs, "count": len(runs)}

    def get_run(self, run_id: str, query: Optional[Mapping[str, str]] = None) -> Dict[str, Any]:
        try:
            rid = validate_run_id(run_id)
        except ValueError as exc:
            raise RequestError(400, str(exc)) from exc
        events_limit = 200
        if query and query.get("events_limit"):
            try:
                events_limit = max(1, min(1000, int(query["events_limit"])))
            except ValueError:
                raise RequestError(400, "events_limit 参数必须为整数") from None

        cfg = self._config()
        engine = self._engine(cfg)
        try:
            detail = engine.get_status(
                rid,
                include_events=True,
                events_limit=events_limit,
                _skip_advance=True,
                readonly=True,
            )
        except EngineError as exc:
            raise RequestError(404, str(exc)) from exc

        snap = detail.get("workflow_snapshot")
        dag = None
        if isinstance(snap, Mapping):
            try:
                spec = parse_workflow_dict(
                    snap,
                    source_path=snap.get("source_path"),
                    default_worker_kind=cfg.default_worker_kind,
                    default_effort=cfg.default_effort,
                    default_timeout_sec=cfg.default_timeout_sec,
        default_stall_timeout_sec=cfg.default_stall_timeout_sec,
                    allow_unregistered_worker_kind=True,
                )
                dag = compute_dag_layout(spec)
            except WorkflowValidationError:
                dag = None

        for step in detail.get("steps", []):
            step["artifacts"] = _list_step_artifacts(
                self.paths.runs_dir,
                step.get("artifact_path") or "",
                expected_run_id=rid,
                expected_step_id=step.get("step_id"),
            )

        # Sanitize internal concurrency/idempotency lock tokens from HTTP event logs
        sanitized_events: List[Dict[str, Any]] = []
        for ev in detail.get("events", []):
            ev_copy = dict(ev)
            payload = ev_copy.get("payload")
            if isinstance(payload, Mapping):
                ev_copy["payload"] = {
                    k: v for k, v in payload.items() if k not in REDACTED_EVENT_PAYLOAD_KEYS
                }
            sanitized_events.append(ev_copy)
        if "events" in detail:
            detail["events"] = sanitized_events

        detail["dag"] = dag
        return detail

    def render_run_steps(self, run_id: str) -> Dict[str, Any]:
        try:
            rid = validate_run_id(run_id)
        except ValueError as exc:
            raise RequestError(400, str(exc)) from exc
        cfg = self._config()
        engine = self._engine(cfg)
        try:
            detail = engine.get_status(rid, include_events=False, _skip_advance=True, readonly=True)
        except EngineError as exc:
            raise RequestError(404, str(exc)) from exc
        return {
            "ok": True,
            "run_id": rid,
            "steps_markdown": render_collie_steps(detail, fenced=True),
            "raw": render_collie_steps(detail, fenced=False),
        }

    def get_artifact(self, run_id: str, step_id: str, filename: str) -> Dict[str, Any]:
        try:
            rid = validate_run_id(run_id)
        except ValueError as exc:
            raise RequestError(400, str(exc)) from exc
        if not STEP_ID_RE.fullmatch(step_id):
            raise RequestError(400, "step_id 非法")
        cfg = self._config()
        engine = self._engine(cfg)
        sr = engine.store.get_step_run(rid, step_id, readonly=True)
        if sr is None:
            raise RequestError(404, f"未找到步骤记录: {rid}/{step_id}")
        return _read_step_artifact(
            self.paths.runs_dir,
            sr.get("artifact_path") or "",
            filename,
            expected_run_id=rid,
            expected_step_id=step_id,
            max_bytes=MAX_ARTIFACT_BYTES,
        )

    def open_artifact_download(
        self, run_id: str, step_id: str, filename: str
    ) -> Tuple[int, str, int]:
        try:
            rid = validate_run_id(run_id)
        except ValueError as exc:
            raise RequestError(400, str(exc)) from exc
        if not STEP_ID_RE.fullmatch(step_id):
            raise RequestError(400, "step_id 非法")
        cfg = self._config()
        engine = self._engine(cfg)
        sr = engine.store.get_step_run(rid, step_id, readonly=True)
        if sr is None:
            raise RequestError(404, f"未找到步骤记录: {rid}/{step_id}")
        return _open_step_artifact_download(
            self.paths.runs_dir,
            sr.get("artifact_path") or "",
            filename,
            expected_run_id=rid,
            expected_step_id=step_id,
            max_bytes=MAX_DOWNLOAD_BYTES,
        )

    def start_run(
        self,
        body: Mapping[str, Any],
        *,
        spec_override: Optional[WorkflowSpec] = None,
    ) -> Dict[str, Any]:
        wf_id = str(body.get("workflow_id") or "").strip()
        if not ID_RE.fullmatch(wf_id):
            raise RequestError(400, f"workflow_id 非法: {wf_id!r}")
        raw_inputs = body.get("inputs") or {}
        if not isinstance(raw_inputs, Mapping):
            raise RequestError(400, "`inputs` 必须为 JSON 对象")
        run_id = body.get("run_id")
        if run_id is not None:
            try:
                run_id = validate_run_id(str(run_id))
            except ValueError as exc:
                raise RequestError(400, str(exc)) from exc
        notify = body.get("notify_router", True)
        if not isinstance(notify, bool):
            raise RequestError(400, "`notify_router` 必须为布尔值")
        topic = body.get("topic")
        if topic is not None and not isinstance(topic, str):
            raise RequestError(400, "`topic` 必须为字符串")
        execution_mode = body.get("execution_mode")
        if execution_mode is not None and not isinstance(execution_mode, str):
            raise RequestError(400, "`execution_mode` 必须为字符串")
        expected_etag = body.get("expected_etag")
        if expected_etag is not None and (not isinstance(expected_etag, str) or not expected_etag.strip()):
            raise RequestError(400, "`expected_etag` 必须为非空字符串")
        cfg = self._config()
        resolved_spec_override = spec_override
        if expected_etag is not None and resolved_spec_override is None:
            with _workflows_lock(self.paths.state_dir):
                fpath, _, _ = _resolve_managed_workflow(cfg.workflows_dir, wf_id, cfg)
                if fpath is None:
                    raise RequestError(404, f"未找到工作流: {wf_id}")
                if fpath.is_symlink():
                    raise RequestError(400, "拒绝访问符号链接工作流文件")
                try:
                    raw_yaml = fpath.read_text(encoding="utf-8")
                except FileNotFoundError:
                    raise RequestError(404, f"未找到工作流: {wf_id}") from None
                except (OSError, UnicodeDecodeError) as exc:
                    raise RequestError(500, f"读取工作流失败: {exc}") from exc
                cur_etag = _content_etag(raw_yaml)
                if cur_etag != expected_etag.strip():
                    raise RequestError(
                        409,
                        f"工作流 {wf_id!r} 在保存与启动之间已被其他会话修改（ETag 不匹配），请刷新确认最新定义后再启动",
                        code="etag_mismatch",
                    )
                try:
                    resolved_spec_override = parse_workflow_yaml(
                        raw_yaml,
                        source_path=str(fpath),
                        default_worker_kind=cfg.default_worker_kind,
                        default_effort=cfg.default_effort,
                        default_timeout_sec=cfg.default_timeout_sec,
                        default_stall_timeout_sec=cfg.default_stall_timeout_sec,
                    )
                except (WorkflowValidationError, ExpressionError) as exc:
                    raise RequestError(400, str(exc)) from exc
                if resolved_spec_override.id != wf_id:
                    raise RequestError(
                        409,
                        f"工作流 {wf_id!r} 文件内定义 ID 已变更为 {resolved_spec_override.id!r}，请刷新后再启动",
                        code="etag_mismatch",
                    )
        engine = self._engine(cfg)
        ensure_runtime_dirs(self.paths)
        try:
            started = engine.start(
                wf_id,
                raw_inputs,
                run_id=run_id,
                topic=topic,
                execution_mode=execution_mode,
                allow_file_path=False,
                spec_override=resolved_spec_override,
            )
        except EngineConflictError as exc:
            raise RequestError(409, str(exc), code="conflict") from exc
        except (WorkflowValidationError, InputValidationError, EngineError) as exc:
            raise RequestError(400, str(exc)) from exc
        detail = self.get_run(started["run_id"])
        hook = self._notify_router(
            action="start",
            run_detail=detail,
            action_result=started,
            enabled=notify,
        )
        return {"ok": True, "started": started, "run": detail, "hook": hook}

    def gate_preview(self, run_id: str, step_id: str, body: Mapping[str, Any]) -> Dict[str, Any]:
        try:
            rid = validate_run_id(run_id)
        except ValueError as exc:
            raise RequestError(400, str(exc)) from exc
        if not STEP_ID_RE.fullmatch(step_id):
            raise RequestError(400, "step_id 非法")
        choice = str(body.get("choice") or "").strip()
        if not choice:
            raise RequestError(400, "请选择拍板选项 `choice`")
        note = body.get("note")
        if note is not None and not isinstance(note, str):
            raise RequestError(400, "`note` 必须为字符串")
        expected_generation = body.get("expected_generation")
        if expected_generation is not None and (
            isinstance(expected_generation, bool)
            or not isinstance(expected_generation, int)
            or expected_generation < 0
        ):
            raise RequestError(400, "`expected_generation` 必须为非负整数")
        engine = self._engine()
        try:
            preview = engine.preview_gate_decision(
                rid,
                step_id,
                choice=choice,
                note=note,
                expected_generation=expected_generation,
            )
        except EngineConflictError as exc:
            raise RequestError(409, str(exc), code="conflict") from exc
        except EngineError as exc:
            raise RequestError(400, str(exc)) from exc
        return {"ok": True, "preview": preview}

    def gate_decide(self, run_id: str, step_id: str, body: Mapping[str, Any]) -> Dict[str, Any]:
        try:
            rid = validate_run_id(run_id)
        except ValueError as exc:
            raise RequestError(400, str(exc)) from exc
        if not STEP_ID_RE.fullmatch(step_id):
            raise RequestError(400, "step_id 非法")
        choice = str(body.get("choice") or "").strip()
        if not choice:
            raise RequestError(400, "请选择拍板选项 `choice`")
        note = body.get("note")
        if note is not None and not isinstance(note, str):
            raise RequestError(400, "`note` 必须为字符串")
        request_id = body.get("request_id")
        if request_id is not None and not isinstance(request_id, str):
            raise RequestError(400, "`request_id` 必须为字符串")
        expected_generation = body.get("expected_generation")
        if expected_generation is not None and (
            isinstance(expected_generation, bool)
            or not isinstance(expected_generation, int)
            or expected_generation < 0
        ):
            raise RequestError(400, "`expected_generation` 必须为非负整数")
        notify = body.get("notify_router", True)
        if not isinstance(notify, bool):
            raise RequestError(400, "`notify_router` 必须为布尔值")
        engine = self._engine()
        try:
            result = engine.gate_decide(
                rid,
                step_id,
                choice=choice,
                note=note,
                request_id=request_id,
                expected_generation=expected_generation,
            )
        except EngineConflictError as exc:
            raise RequestError(409, str(exc), code="conflict") from exc
        except EngineError as exc:
            raise RequestError(400, str(exc)) from exc
        detail = self.get_run(rid)
        if result.get("idempotent_replay"):
            hook: Dict[str, Any] = {
                "dispatched": False,
                "skipped": True,
                "action": "gate_decide",
                "reason": "idempotent_replay",
            }
        else:
            idem = f"workflow-runner:gate_decide:{rid}:{step_id}:{request_id.strip()}" if request_id and request_id.strip() else None
            hook = self._notify_router(
                action="gate_decide",
                run_detail=detail,
                action_result=result,
                idempotency_key=idem,
                enabled=notify,
            )
        return {"ok": True, "result": result, "run": detail, "hook": hook}

    def reopen_run(self, run_id: str, body: Mapping[str, Any]) -> Dict[str, Any]:
        try:
            rid = validate_run_id(run_id)
        except ValueError as exc:
            raise RequestError(400, str(exc)) from exc
        step_id = str(body.get("step_id") or "").strip()
        if not STEP_ID_RE.fullmatch(step_id):
            raise RequestError(400, "step_id 非法")
        reason = body.get("reason")
        if reason is not None and not isinstance(reason, str):
            raise RequestError(400, "`reason` 必须为字符串")
        notify = body.get("notify_router", True)
        if not isinstance(notify, bool):
            raise RequestError(400, "`notify_router` 必须为布尔值")
        refresh_spec = body.get("refresh_spec", False)
        if not isinstance(refresh_spec, bool):
            raise RequestError(400, "`refresh_spec` 必须为布尔值")
        engine = self._engine()
        try:
            result = engine.reopen(rid, step_id, reason=reason, refresh_spec=refresh_spec)
        except EngineConflictError as exc:
            raise RequestError(409, str(exc), code="conflict") from exc
        except (WorkflowValidationError, EngineError) as exc:
            raise RequestError(400, str(exc)) from exc
        detail = self.get_run(rid)
        hook_ctx = dict(result)
        if reason:
            hook_ctx["reason"] = reason.strip()
        hook = self._notify_router(
            action="reopen",
            run_detail=detail,
            action_result=hook_ctx,
            enabled=notify,
        )
        return {"ok": True, "result": result, "run": detail, "hook": hook}

    def pause_run(self, run_id: str, body: Mapping[str, Any]) -> Dict[str, Any]:
        try:
            rid = validate_run_id(run_id)
        except ValueError as exc:
            raise RequestError(400, str(exc)) from exc
        reason = body.get("reason") if isinstance(body.get("reason"), str) else None
        try:
            result = self._engine().pause(rid, reason=reason)
        except EngineConflictError as exc:
            raise RequestError(409, str(exc), code="conflict") from exc
        except EngineError as exc:
            raise RequestError(400, str(exc)) from exc
        return {"ok": True, "result": result, "run": self.get_run(rid)}

    def resume_run(self, run_id: str, body: Optional[Mapping[str, Any]] = None) -> Dict[str, Any]:
        try:
            rid = validate_run_id(run_id)
        except ValueError as exc:
            raise RequestError(400, str(exc)) from exc
        payload = body or {}
        notify = payload.get("notify_router", True)
        if not isinstance(notify, bool):
            raise RequestError(400, "`notify_router` 必须为布尔值")
        try:
            result = self._engine().resume(rid)
        except EngineConflictError as exc:
            raise RequestError(409, str(exc), code="conflict") from exc
        except EngineError as exc:
            raise RequestError(400, str(exc)) from exc
        detail = self.get_run(rid)
        hook = self._notify_router(
            action="resume",
            run_detail=detail,
            action_result=result,
            enabled=notify,
        )
        return {"ok": True, "result": result, "run": detail, "hook": hook}

    def cancel_run(self, run_id: str, body: Mapping[str, Any]) -> Dict[str, Any]:
        try:
            rid = validate_run_id(run_id)
        except ValueError as exc:
            raise RequestError(400, str(exc)) from exc
        reason = body.get("reason") if isinstance(body.get("reason"), str) else None
        engine = self._engine()
        try:
            result = engine.cancel(rid, reason=reason)
        except EngineConflictError as exc:
            raise RequestError(409, str(exc), code="conflict") from exc
        except EngineError as exc:
            raise RequestError(400, str(exc)) from exc
        workers_to_stop = list(result.get("stopped_workers") or [])
        pending_reap = list(result.get("pending_reap_workers") or [])
        stop_results: List[Dict[str, Any]] = []
        if self.dispatcher is not None:
            stop_results = self.dispatcher.stop_run_executions(
                rid,
                workers_to_stop,
                pending_reap_workers=pending_reap,
            )
        elif workers_to_stop:
            stop_results = stop_cancelled_workers(
                workers_to_stop,
                pending_reap_workers=pending_reap,
                paths=self.paths,
            )
        compact = bool(body.get("compact", False))
        if pending_reap:
            result["worker_stop_reconciliation"] = reconcile_cancelled_worker_stops(
                engine, rid, result, stop_results
            )
        if stop_results:
            draining = [r for r in stop_results if r.get("draining")]
            if draining:
                result["draining_local_executions"] = draining
        if compact:
            return {"ok": True, "result": result}
        return {"ok": True, "result": result, "run": self.get_run(rid)}

    def delete_run(self, run_id: str, *, force: bool = False) -> Dict[str, Any]:
        try:
            rid = validate_run_id(run_id)
        except ValueError as exc:
            raise RequestError(400, str(exc)) from exc
        try:
            result = self._engine().delete_run(rid, force=force)
        except EngineConflictError as exc:
            raise RequestError(409, str(exc), code="conflict") from exc
        except EngineError as exc:
            raise RequestError(400, str(exc)) from exc
        return {"ok": True, **result}

    def step_action(self, run_id: str, step_id: str, action: str, body: Mapping[str, Any]) -> Dict[str, Any]:
        try:
            rid = validate_run_id(run_id)
        except ValueError as exc:
            raise RequestError(400, str(exc)) from exc
        if not STEP_ID_RE.fullmatch(step_id):
            raise RequestError(400, "step_id 非法")
        engine = self._engine()
        raw_claim = body.get("claim_id")
        if raw_claim is not None and not isinstance(raw_claim, str):
            raise RequestError(400, "`claim_id` 必须为字符串")
        claim_id = raw_claim.strip() if isinstance(raw_claim, str) else None
        raw_force = body.get("force", False)
        if not isinstance(raw_force, bool):
            raise RequestError(400, "`force` 必须为布尔值")
        force = raw_force

        if action in ("done", "fail") and not force and not claim_id:
            raise RequestError(
                400,
                "缺少必填参数 `claim_id`（请传递 step-start 返回的 claim_id；人工强行结算请显式传 force=true）",
                code="claim_id_required",
            )
        try:
            if action == "start":
                worker = body.get("worker") if isinstance(body.get("worker"), str) else None
                result = engine.step_start(rid, step_id, worker=worker)
            elif action == "done":
                summary = body.get("summary") if isinstance(body.get("summary"), str) else None
                output_data = body.get("output")
                raw_validate = body.get("validate_output", True)
                if not isinstance(raw_validate, bool):
                    raise RequestError(400, "`validate_output` 必须为布尔值")
                result = engine.step_done(
                    rid,
                    step_id,
                    summary=summary,
                    output_data=output_data,
                    claim_id=claim_id,
                    force=force,
                    validate_output=raw_validate,
                )
            elif action == "fail":
                error = str(body.get("error") or "manual fail").strip()
                no_retry = bool(body.get("no_retry", False))
                result = engine.step_fail(
                    rid,
                    step_id,
                    error=error,
                    no_retry=no_retry,
                    claim_id=claim_id,
                    force=force,
                )
            else:
                raise RequestError(404, "未知步骤操作")
        except EngineConflictError as exc:
            raise RequestError(409, str(exc), code="conflict") from exc
        except EngineError as exc:
            raise RequestError(400, str(exc)) from exc
        return {"ok": True, "result": result, "run": self.get_run(rid)}


class WorkflowHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address: Tuple[str, int], app: WorkflowApp):
        self.app = app
        super().__init__(server_address, WorkflowRequestHandler)


class WorkflowRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server: WorkflowHTTPServer

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        return

    def _one_header(self, name: str) -> Optional[str]:
        vals = self.headers.get_all(name)
        if not vals:
            return None
        if len(vals) > 1:
            raise RequestError(400, f"重复的请求头: {name}")
        return vals[0].strip()

    def _validate_host(self) -> str:
        host = (self._one_header("Host") or "").strip()
        if not host or not LOOPBACK_HOST_RE.fullmatch(host):
            raise RequestError(403, "仅允许本机回环地址访问")
        return host.lower()

    def _is_trusted_hub(self) -> bool:
        return (
            self._one_header("X-Forwarded-Prefix") == PREFIX
            and proxy_guard.trusted_hub(self.server.app.paths.collie_dir, self.connection)
        )

    def _check_direct_api_auth(self) -> bool:
        """Enforce owner authentication on direct loopback /api/* access when enabled.

        Returns whether the request arrived via verified local Collie Hub proxy.
        """
        is_hub = self._is_trusted_hub()
        if is_hub:
            return True

        app = self.server.app
        if not app.require_direct_auth:
            return False

        provided = self._one_header("X-Workflow-Token") or ""
        if not provided:
            auth = self._one_header("Authorization") or ""
            if auth.lower().startswith("bearer "):
                provided = auth[7:].strip()

        if provided:
            candidates = []
            if app.api_token:
                candidates.append(app.api_token)
            collie_tok = read_collie_token(app.paths.collie_dir)
            if collie_tok:
                candidates.append(collie_tok)
            for cand in candidates:
                if cand and hmac.compare_digest(provided, cand):
                    return False

        raise RequestError(
            401,
            "直连 API 需要本地认证（请通过 Collie Hub 侧栏访问，或携带 X-Workflow-Token / Authorization: Bearer 凭据）",
            code="auth_required",
        )

    def _check_origin_for_mutation(self, host: str, *, is_trusted_hub: bool) -> None:
        # Reject non-JSON payloads on POST/PUT/PATCH with body to block simple HTML <form> CSRF.
        cl_raw = self._one_header("Content-Length")
        if self.command in ("POST", "PUT", "PATCH") and cl_raw is not None:
            try:
                body_len = int(cl_raw)
            except ValueError:
                raise RequestError(400, "Content-Length 无效") from None
            if body_len > 0:
                ctype = (self._one_header("Content-Type") or "").partition(";")[0].strip().lower()
                if ctype != "application/json":
                    raise RequestError(415, "写请求必须使用 application/json")

        raw_site = self._one_header("Sec-Fetch-Site")
        site = raw_site.lower() if raw_site is not None else None
        if site is not None and site not in ("same-origin", "none"):
            raise RequestError(403, "拒绝跨站写入请求")

        # Only trust proxy forwarding headers and cross-port origins when connection is verified Hub proxy
        if is_trusted_hub:
            allowed_hosts = _allowed_proxy_hosts(
                host,
                self._one_header("X-Forwarded-Host"),
                self._one_header("Forwarded"),
            )
        else:
            allowed_hosts = {host}

        origin = self._one_header("Origin")
        referer = self._one_header("Referer")

        ref_parsed = None
        if referer is not None:
            ref_parsed = _parse_http_referer_origin(referer)
            if ref_parsed is None:
                raise RequestError(403, "来源页面无效")

        if origin is not None:
            orig_parsed = _parse_http_origin(origin)
            if orig_parsed is None:
                raise RequestError(403, "非法 Origin")
            orig_norm, orig_netloc, orig_host = orig_parsed
            if is_trusted_hub:
                origin_ok = (
                    orig_netloc in allowed_hosts
                    or _is_loopback_host(orig_host)
                    or site == "same-origin"
                )
            else:
                # Direct non-proxied request: require exact host+port match (block rogue localhost ports)
                origin_ok = orig_netloc == host
            if not origin_ok:
                raise RequestError(403, "仅接受同源或受信任代理请求")
            if ref_parsed is not None:
                ref_norm, ref_netloc, ref_host = ref_parsed
                ref_ok = ref_norm == orig_norm or (
                    is_trusted_hub
                    and site == "same-origin"
                    and (ref_netloc in allowed_hosts or _is_loopback_host(ref_host))
                )
                if not ref_ok:
                    raise RequestError(403, "来源页面与请求源不一致")
        elif ref_parsed is not None:
            _, ref_netloc, ref_host = ref_parsed
            if is_trusted_hub:
                ref_ok = (
                    ref_netloc in allowed_hosts
                    or _is_loopback_host(ref_host)
                    or site == "same-origin"
                )
            else:
                ref_ok = ref_netloc == host
            if not ref_ok:
                raise RequestError(403, "来源页面与当前服务不一致")

    def _parse_target(self) -> Tuple[str, Dict[str, str]]:
        raw = self.path
        if len(raw) > 4096 or not raw.startswith("/") or raw.startswith("//") or "#" in raw:
            raise RequestError(400, "请求路径无效")
        if re.search(r"%(?![a-fA-F0-9]{2})", raw):
            raise RequestError(400, "路径编码无效")
        parts = urlsplit(raw)
        if re.search(r"%2f|%5c|%00", parts.path, re.I):
            raise RequestError(400, "请求路径包含非法转义")
        path = unquote(parts.path, errors="strict")
        if "\\" in path or "\x00" in path or any(seg in (".", "..") for seg in path.split("/")):
            raise RequestError(400, "请求路径越界")
        query = parse_qs(parts.query, keep_blank_values=True, errors="strict", max_num_fields=12)
        if any(len(vals) != 1 for vals in query.values()):
            raise RequestError(400, "查询参数重复")
        return path, {k: vals[0] for k, vals in query.items()}

    def _read_json_body(self) -> Dict[str, Any]:
        cl_raw = self._one_header("Content-Length")
        if cl_raw is None:
            return {}
        try:
            size = int(cl_raw)
        except ValueError:
            raise RequestError(400, "Content-Length 无效") from None
        if size < 0 or size > MAX_BODY_BYTES:
            raise RequestError(413, f"请求体过大（上限 {MAX_BODY_BYTES // 1024}KB）")
        if size == 0:
            return {}
        raw = self.rfile.read(size)
        if len(raw) != size:
            raise RequestError(400, "请求体传输不完整")
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError, RecursionError):
            raise RequestError(400, "请求体不是合法 JSON") from None
        if not isinstance(data, dict):
            raise RequestError(400, "请求体顶层必须为 JSON 对象")
        return data

    def _write_response_headers(
        self,
        status: int,
        content_type: str,
        content_length: int,
        *,
        extra_headers: Optional[Dict[str, str]] = None,
    ) -> None:
        script_src = "'self'"
        if content_type.startswith("text/html") and self.headers.get_all("X-Forwarded-Prefix") == [PREFIX]:
            opt_hash = _optional_hub_script_hash()
            if opt_hash:
                script_src = f"'self' {opt_hash}"
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        self.send_header(
            "Content-Security-Policy",
            f"default-src 'none'; script-src {script_src}; style-src 'self'; "
            "connect-src 'self'; img-src 'self' data:; base-uri 'none'; "
            "form-action 'none'; frame-ancestors 'self'; object-src 'none'",
        )
        self.send_header("Content-Length", str(content_length))
        for k, v in (extra_headers or {}).items():
            self.send_header(k, v)
        self.send_header("Connection", "close")
        self.close_connection = True
        self.end_headers()

    def _send_bytes(
        self,
        status: int,
        content_type: str,
        payload: bytes,
        *,
        extra_headers: Optional[Dict[str, str]] = None,
    ) -> None:
        self._write_response_headers(status, content_type, len(payload), extra_headers=extra_headers)
        if self.command != "HEAD":
            self.wfile.write(payload)

    def _send_file_fd(
        self,
        status: int,
        content_type: str,
        fd: int,
        file_size: int,
        *,
        extra_headers: Optional[Dict[str, str]] = None,
    ) -> None:
        """Stream an open regular file descriptor in fixed binary chunks without UTF-8 decoding."""
        try:
            fh = os.fdopen(fd, "rb")
        except Exception:
            try:
                os.close(fd)
            except OSError:
                pass
            raise
        with fh:
            self._write_response_headers(status, content_type, file_size, extra_headers=extra_headers)
            if self.command == "HEAD":
                return
            remaining = file_size
            while remaining > 0:
                chunk = fh.read(min(DOWNLOAD_CHUNK_BYTES, remaining))
                if not chunk:
                    break
                self.wfile.write(chunk)
                remaining -= len(chunk)

    def _send_json(self, obj: Any, status: int = 200, *, extra_headers: Optional[Dict[str, str]] = None) -> None:
        data = json.dumps(obj, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
        self._send_bytes(status, "application/json; charset=utf-8", data, extra_headers=extra_headers)

    def _dispatch(self) -> None:
        host = self._validate_host()
        path, query = self._parse_target()
        app = self.server.app
        method = self.command

        if method == "OPTIONS":
            self._send_json(
                {"ok": False, "error": "不支持 OPTIONS 预检请求"},
                status=405,
                extra_headers={"Allow": "GET, HEAD, POST, PUT, PATCH, DELETE"},
            )
            return

        if method in ("GET", "HEAD"):
            if path in ASSETS:
                fname, mime = ASSETS[path]
                fpath = (STATIC_DIR / fname).resolve()
                if fpath.parent != STATIC_DIR.resolve() or not fpath.is_file():
                    raise RequestError(404, "静态资源缺失")
                self._send_bytes(200, f"{mime}; charset=utf-8", fpath.read_bytes())
                return
            if path == "/health":
                self._send_json(app.health_proof(query.get("challenge", "")))
                return

            # All /api/* endpoints require verified Hub proxy or local owner auth token when enabled
            self._check_direct_api_auth()

            if path == "/api/meta":
                self._send_json(app.get_meta())
                return
            if path == "/api/engines":
                self._send_json(app.get_engines())
                return
            if path == "/api/templates":
                self._send_json(app.list_templates())
                return
            if path == "/api/workflows":
                self._send_json(app.list_workflows())
                return
            m = re.fullmatch(r"/api/workflows/([^/]+)", path)
            if m:
                self._send_json(app.get_workflow(m.group(1)))
                return
            if path == "/api/drafts":
                self._send_json(app.list_drafts())
                return
            m = re.fullmatch(r"/api/drafts/([^/]+)", path)
            if m:
                self._send_json(app.get_draft(m.group(1)))
                return
            if path == "/api/runs":
                self._send_json(app.list_runs(query))
                return
            m = re.fullmatch(r"/api/runs/([^/]+)", path)
            if m:
                self._send_json(app.get_run(m.group(1), query))
                return
            m = re.fullmatch(r"/api/runs/([^/]+)/render-steps", path)
            if m:
                self._send_json(app.render_run_steps(m.group(1)))
                return
            m = re.fullmatch(r"/api/runs/([^/]+)/steps/([^/]+)/artifacts/([^/]+)", path)
            if m:
                is_dl = query.get("download") in ("1", "true")
                if is_dl:
                    fd, safe_name, file_size = app.open_artifact_download(
                        m.group(1), m.group(2), m.group(3)
                    )
                    self._send_file_fd(
                        200,
                        "application/octet-stream",
                        fd,
                        file_size,
                        extra_headers={
                            "Content-Disposition": f'attachment; filename="{safe_name}"',
                        },
                    )
                else:
                    art = app.get_artifact(m.group(1), m.group(2), m.group(3))
                    self._send_json(art)
                return
            raise RequestError(404, "未找到请求的资源")

        # Mutating endpoints (POST / PUT / DELETE)
        is_hub = self._check_direct_api_auth()
        self._check_origin_for_mutation(host, is_trusted_hub=is_hub)

        if method == "POST" and path == "/api/workflows/validate":
            self._send_json(app.validate_workflow(self._read_json_body()))
            return
        if method == "POST" and path == "/api/workflows":
            self._send_json(app.create_workflow(self._read_json_body()), status=201)
            return
        m = re.fullmatch(r"/api/workflows/([^/]+)", path)
        if m and method == "PUT":
            self._send_json(app.save_workflow(m.group(1), self._read_json_body()))
            return
        if m and method == "DELETE":
            body = self._read_json_body()
            expected_etag = body.get("expected_etag")
            if expected_etag is None and query.get("expected_etag"):
                expected_etag = query["expected_etag"]
            self._send_json(app.delete_workflow(m.group(1), expected_etag=expected_etag))
            return
        if method == "POST" and path == "/api/drafts":
            self._send_json(app.create_draft(self._read_json_body()), status=201)
            return
        m = re.fullmatch(r"/api/drafts/([^/]+)", path)
        if m and method == "PATCH":
            self._send_json(app.patch_draft(m.group(1), self._read_json_body()))
            return
        if m and method == "DELETE":
            body = self._read_json_body()
            expected_etag = body.get("expected_etag")
            if expected_etag is None and query.get("expected_etag"):
                expected_etag = query["expected_etag"]
            self._send_json(app.discard_draft(m.group(1), expected_etag=expected_etag))
            return
        m = re.fullmatch(r"/api/drafts/([^/]+)/approve", path)
        if m and method == "POST":
            self._send_json(app.approve_draft(m.group(1), self._read_json_body()))
            return
        m = re.fullmatch(r"/api/drafts/([^/]+)/reject", path)
        if m and method == "POST":
            self._send_json(app.reject_draft(m.group(1), self._read_json_body()))
            return
        if method == "POST" and path == "/api/runs":
            self._send_json(app.start_run(self._read_json_body()), status=201)
            return
        m = re.fullmatch(r"/api/runs/([^/]+)", path)
        if m and method == "DELETE":
            body = self._read_json_body()
            force = bool(body.get("force", False)) or query.get("force") in ("1", "true")
            self._send_json(app.delete_run(m.group(1), force=force))
            return
        m = re.fullmatch(r"/api/runs/([^/]+)/gates/([^/]+)/preview", path)
        if m and method == "POST":
            self._send_json(app.gate_preview(m.group(1), m.group(2), self._read_json_body()))
            return
        m = re.fullmatch(r"/api/runs/([^/]+)/gates/([^/]+)/decide", path)
        if m and method == "POST":
            self._send_json(app.gate_decide(m.group(1), m.group(2), self._read_json_body()))
            return
        m = re.fullmatch(r"/api/runs/([^/]+)/reopen", path)
        if m and method == "POST":
            self._send_json(app.reopen_run(m.group(1), self._read_json_body()))
            return
        m = re.fullmatch(r"/api/runs/([^/]+)/pause", path)
        if m and method == "POST":
            self._send_json(app.pause_run(m.group(1), self._read_json_body()))
            return
        m = re.fullmatch(r"/api/runs/([^/]+)/resume", path)
        if m and method == "POST":
            self._send_json(app.resume_run(m.group(1), self._read_json_body()))
            return
        m = re.fullmatch(r"/api/runs/([^/]+)/cancel", path)
        if m and method == "POST":
            self._send_json(app.cancel_run(m.group(1), self._read_json_body()))
            return
        m = re.fullmatch(r"/api/runs/([^/]+)/steps/([^/]+)/(start|done|fail)", path)
        if m and method == "POST":
            self._send_json(app.step_action(m.group(1), m.group(2), m.group(3), self._read_json_body()))
            return

        raise RequestError(404, "未找到此 API 接口")

    def _handle(self) -> None:
        with contextlib.suppress(BrokenPipeError, ConnectionResetError, TimeoutError):
            try:
                self._dispatch()
            except RequestError as exc:
                payload: Dict[str, Any] = {"ok": False, "error": str(exc)}
                if exc.code:
                    payload["code"] = exc.code
                if exc.details is not None:
                    payload["details"] = exc.details
                self._send_json(payload, status=exc.status)
            except ConfigError as exc:
                self._send_json({"ok": False, "error": f"配置错误: {exc}"}, status=500)
            except Exception as exc:
                self._send_json(
                    {"ok": False, "error": f"服务内部错误: {exc.__class__.__name__}"},
                    status=500,
                )

    do_GET = _handle
    do_HEAD = _handle
    do_POST = _handle
    do_PUT = _handle
    do_PATCH = _handle
    do_DELETE = _handle
    do_OPTIONS = _handle


def _resolve_timeout_sweep_interval(default_sec: float) -> float:
    raw = (os.environ.get("COLLIE_WF_TIMEOUT_SWEEP_SEC") or "").strip()
    if raw:
        try:
            val = float(raw)
            if val >= 0:
                return val
        except ValueError:
            pass
    return default_sec


def _is_dispatcher_enabled() -> bool:
    raw = (os.environ.get("COLLIE_WF_DISPATCHER") or "on").strip().lower()
    return raw not in ("0", "false", "off", "disabled")


def _start_timeout_sweep_thread(
    paths: RuntimePaths,
    stop_event: threading.Event,
    interval_sec: float,
    *,
    cli_runner: Optional[Any] = None,
    reap_min_age_sec: float = 15.0,
) -> Optional[threading.Thread]:
    """Run stop-confirmation, wall-clock timeout enforcement, and crash/cancel recovery when auto-dispatch is off."""
    if interval_sec <= 0:
        return None

    maintenance = WorkflowDispatcher(
        paths=paths,
        tick_interval_sec=interval_sec,
        reap_interval_sec=min(10.0, max(0.05, float(interval_sec))),
        reap_min_age_sec=reap_min_age_sec,
        max_workers=1,
        enable_dispatch=False,
        cli_runner=cli_runner,
    )

    def _loop() -> None:
        try:
            while not stop_event.wait(interval_sec):
                try:
                    maintenance.tick(dispatch=False, notify_boundaries=False)
                except Exception:
                    pass
        finally:
            maintenance.stop(timeout=1.0)

    t = threading.Thread(target=_loop, name="wf-timeout-sweep", daemon=True)
    t.start()
    return t


def serve(
    *,
    paths: Optional[RuntimePaths] = None,
    port: Optional[int] = None,
    instance_id: Optional[str] = None,
    api_token: Optional[str] = None,
    require_direct_auth: Optional[bool] = None,
    ready: Optional[Callable[[int], None]] = None,
    timeout_sweep_sec: Optional[float] = None,
) -> None:
    resolved_paths = paths or resolve_paths()
    cfg = load_config(resolved_paths)
    listen_port = cfg.port if port is None else int(port)
    if listen_port != 0 and not (1024 <= listen_port <= 65535):
        raise ConfigError(f"无效监听端口: {listen_port}")

    if require_direct_auth is None:
        env_auth = (os.environ.get("COLLIE_WF_DIRECT_AUTH") or "on").strip().lower()
        require_direct_auth = env_auth not in ("0", "false", "off")

    dispatcher: Optional[WorkflowDispatcher] = None
    stop_sweep = threading.Event()
    sweep_thread: Optional[threading.Thread] = None

    if _is_dispatcher_enabled():
        tick_interval = (
            float(timeout_sweep_sec)
            if timeout_sweep_sec is not None
            else _resolve_timeout_sweep_interval(min(2.0, max(1.0, float(cfg.refresh_seconds))))
        )
        dispatcher = WorkflowDispatcher(
            paths=resolved_paths,
            tick_interval_sec=tick_interval if tick_interval > 0 else 1.5,
        )
        if tick_interval > 0:
            dispatcher.start()
    else:
        sweep_interval = (
            float(timeout_sweep_sec)
            if timeout_sweep_sec is not None
            else _resolve_timeout_sweep_interval(min(5.0, max(1.0, float(cfg.refresh_seconds))))
        )
        sweep_thread = _start_timeout_sweep_thread(resolved_paths, stop_sweep, sweep_interval)

    app = WorkflowApp(
        paths=resolved_paths,
        instance_id=instance_id,
        api_token=api_token,
        require_direct_auth=require_direct_auth,
        dispatcher=dispatcher,
    )
    try:
        with WorkflowHTTPServer(("127.0.0.1", listen_port), app) as httpd:
            bound_port = int(httpd.server_address[1])
            if ready is not None:
                ready(bound_port)
            httpd.serve_forever(poll_interval=0.25)
    finally:
        if dispatcher is not None:
            dispatcher.stop(timeout=2.0)
        stop_sweep.set()
        if sweep_thread is not None:
            sweep_thread.join(timeout=1.0)

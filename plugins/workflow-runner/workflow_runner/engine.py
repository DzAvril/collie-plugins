"""DAG execution engine with atomic SQLite transactions, attempt artifact isolation, gates, retries, and reopen."""

from __future__ import annotations

import errno
import hashlib
import json
import os
import re
import secrets
import shutil
import sqlite3
import stat
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Mapping, Optional, Set, Tuple

from .config import RunnerConfig, load_config
from .expressions import (
    ExpressionError,
    GateChoice,
    eval_when,
    extract_strict_gate_choice_requirements,
    render_template,
)
from .paths import RuntimePaths, ensure_runtime_dirs, resolve_paths
from .schema import (
    HIGH_RISK_SAFETY_LEVELS,
    VALID_EXECUTION_MODES,
    GateOption,
    StepSpec,
    WorkflowSpec,
    find_workflow,
    is_agent_step_type,
    load_workflow_file,
    parse_workflow_dict,
    validate_inputs,
    validate_run_id,
    with_effective_execution_mode,
)
from .store import WorkflowStore


class EngineError(RuntimeError):
    """Raised on invalid state transitions or missing runs/steps."""


class EngineConflictError(EngineError):
    """Raised on concurrency conflicts (duplicate run_id, double-claim, double-decide, stale claim)."""


_INTERNAL_EXECUTOR_NAMES = frozenset({"shell-executor", "http-executor"})
_SPAWN_INFLIGHT_STALE_SEC = 45.0


def _is_pid_alive(pid: Any) -> bool:
    if isinstance(pid, bool) or not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def _parse_iso(ts: Optional[str]) -> Optional[datetime]:
    if not ts:
        return None
    s = ts.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt
    except ValueError:
        return None


def _parse_json_or_empty(raw: Optional[str]) -> Any:
    if not raw:
        return {}
    try:
        return json.loads(raw)
    except ValueError:
        return {}


def _render_nested_templates(val: Any, ctx: Mapping[str, Any]) -> Any:
    if isinstance(val, str):
        return render_template(val, ctx)
    if isinstance(val, list):
        return [_render_nested_templates(elem, ctx) for elem in val]
    if isinstance(val, Mapping):
        return {
            (render_template(k, ctx) if isinstance(k, str) else k): _render_nested_templates(v, ctx)
            for k, v in val.items()
        }
    return val


_MAX_OUTPUT_JSON_BYTES = 4 * 1024 * 1024
_JSON_SCHEMA_TOP_TYPES = frozenset({"object", "array", "string", "integer", "number", "boolean", "null"})
_ENUM_TOKEN_RE = re.compile(r"^[A-Za-z0-9_.-]+$")
_SHORTHAND_TYPE_ALIASES = {
    "str": "string",
    "string": "string",
    "int": "integer",
    "integer": "integer",
    "float": "number",
    "number": "number",
    "bool": "boolean",
    "boolean": "boolean",
    "list": "array",
    "array": "array",
    "dict": "object",
    "object": "object",
    "null": "null",
}
_ARTIFACT_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")


def _check_basic_json_type(val: Any, expected: str) -> bool:
    norm = _SHORTHAND_TYPE_ALIASES.get(expected.lower(), expected.lower())
    if norm == "string":
        return isinstance(val, str)
    if norm == "integer":
        return isinstance(val, int) and not isinstance(val, bool)
    if norm == "number":
        return isinstance(val, (int, float)) and not isinstance(val, bool)
    if norm == "boolean":
        return isinstance(val, bool)
    if norm == "array":
        return isinstance(val, list)
    if norm == "object":
        return isinstance(val, dict)
    if norm == "null":
        return val is None
    return True


def _parse_shorthand_type_spec(desc: str) -> Tuple[Optional[str], Optional[List[str]]]:
    """Parse shorthand string like 'integer', 'list of ...', 'object (...)', or 'a | b | c'."""
    s = desc.strip()
    if not s:
        return None, None
    if "|" in s:
        parts = [p.strip() for p in s.split("|")]
        if len(parts) >= 2 and all(_ENUM_TOKEN_RE.fullmatch(p) for p in parts):
            return "string", parts
    first_tok = re.split(r"[\s(\[,:/]+", s, maxsplit=1)[0].lower()
    if first_tok in _SHORTHAND_TYPE_ALIASES:
        return _SHORTHAND_TYPE_ALIASES[first_tok], None
    return None, None


def _validate_json_schema_node(val: Any, schema: Mapping[str, Any], path: str, errors: List[str]) -> None:
    expected_type = schema.get("type")
    if isinstance(expected_type, str):
        if not _check_basic_json_type(val, expected_type):
            errors.append(
                f"字段 {path} 期望类型 {expected_type}，实际为 {type(val).__name__}"
            )
            return
    elif isinstance(expected_type, list):
        str_types = [t for t in expected_type if isinstance(t, str)]
        if str_types and not any(_check_basic_json_type(val, t) for t in str_types):
            errors.append(
                f"字段 {path} 期望类型 {'|'.join(str_types)}，实际为 {type(val).__name__}"
            )
            return

    if "enum" in schema and isinstance(schema["enum"], list):
        if val not in schema["enum"]:
            errors.append(f"字段 {path} 的值 {val!r} 不在允许枚举内: {schema['enum']}")

    if isinstance(val, dict):
        req = schema.get("required")
        if isinstance(req, list):
            for rk in req:
                if isinstance(rk, str) and rk not in val:
                    errors.append(f"缺少必填字段 {path}.{rk}" if path != "$" else f"缺少必填字段 {rk!r}")
        props = schema.get("properties")
        if isinstance(props, Mapping):
            if schema.get("additionalProperties") is False:
                extra = sorted(k for k in val if k not in props)
                if extra:
                    errors.append(f"字段 {path} 包含不允许的额外键: {', '.join(repr(k) for k in extra)}")
            for k, v in val.items():
                if k in props and isinstance(props[k], Mapping):
                    child_path = f"{path}.{k}" if path != "$" else repr(k)
                    _validate_json_schema_node(v, props[k], child_path, errors)
    elif isinstance(val, list):
        items_schema = schema.get("items")
        if isinstance(items_schema, Mapping):
            for idx, item in enumerate(val):
                _validate_json_schema_node(item, items_schema, f"{path}[{idx}]", errors)


def _is_json_schema_style(output_schema: Mapping[str, Any]) -> bool:
    if isinstance(output_schema.get("properties"), Mapping):
        return True
    if isinstance(output_schema.get("required"), list):
        return True
    t = output_schema.get("type")
    if isinstance(t, str) and t.lower() in _JSON_SCHEMA_TOP_TYPES:
        json_kw = {"type", "properties", "required", "items", "enum", "additionalProperties", "description", "title"}
        if set(output_schema.keys()).issubset(json_kw):
            return True
    return False


def validate_output_against_schema(
    step_id: str,
    output_data: Any,
    output_schema: Optional[Mapping[str, Any]],
) -> None:
    """Validate `output_data` against declared `output_schema` (shorthand or JSON-Schema style)."""
    if not output_schema:
        return

    errors: List[str] = []
    if _is_json_schema_style(output_schema):
        if output_data is None:
            req = output_schema.get("required")
            if isinstance(req, list) and req:
                errors.append(
                    f"缺少必填输出字段: {', '.join(repr(k) for k in req)}（未提供 output_json）"
                )
            else:
                return
        else:
            _validate_json_schema_node(output_data, output_schema, "$", errors)
    else:
        # Shorthand map style: {"field_a": "integer", "level": "a | b | c", "field_b": {"type": "string", "required": true}}
        required_shorthand = [
            k
            for k, desc in output_schema.items()
            if isinstance(desc, Mapping) and desc.get("required") is True
        ]
        if output_data is None:
            if required_shorthand:
                errors.append(
                    f"缺少必填输出字段: {', '.join(repr(k) for k in required_shorthand)}（未提供 output_json）"
                )
            else:
                return
        elif not isinstance(output_data, dict):
            errors.append(f"输出必须为 JSON 对象，实际为 {type(output_data).__name__}")
        else:
            for rk in required_shorthand:
                if rk not in output_data:
                    errors.append(f"缺少必填字段 {rk!r}")
            unknown = sorted(k for k in output_data if k not in output_schema)
            if unknown:
                errors.append(
                    f"存在未在 output_schema 中声明的字段: {', '.join(repr(k) for k in unknown)}"
                )
            for k, v in output_data.items():
                if k not in output_schema:
                    continue
                desc = output_schema[k]
                if isinstance(desc, Mapping):
                    _validate_json_schema_node(v, desc, repr(k), errors)
                elif isinstance(desc, str):
                    norm_type, enum_vals = _parse_shorthand_type_spec(desc)
                    if norm_type and not _check_basic_json_type(v, norm_type):
                        errors.append(
                            f"字段 {k!r} 期望类型 {norm_type}，实际为 {type(v).__name__}"
                        )
                    elif enum_vals is not None and v not in enum_vals:
                        errors.append(
                            f"字段 {k!r} 的值 {v!r} 不在允许枚举内: {enum_vals}"
                        )

    if errors:
        raise EngineError(
            f"步骤 {step_id!r} 输出不符合 output_schema: {'; '.join(errors)}"
            "（如需跳过校验，请显式传递 --no-validate-output / validate_output=false）"
        )


def _reject_nan_constant(const: str) -> Any:
    raise ValueError(f"JSON 包含非有限数值常量: {const}")


def _stage_json_temp(art_dir: Path, filename: str, content: str) -> Path:
    """Write and fsync JSON to a unique temp file outside SQLite write locks."""
    tmp = art_dir / f".{filename}.tmp.{os.getpid()}.{secrets.token_hex(6)}"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
    except Exception:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    return tmp


def _read_regular_json_fd(
    dfd: int,
    filename: str,
    *,
    max_bytes: int = _MAX_OUTPUT_JSON_BYTES,
) -> Tuple[bool, Any]:
    """Read a bounded regular non-symlink JSON file from a verified directory fd.

    Returns (False, None) only when the file does not exist. Raises EngineError on
    symlinks, non-regular files, oversized payloads, or malformed JSON.
    """
    try:
        fd = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=dfd)
    except FileNotFoundError:
        return False, None
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise EngineError(f"拒绝读取符号链接产物文件: {filename}") from None
        raise EngineError(f"读取步骤产物 {filename} 失败: {exc}") from exc

    try:
        with os.fdopen(fd, "rb") as fh:
            info = os.fstat(fh.fileno())
            if not stat.S_ISREG(info.st_mode):
                raise EngineError(f"步骤产物 {filename} 不是普通文件")
            if info.st_size > max_bytes:
                raise EngineError(
                    f"步骤产物 {filename} 体积超过上限（{info.st_size} 字节 > {max_bytes // (1024 * 1024)} MiB）"
                )
            raw = fh.read(max_bytes + 1)
            if len(raw) > max_bytes:
                raise EngineError(
                    f"步骤产物 {filename} 体积超过上限（{max_bytes // (1024 * 1024)} MiB）"
                )
    except EngineError:
        raise
    except OSError as exc:
        raise EngineError(f"读取步骤产物 {filename} 失败: {exc}") from exc

    try:
        text = raw.decode("utf-8")
        return True, json.loads(text, parse_constant=_reject_nan_constant)
    except (UnicodeDecodeError, ValueError) as exc:
        raise EngineError(f"解析步骤产物 {filename} 失败（非法 UTF-8 或 JSON）: {exc}") from exc


class WorkflowEngine:
    """Stateful DAG workflow orchestrator backed by atomic SQLite state + audit events."""

    def __init__(
        self,
        *,
        paths: Optional[RuntimePaths] = None,
        config: Optional[RunnerConfig] = None,
        now_fn: Optional[Callable[[], datetime]] = None,
    ):
        self.paths = paths or resolve_paths()
        self.config = config or load_config(self.paths)
        self.store = WorkflowStore(self.paths.db_path)
        self._now_fn = now_fn or (lambda: datetime.now(timezone.utc))

    def _now_dt(self) -> datetime:
        dt = self._now_fn()
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt

    def _now_iso(self) -> str:
        return self._now_dt().strftime("%Y-%m-%dT%H:%M:%S.%fZ")

    def _log(self, message: str) -> None:
        try:
            self.paths.state_dir.mkdir(parents=True, exist_ok=True)
            line = f"[{self._now_iso()}] {message}\n"
            with self.paths.log_file.open("a", encoding="utf-8") as fh:
                fh.write(line)
        except OSError:
            pass

    def _generate_run_id(self) -> str:
        stamp = self._now_dt().strftime("%Y%m%d-%H%M%S")
        suffix = secrets.token_hex(3)
        return f"wf-{stamp}-{suffix}"

    def _safe_run_dir(self, run_id: str) -> Path:
        try:
            rid = validate_run_id(run_id)
        except ValueError as exc:
            raise EngineError(str(exc)) from exc
        runs_root = self.paths.runs_dir.expanduser().resolve()
        run_dir = (runs_root / rid).resolve()
        if run_dir.parent != runs_root or run_dir.name != rid:
            raise EngineError(f"run_id 目录越界: {run_id!r}")
        return run_dir

    def _safe_step_artifact_dir(self, run_dir_str: str, step_id: str, generation: int, next_attempt: int) -> Path:
        runs_root = self.paths.runs_dir.expanduser().resolve()
        run_dir = Path(run_dir_str).expanduser().resolve()
        if run_dir.parent != runs_root:
            raise EngineError("Run 目录越界")
        step_base = (run_dir / step_id).resolve()
        if step_base.parent != run_dir:
            raise EngineError("步骤产物目录越界")
        sub = f"attempt-{next_attempt}" if generation <= 0 else f"gen-{generation}-attempt-{next_attempt}"
        art_dir = (step_base / sub).resolve()
        if art_dir.parent != step_base:
            raise EngineError("尝试产物目录越界")
        return art_dir

    def _open_verified_step_artifact_dir(
        self,
        run_id: str,
        step_id: str,
        artifact_path_str: str,
        *,
        create: bool = False,
    ) -> Tuple[int, Path]:
        """Verify `artifact_path_str` is strictly inside `<runs_dir>/<run_id>/<step_id>` without symlinks.

        Steps through each component from `runs_dir` using `dir_fd` + `O_NOFOLLOW | O_DIRECTORY`.
        """
        if not artifact_path_str or "\x00" in artifact_path_str:
            raise EngineError("步骤产物路径非法")
        if any(seg in (".", "..") for seg in artifact_path_str.replace("\\", "/").split("/")):
            raise EngineError("步骤产物路径包含非法相对跳转")

        runs_raw = self.paths.runs_dir.expanduser()
        runs_root = runs_raw.resolve()
        if create:
            runs_root.mkdir(parents=True, exist_ok=True)

        raw_art = Path(artifact_path_str).expanduser()
        if any(part in (".", "..") for part in raw_art.parts):
            raise EngineError("步骤产物路径越界")

        rel: Optional[Path] = None
        for base in (runs_root, runs_raw):
            try:
                rel = raw_art.relative_to(base)
                break
            except ValueError:
                continue
        if rel is None or len(rel.parts) < 2 or rel.parts[0] != run_id or rel.parts[1] != step_id:
            raise EngineError("步骤产物目录不属于当前 Run/Step 或越界")

        rel_parts = rel.parts
        dir_flags = os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_DIRECTORY", 0)
        try:
            cur_fd = os.open(runs_root, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        except OSError as exc:
            raise EngineError(f"无法打开产物根目录: {exc}") from exc

        cur_path = runs_root
        for part in rel_parts:
            cur_path = cur_path / part
            if create:
                try:
                    os.mkdir(part, 0o700, dir_fd=cur_fd)
                except FileExistsError:
                    pass
                except OSError as exc:
                    os.close(cur_fd)
                    raise EngineError(f"无法创建产物目录: {exc}") from exc
            try:
                nxt_fd = os.open(part, dir_flags, dir_fd=cur_fd)
            except OSError as exc:
                os.close(cur_fd)
                if exc.errno == errno.ELOOP:
                    raise EngineError("拒绝访问符号链接产物目录") from None
                raise EngineError(f"无法打开步骤产物目录: {exc}") from exc
            os.close(cur_fd)
            cur_fd = nxt_fd
        return cur_fd, cur_path

    def _archive_legacy_step_files(self, run_dir_str: str, step_id: str, stamp: str) -> None:
        """Archive any loose files placed directly inside `<run_dir>/<step_id>/` (legacy v0.1/v0.2 runs)."""
        try:
            runs_root = self.paths.runs_dir.expanduser().resolve()
            run_dir = Path(run_dir_str).expanduser().resolve()
            if run_dir.parent != runs_root:
                return
            step_base = (run_dir / step_id).resolve()
            if step_base.parent != run_dir or not step_base.is_dir() or step_base.is_symlink():
                return
            loose_files = [
                p for p in step_base.iterdir()
                if p.is_file() and not p.is_symlink() and not p.name.startswith(".")
            ]
            if not loose_files:
                return
            arch_dir = step_base / "_archive" / f"reopen-{stamp}"
            arch_dir.mkdir(parents=True, exist_ok=True)
            for lf in loose_files:
                try:
                    shutil.move(str(lf), str(arch_dir / lf.name))
                except OSError:
                    pass
        except OSError:
            pass

    def _load_run_bundle_tx(
        self, conn: sqlite3.Connection, run_id: str
    ) -> Tuple[Dict[str, Any], WorkflowSpec, List[Dict[str, Any]]]:
        run_row = self.store.get_run_tx(conn, run_id)
        if run_row is None:
            raise EngineError(f"未找到 Run: {run_id}")
        snapshot = json.loads(run_row["workflow_snapshot_json"])
        spec = parse_workflow_dict(
            snapshot,
            source_path=snapshot.get("source_path"),
            default_worker_kind=self.config.default_worker_kind,
            default_effort=self.config.default_effort,
            default_timeout_sec=self.config.default_timeout_sec,
            default_stall_timeout_sec=self.config.default_stall_timeout_sec,
            allow_unregistered_worker_kind=True,
        )
        steps = self.store.get_step_runs_tx(conn, run_id)
        return run_row, spec, steps

    @staticmethod
    def _resolve_run_metadata(run_row: Mapping[str, Any]) -> Dict[str, Any]:
        meta = _parse_json_or_empty(run_row.get("metadata_json"))
        return dict(meta) if isinstance(meta, Mapping) else {}

    @classmethod
    def _resolve_run_execution_mode(cls, run_row: Mapping[str, Any], spec: WorkflowSpec) -> str:
        if "workflow_snapshot_json" in run_row:
            return cls._resolve_stored_execution_mode(run_row)
        meta = cls._resolve_run_metadata(run_row)
        raw_mode = meta.get("execution_mode")
        if isinstance(raw_mode, str) and raw_mode.strip().lower() in VALID_EXECUTION_MODES:
            return raw_mode.strip().lower()
        return spec.execution_mode

    @classmethod
    def _resolve_run_topic(cls, run_row: Mapping[str, Any]) -> Optional[str]:
        meta = cls._resolve_run_metadata(run_row)
        raw_topic = meta.get("topic")
        if isinstance(raw_topic, str) and raw_topic.strip():
            return raw_topic.strip()
        return None

    @staticmethod
    def _high_risk_step_action_digest(sspec: StepSpec) -> str:
        """Compute canonical SHA-256 digest of a high-risk step's executable action & gate binding."""
        payload = {
            "id": sspec.id,
            "type": sspec.type,
            "safety": sspec.safety,
            "allow_auto_write": bool(sspec.allow_auto_write),
            "needs": list(sspec.needs),
            "when": sspec.when,
            "required_gate": sspec.required_gate.to_dict() if sspec.required_gate is not None else None,
            "worker_kind": sspec.worker_kind,
            "effort": sspec.effort,
            "model": sspec.model,
            "cwd": sspec.cwd,
            "machine": sspec.machine,
            "skills": list(sspec.skills),
            "prompt": sspec.prompt,
            "argv": list(sspec.argv) if sspec.argv is not None else None,
            "command": sspec.command,
            "parse_json": sspec.parse_json,
            "allow_exit_codes": list(sspec.allow_exit_codes),
            "method": sspec.method,
            "url": sspec.url,
            "headers": dict(sspec.headers) if sspec.headers is not None else None,
            "body": sspec.body,
            "expect_status": list(sspec.expect_status),
        }
        raw = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()

    @staticmethod
    def _gate_options_digest(gate_spec: StepSpec) -> str:
        """Compute canonical SHA-256 digest of a gate's prompt & options authorization semantics."""
        payload = {
            "id": gate_spec.id,
            "prompt": gate_spec.prompt,
            "options": [o.to_dict() for o in gate_spec.options],
        }
        raw = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()

    @classmethod
    def _extract_high_risk_required_checks(
        cls,
        spec: WorkflowSpec,
        spec_map: Mapping[str, StepSpec],
        sspec: StepSpec,
    ) -> List[Tuple[str, Set[str]]]:
        ancestors = spec.ancestors_of(sspec.id)
        required_checks: List[Tuple[str, Set[str]]] = []
        if sspec.required_gate is not None:
            required_checks.append((sspec.required_gate.gate, set(sspec.required_gate.choices)))
        elif sspec.when:
            try:
                strict_reqs = extract_strict_gate_choice_requirements(sspec.when)
            except ExpressionError:
                strict_reqs = {}
            for gid, req_choices in strict_reqs.items():
                if gid in ancestors and gid in spec_map and spec_map[gid].type == "gate" and req_choices:
                    required_checks.append((gid, set(req_choices)))
        return required_checks

    @classmethod
    def _check_required_gate_satisfied(
        cls,
        spec_map: Mapping[str, StepSpec],
        step_by_id: Mapping[str, Mapping[str, Any]],
        sspec: StepSpec,
    ) -> Tuple[bool, Optional[str], Optional[str]]:
        """Evaluate explicit `sspec.required_gate` against an already-settled gate step.

        Returns `(satisfied, skip_reason, actual_choice_label)`.
        """
        if sspec.required_gate is None:
            return True, None, None
        gate_id = sspec.required_gate.gate
        gate_spec = spec_map.get(gate_id)
        gate_sr = step_by_id.get(gate_id)
        if gate_spec is None or gate_spec.type != "gate" or gate_sr is None:
            return False, f"所需前置人工门禁 {gate_id!r} 不存在或已失效，已跳过", None
        g_status = str(gate_sr.get("status") or "")
        if g_status == "skipped":
            return False, f"所需前置人工门禁 {gate_id!r} 已跳过，未获授权，已跳过", None
        if g_status != "completed":
            return True, None, None
        raw_decision = str(gate_sr.get("choice") or "").strip()
        if not raw_decision:
            return False, f"前置人工门禁 {gate_id!r} 缺少拍板决定，已跳过", None
        try:
            chosen_opt = cls._resolve_gate_option(gate_spec, raw_decision)
        except EngineError:
            return False, f"前置人工门禁 {gate_id!r} 的决定 {raw_decision!r} 不匹配有效选项，已跳过", raw_decision
        decision_aliases = {chosen_opt.label}
        if chosen_opt.value is not None:
            decision_aliases.add(chosen_opt.value)
        allowed_aliases: Set[str] = set()
        for raw_allowed in sspec.required_gate.choices:
            for opt in gate_spec.options:
                if raw_allowed == opt.label or (opt.value is not None and raw_allowed == opt.value):
                    allowed_aliases.add(opt.label)
                    if opt.value is not None:
                        allowed_aliases.add(opt.value)
        if decision_aliases & allowed_aliases:
            return True, None, chosen_opt.label
        return (
            False,
            f"前置人工门禁 {gate_id!r} 未批准授权（实际决定: {chosen_opt.label}），已跳过",
            chosen_opt.label,
        )

    @classmethod
    def _build_gate_decision_artifacts(
        cls,
        spec: WorkflowSpec,
        sspec: StepSpec,
        chosen_opt: GateOption,
        note: Optional[str] = None,
        *,
        include_approval_digests: bool = True,
    ) -> Tuple[str, str, Optional[str], Dict[str, Any]]:
        """Normalize a gate decision & build `(canonical_choice, clean_note, choice_value, gate_output)`."""
        canonical_choice = chosen_opt.label
        clean_note = (note or "").strip()
        choice_value = chosen_opt.value
        output_choice = choice_value if choice_value is not None else canonical_choice
        gate_output: Dict[str, Any] = {
            "choice": output_choice,
            "choice_label": canonical_choice,
            "note": clean_note,
        }
        if choice_value is not None:
            gate_output["choice_value"] = choice_value
        if include_approval_digests:
            spec_map = spec.step_map()
            gate_output["approval_gate_digest"] = cls._gate_options_digest(sspec)
            hr_digests: Dict[str, str] = {}
            for dsid in spec.downstream_closure(sspec.id):
                if dsid == sspec.id:
                    continue
                dspec = spec_map.get(dsid)
                if dspec is not None and dspec.safety in HIGH_RISK_SAFETY_LEVELS and not dspec.allow_auto_write:
                    hr_digests[dsid] = cls._high_risk_step_action_digest(dspec)
            gate_output["approved_high_risk_digests"] = hr_digests
        return canonical_choice, clean_note, choice_value, gate_output

    @classmethod
    def _verify_high_risk_gate_approval(
        cls,
        spec: WorkflowSpec,
        spec_map: Mapping[str, StepSpec],
        step_by_id: Mapping[str, Mapping[str, Any]],
        sspec: StepSpec,
    ) -> None:
        ancestors = spec.ancestors_of(sspec.id)
        required_checks = cls._extract_high_risk_required_checks(spec, spec_map, sspec)

        if not required_checks:
            raise EngineError(
                f"安全门控拦截：步骤 {sspec.id!r} (safety={sspec.safety}) 未显式声明授权的前置人工门禁及允许选项"
            )

        cur_action_digest = cls._high_risk_step_action_digest(sspec)
        for gate_id, allowed_raw in required_checks:
            if gate_id not in ancestors or gate_id not in spec_map or spec_map[gate_id].type != "gate":
                raise EngineError(
                    f"安全门控拦截：步骤 {sspec.id!r} (safety={sspec.safety}) 声明的门禁 {gate_id!r} 不是有效的前置人工门禁"
                )
            gate_spec = spec_map[gate_id]
            gate_sr = step_by_id.get(gate_id)
            if not gate_sr or gate_sr.get("status") != "completed":
                gate_status = gate_sr.get("status") if gate_sr else "missing"
                raise EngineError(
                    f"安全门控拦截：步骤 {sspec.id!r} (safety={sspec.safety}) 所需的前置人工门禁 {gate_id!r} 未完成批准（当前状态: {gate_status}）"
                )
            # Verify approval-binding digests so `reopen --refresh-spec` cannot reuse an old approval
            # after the gate's options or the high-risk step's executable definition changed.
            gate_out = _parse_json_or_empty(gate_sr.get("output_json"))
            if isinstance(gate_out, Mapping):
                bound_gate_digest = gate_out.get("approval_gate_digest")
                if isinstance(bound_gate_digest, str) and bound_gate_digest:
                    if bound_gate_digest != cls._gate_options_digest(gate_spec):
                        raise EngineError(
                            f"安全门控拦截：前置人工门禁 {gate_id!r} 的选项或说明在批准后已变更，旧批准已失效，请从门禁 {gate_id!r} 重新审批"
                        )
                bound_hr = gate_out.get("approved_high_risk_digests")
                if isinstance(bound_hr, Mapping):
                    expected_digest = bound_hr.get(sspec.id)
                    if expected_digest != cur_action_digest:
                        raise EngineError(
                            f"安全门控拦截：高风险步骤 {sspec.id!r} (safety={sspec.safety}) 的执行定义在门禁 {gate_id!r} 批准后已变更或新增，禁止复用旧批准，请从门禁 {gate_id!r} 重新审批"
                        )
            raw_decision = str(gate_sr.get("choice") or "").strip()
            if not raw_decision:
                raise EngineError(
                    f"安全门控拦截：步骤 {sspec.id!r} (safety={sspec.safety}) 所需的前置人工门禁 {gate_id!r} 缺少拍板决定"
                )
            try:
                chosen_opt = cls._resolve_gate_option(gate_spec, raw_decision)
            except EngineError:
                raise EngineError(
                    f"安全门控拦截：步骤 {sspec.id!r} (safety={sspec.safety}) 门禁 {gate_id!r} 的决定 {raw_decision!r} 无法匹配有效选项"
                ) from None
            decision_aliases = {chosen_opt.label}
            if chosen_opt.value is not None:
                decision_aliases.add(chosen_opt.value)
            allowed_aliases: Set[str] = set()
            for raw_allowed in allowed_raw:
                for opt in gate_spec.options:
                    if raw_allowed == opt.label or (opt.value is not None and raw_allowed == opt.value):
                        allowed_aliases.add(opt.label)
                        if opt.value is not None:
                            allowed_aliases.add(opt.value)
            if not (decision_aliases & allowed_aliases):
                raise EngineError(
                    f"安全门控拦截：步骤 {sspec.id!r} (safety={sspec.safety}) 未获前置人工门禁 {gate_id!r} 批准（实际决定: {chosen_opt.label!r}）"
                )

    @staticmethod
    def _resolve_gate_option(sspec: StepSpec, raw_choice: str) -> GateOption:
        """Resolve a submitted gate choice (matching label or stable value) to a unique GateOption."""
        matched: List[GateOption] = [
            opt
            for opt in sspec.options
            if raw_choice == opt.label or (opt.value is not None and raw_choice == opt.value)
        ]
        if not matched:
            valid_labels = [o.label for o in sspec.options]
            raise EngineError(
                f"无效门禁选项 {raw_choice!r}，可选: {', '.join(valid_labels)}"
            )
        if len(matched) > 1:
            raise EngineError(f"门禁选项 {raw_choice!r} 命中多个候选项，无法唯一解析")
        return matched[0]

    @staticmethod
    def _reopen_edge_key(trigger_step_id: str, target_step_id: str) -> str:
        return f"{trigger_step_id}->{target_step_id}"

    @classmethod
    def _get_reopen_edge_count(
        cls,
        run_row: Mapping[str, Any],
        trigger_step_id: str,
        target_step_id: str,
        sr: Optional[Mapping[str, Any]] = None,
    ) -> int:
        meta = _parse_json_or_empty(run_row.get("metadata_json"))
        meta_cnt = 0
        if isinstance(meta, Mapping):
            counts = meta.get("reopen_loop_counts")
            if isinstance(counts, Mapping):
                raw_val = counts.get(cls._reopen_edge_key(trigger_step_id, target_step_id))
                if isinstance(raw_val, int) and not isinstance(raw_val, bool) and raw_val > 0:
                    meta_cnt = raw_val
        sr_cnt = int(sr.get("loop_count") or 0) if sr is not None else 0
        return max(sr_cnt, meta_cnt)

    @classmethod
    def _build_context(
        cls,
        run_row: Mapping[str, Any],
        spec: WorkflowSpec,
        step_rows: List[Dict[str, Any]],
    ) -> Dict[str, Any]:
        inputs = _parse_json_or_empty(run_row.get("inputs_json"))
        spec_map = spec.step_map()
        steps_ctx: Dict[str, Any] = {}
        max_gen = 0
        for sr in step_rows:
            sid = sr["step_id"]
            sspec = spec_map.get(sid)
            gen = int(sr.get("generation") or 0)
            if gen > max_gen:
                max_gen = gen
            raw_choice = sr.get("choice")
            choice_val: Any = raw_choice
            choice_value_only: Optional[str] = None
            raw_output = _parse_json_or_empty(sr.get("output_json"))
            output_ctx: Any = raw_output
            if isinstance(raw_choice, str) and raw_choice and sspec is not None and sspec.type == "gate":
                matched_opt = next(
                    (
                        o
                        for o in sspec.options
                        if raw_choice == o.label or (o.value is not None and raw_choice == o.value)
                    ),
                    None,
                )
                if matched_opt is not None:
                    choice_val = GateChoice(matched_opt.label, matched_opt.value)
                    choice_value_only = matched_opt.value
                    if isinstance(raw_output, dict):
                        out_copy = dict(raw_output)
                        primary_out_choice = (
                            matched_opt.value if matched_opt.value is not None else matched_opt.label
                        )
                        out_copy["choice"] = GateChoice(primary_out_choice, matched_opt.label)
                        out_copy.setdefault("choice_label", matched_opt.label)
                        if matched_opt.value is not None:
                            out_copy.setdefault("choice_value", matched_opt.value)
                        output_ctx = out_copy
            eff_loop = (
                cls._get_reopen_edge_count(run_row, sid, sspec.reopen_on.target, sr)
                if sspec is not None and sspec.reopen_on is not None
                else int(sr.get("loop_count") or 0)
            )
            steps_ctx[sid] = {
                "status": sr["status"],
                "artifact_path": sr["artifact_path"],
                "summary": sr.get("summary") or "",
                "choice": choice_val,
                "choice_value": choice_value_only,
                "note": sr.get("decision_note") or "",
                "output": output_ctx,
                "attempt": sr.get("attempt", 0),
                "generation": gen,
                "loop_count": eff_loop,
                "error": sr.get("error") or "",
            }
        return {
            "inputs": inputs,
            "run": {
                "id": run_row["run_id"],
                "workflow_id": run_row["workflow_id"],
                "run_dir": run_row["run_dir"],
                "created_at": run_row["created_at"],
                "status": run_row["status"],
                "generation": max_gen,
            },
            "workflow": {
                "id": spec.id,
                "name": spec.name,
                "version": spec.version,
            },
            "steps": steps_ctx,
        }

    def _enforce_step_timeout_tx(
        self,
        conn: sqlite3.Connection,
        run_row: Mapping[str, Any],
        sr: Dict[str, Any],
        *,
        elapsed: float,
        cur_iso: str,
    ) -> Dict[str, Any]:
        """Transition an overdue `running` step to retry-pending or failed and clear its claim_id."""
        run_id = str(run_row["run_id"])
        step_id = str(sr["step_id"])
        cur_attempt = int(sr["attempt"])
        attempt = cur_attempt if cur_attempt > 0 else 1
        max_retries = int(sr["max_retries"])
        timeout_sec = int(sr["timeout_sec"])
        gen = int(sr.get("generation") or 0)
        err_msg = f"执行超时 ({round(elapsed, 1)}s > {timeout_sec}s)"

        self.store.append_event_tx(
            conn,
            run_id,
            "step_timed_out",
            step_id=step_id,
            payload={
                "timeout_sec": timeout_sec,
                "elapsed_sec": round(elapsed, 2),
                "attempt": attempt,
                "max_retries": max_retries,
                "worker_name": sr.get("worker_name"),
            },
            now=cur_iso,
        )

        if attempt <= max_retries:
            next_art_dir = self._safe_step_artifact_dir(
                run_row["run_dir"], step_id, gen, attempt + 1
            )
            next_art_dir.mkdir(parents=True, exist_ok=True)
            self.store.update_step_tx(
                conn,
                run_id,
                step_id,
                {
                    "status": "pending",
                    "attempt": attempt,
                    "worker_name": None,
                    "claim_id": None,
                    "artifact_path": str(next_art_dir),
                    "error": err_msg,
                    "timed_out": 1,
                    "finished_at": cur_iso,
                },
                now=cur_iso,
            )
            self.store.append_event_tx(
                conn,
                run_id,
                "step_retry_scheduled",
                step_id=step_id,
                payload={
                    "reason": "timeout",
                    "completed_attempts": attempt,
                    "max_retries": max_retries,
                },
                now=cur_iso,
            )
            sr["status"] = "pending"
            sr["worker_name"] = None
            sr["claim_id"] = None
            sr["artifact_path"] = str(next_art_dir)
            sr["error"] = err_msg
            sr["timed_out"] = 1
            sr["finished_at"] = cur_iso
            return {
                "run_id": run_id,
                "step_id": step_id,
                "step_status": "pending",
                "retry_scheduled": True,
                "elapsed_sec": round(elapsed, 2),
                "timeout_sec": timeout_sec,
                "error": err_msg,
            }

        self.store.update_step_tx(
            conn,
            run_id,
            step_id,
            {
                "status": "failed",
                "attempt": attempt,
                "claim_id": None,
                "error": err_msg,
                "timed_out": 1,
                "finished_at": cur_iso,
            },
            now=cur_iso,
        )
        self.store.append_event_tx(
            conn,
            run_id,
            "step_failed_terminal",
            step_id=step_id,
            payload={
                "attempt": attempt,
                "max_retries": max_retries,
                "timed_out": True,
                "error": err_msg,
            },
            now=cur_iso,
        )
        sr["status"] = "failed"
        sr["claim_id"] = None
        sr["error"] = err_msg
        sr["timed_out"] = 1
        sr["finished_at"] = cur_iso
        return {
            "run_id": run_id,
            "step_id": step_id,
            "step_status": "failed",
            "retry_scheduled": False,
            "elapsed_sec": round(elapsed, 2),
            "timeout_sec": timeout_sec,
            "error": err_msg,
        }

    def _advance_run_tx(
        self,
        conn: sqlite3.Connection,
        run_id: str,
        *,
        now_dt: Optional[datetime] = None,
        now_iso: Optional[str] = None,
    ) -> Tuple[Dict[str, Any], WorkflowSpec, List[Dict[str, Any]]]:
        """Advance DAG state to fixed point inside the caller's atomic transaction."""
        run_row, spec, step_rows = self._load_run_bundle_tx(conn, run_id)
        if run_row["status"] in ("paused", "cancelled"):
            return run_row, spec, step_rows

        spec_map = spec.step_map()
        cur_dt = now_dt or self._now_dt()
        cur_iso = now_iso or cur_dt.strftime("%Y-%m-%dT%H:%M:%S.%fZ")

        # 1. Timeout enforcement on overdue running steps
        for sr in step_rows:
            if sr["status"] == "running" and sr.get("timeout_sec"):
                # Never release a claim that is already fenced in reaping (awaiting confirmed worker stop).
                if self._get_reaping_claim_entry(run_row, str(sr["step_id"]), sr.get("claim_id")) is not None:
                    continue
                started = _parse_iso(sr.get("started_at"))
                if started is not None:
                    elapsed = (cur_dt - started).total_seconds()
                    if elapsed > float(sr["timeout_sec"]):
                        if self._requires_fenced_timeout_reap(run_row, sr):
                            # Autonomous agent step: keep claim intact and register pending stop fence
                            # atomically so Dispatcher confirms worker exit before releasing claim.
                            reason = f"执行超时 ({round(elapsed, 1)}s > {int(sr['timeout_sec'])}s)"
                            self._fence_step_reap_tx(
                                conn,
                                run_row,
                                sr,
                                reason=reason,
                                kind="timeout",
                                now_iso=cur_iso,
                                initial_attempts=0,
                            )
                            continue
                        self._enforce_step_timeout_tx(
                            conn, run_row, sr, elapsed=elapsed, cur_iso=cur_iso
                        )

        # 1.5. Flush any deferred `reopen_on` cascades whose reaping blockers have all cleared
        step_by_id = {sr["step_id"]: sr for sr in step_rows}
        deferred_blocked_steps = self._flush_pending_reopens_tx(
            conn,
            run_row=run_row,
            spec=spec,
            step_by_id=step_by_id,
            now_dt=cur_dt,
            now_iso=cur_iso,
        )

        # 2. Fixed-point DAG evaluation for pending steps
        changed = True
        while changed:
            changed = False
            for sid in spec.topo_order:
                if sid in deferred_blocked_steps:
                    continue
                sr = step_by_id[sid]
                if sr["status"] != "pending":
                    continue
                sspec = spec_map[sid]
                dep_statuses = [step_by_id[d]["status"] for d in sspec.needs]

                if any(st in ("failed", "cancelled") for st in dep_statuses):
                    continue
                if not all(st in ("completed", "skipped") for st in dep_statuses):
                    continue

                if sspec.when:
                    ctx = self._build_context(run_row, spec, step_rows)
                    cond_ok = eval_when(sspec.when, ctx)
                    if not cond_ok:
                        reason = f"条件不满足，已跳过 ({sspec.when})"
                        self.store.update_step_tx(
                            conn,
                            run_id,
                            sid,
                            {
                                "status": "skipped",
                                "summary": reason,
                                "finished_at": cur_iso,
                            },
                            now=cur_iso,
                        )
                        self.store.append_event_tx(
                            conn,
                            run_id,
                            "step_skipped",
                            step_id=sid,
                            payload={"reason": "when_false", "when": sspec.when},
                            now=cur_iso,
                        )
                        sr["status"] = "skipped"
                        sr["summary"] = reason
                        sr["finished_at"] = cur_iso
                        changed = True
                        continue
                elif any(st == "skipped" for st in dep_statuses):
                    reason = "上游依赖已跳过，级联跳过"
                    self.store.update_step_tx(
                        conn,
                        run_id,
                        sid,
                        {
                            "status": "skipped",
                            "summary": reason,
                            "finished_at": cur_iso,
                        },
                        now=cur_iso,
                    )
                    self.store.append_event_tx(
                        conn,
                        run_id,
                        "step_skipped",
                        step_id=sid,
                        payload={"reason": "upstream_skipped"},
                        now=cur_iso,
                    )
                    sr["status"] = "skipped"
                    sr["summary"] = reason
                    sr["finished_at"] = cur_iso
                    changed = True
                    continue

                if sspec.required_gate is not None:
                    rg_ok, rg_reason, rg_actual = self._check_required_gate_satisfied(
                        spec_map, step_by_id, sspec
                    )
                    if not rg_ok:
                        reason = rg_reason or f"前置人工门禁 {sspec.required_gate.gate!r} 未批准授权，已跳过"
                        self.store.update_step_tx(
                            conn,
                            run_id,
                            sid,
                            {
                                "status": "skipped",
                                "summary": reason,
                                "finished_at": cur_iso,
                            },
                            now=cur_iso,
                        )
                        self.store.append_event_tx(
                            conn,
                            run_id,
                            "step_skipped",
                            step_id=sid,
                            payload={
                                "reason": "required_gate_not_approved",
                                "gate": sspec.required_gate.gate,
                                "actual_choice": rg_actual,
                                "allowed_choices": list(sspec.required_gate.choices),
                            },
                            now=cur_iso,
                        )
                        sr["status"] = "skipped"
                        sr["summary"] = reason
                        sr["finished_at"] = cur_iso
                        changed = True
                        continue

                if sspec.type == "gate":
                    self.store.update_step_tx(
                        conn,
                        run_id,
                        sid,
                        {"status": "waiting_gate", "started_at": cur_iso},
                        now=cur_iso,
                    )
                    self.store.append_event_tx(
                        conn,
                        run_id,
                        "gate_waiting",
                        step_id=sid,
                        payload={"options": [o.label for o in sspec.options]},
                        now=cur_iso,
                    )
                    sr["status"] = "waiting_gate"
                    sr["started_at"] = cur_iso
                    changed = True

        # 3. Derive overall run status
        running_steps = [sr for sr in step_rows if sr["status"] == "running"]
        waiting_gates = [sr for sr in step_rows if sr["status"] == "waiting_gate"]
        failed_steps = [sr for sr in step_rows if sr["status"] == "failed"]

        ready_auto: List[Dict[str, Any]] = []
        for sid in spec.topo_order:
            if sid in deferred_blocked_steps:
                continue
            sr = step_by_id[sid]
            if sr["status"] == "pending" and spec_map[sid].type != "gate":
                dep_statuses = [step_by_id[d]["status"] for d in spec_map[sid].needs]
                if all(st in ("completed", "skipped") for st in dep_statuses):
                    ready_auto.append(sr)

        all_terminal_ok = (
            not deferred_blocked_steps
            and all(sr["status"] in ("completed", "skipped") for sr in step_rows)
        )
        old_status = run_row["status"]

        if all_terminal_ok:
            new_status = "completed"
        elif running_steps or ready_auto or deferred_blocked_steps:
            new_status = "running"
        elif waiting_gates:
            new_status = "waiting_gate"
        elif failed_steps:
            new_status = "failed"
        else:
            new_status = "failed"

        if new_status != old_status:
            update_fields: Dict[str, Any] = {"status": new_status}
            if new_status in ("completed", "failed"):
                update_fields["finished_at"] = cur_iso
                if new_status == "failed":
                    if failed_steps:
                        errs = [f"{s['step_id']}: {s.get('error') or 'failed'}" for s in failed_steps]
                        update_fields["error"] = "; ".join(errs)
                    else:
                        update_fields["error"] = "存在无法继续推进的阻塞步骤"
            else:
                update_fields["finished_at"] = None
                update_fields["error"] = None
            self.store.update_run_tx(conn, run_id, update_fields, now=cur_iso)
            run_row["status"] = new_status
            run_row["updated_at"] = cur_iso
            run_row["finished_at"] = update_fields.get("finished_at")
            run_row["error"] = update_fields.get("error")
            if new_status == "completed":
                self.store.append_event_tx(conn, run_id, "run_completed", now=cur_iso)
            elif new_status == "failed":
                self.store.append_event_tx(
                    conn,
                    run_id,
                    "run_failed",
                    payload={"error": update_fields.get("error", "")},
                    now=cur_iso,
                )

        return run_row, spec, step_rows

    @staticmethod
    def _build_ready_step_item(
        ctx: Mapping[str, Any],
        sspec: StepSpec,
        sr: Mapping[str, Any],
    ) -> Dict[str, Any]:
        sid = sspec.id
        rendered_prompt = render_template(sspec.prompt, ctx) if sspec.prompt else ""
        rendered_cwd = render_template(sspec.cwd, ctx) if sspec.cwd else None
        rendered_model = render_template(sspec.model, ctx) if sspec.model else None
        rendered_machine = render_template(sspec.machine, ctx) if sspec.machine else None
        ready_item: Dict[str, Any] = {
            "step_id": sid,
            "title": sspec.title,
            "type": sspec.type,
            "needs": list(sspec.needs),
            "safety": sspec.safety,
            "allow_auto_write": sspec.allow_auto_write,
            "worker_kind": sspec.worker_kind,
            "effort": sspec.effort,
            "model": rendered_model,
            "cwd": rendered_cwd,
            "machine": rendered_machine,
            "skills": list(sspec.skills),
            "timeout_sec": sspec.timeout_sec,
            "attempt": sr["attempt"],
            "next_attempt": sr["attempt"] + 1,
            "generation": int(sr.get("generation") or 0),
            "loop_count": int(sr.get("loop_count") or 0),
            "max_retries": sspec.max_retries,
            "last_error": sr.get("error"),
            "artifact_path": sr["artifact_path"],
            "output_schema": sspec.output_schema,
            "rendered_prompt": rendered_prompt,
        }
        if sspec.reopen_on is not None:
            ready_item["reopen_on"] = sspec.reopen_on.to_dict()
        if sspec.type == "shell":
            ready_item["argv"] = (
                [render_template(arg, ctx) for arg in sspec.argv]
                if sspec.argv is not None
                else None
            )
            ready_item["command"] = (
                render_template(sspec.command, ctx)
                if sspec.command is not None
                else None
            )
            ready_item["parse_json"] = bool(sspec.parse_json)
            ready_item["allow_exit_codes"] = list(sspec.allow_exit_codes)
        elif sspec.type == "http":
            ready_item["method"] = sspec.method
            ready_item["url"] = render_template(sspec.url, ctx) if sspec.url else ""
            ready_item["headers"] = (
                {k: render_template(v, ctx) for k, v in sspec.headers.items()}
                if sspec.headers is not None
                else {}
            )
            ready_item["body"] = (
                _render_nested_templates(sspec.body, ctx)
                if sspec.body is not None
                else None
            )
            ready_item["expect_status"] = list(sspec.expect_status)
            ready_item["parse_json"] = True if sspec.parse_json is None else bool(sspec.parse_json)
        return ready_item

    def _build_next_payload(
        self,
        run_row: Mapping[str, Any],
        spec: WorkflowSpec,
        step_rows: List[Dict[str, Any]],
        *,
        now_dt: datetime,
    ) -> Dict[str, Any]:
        ctx = self._build_context(run_row, spec, step_rows)
        spec_map = spec.step_map()
        step_by_id = {sr["step_id"]: sr for sr in step_rows}

        ready_steps: List[Dict[str, Any]] = []
        waiting_gates: List[Dict[str, Any]] = []
        running_steps: List[Dict[str, Any]] = []
        deferred_blocked_steps = self._get_deferred_reopen_blocked_steps(run_row)

        if run_row["status"] not in ("paused", "cancelled", "completed", "failed"):
            for sid in spec.topo_order:
                sr = step_by_id[sid]
                sspec = spec_map[sid]
                if sr["status"] == "running":
                    started = _parse_iso(sr.get("started_at"))
                    elapsed = round((now_dt - started).total_seconds(), 1) if started else 0.0
                    is_to = bool(sr.get("timed_out")) or (
                        sr.get("timeout_sec") is not None and elapsed > float(sr["timeout_sec"])
                    )
                    running_steps.append(
                        {
                            "step_id": sid,
                            "title": sspec.title,
                            "worker_name": sr.get("worker_name"),
                            "claim_id": sr.get("claim_id"),
                            "attempt": sr["attempt"],
                            "started_at": sr.get("started_at"),
                            "elapsed_sec": elapsed,
                            "timeout_sec": sr.get("timeout_sec"),
                            "timed_out": is_to,
                            "artifact_path": sr["artifact_path"],
                        }
                    )
                elif sr["status"] == "waiting_gate":
                    rendered_prompt = render_template(sspec.prompt, ctx) if sspec.prompt else ""
                    waiting_gates.append(
                        {
                            "step_id": sid,
                            "title": sspec.title,
                            "type": "gate",
                            "safety": sspec.safety,
                            "generation": int(sr.get("generation") or 0),
                            "prompt": rendered_prompt,
                            "options": [o.to_dict() for o in sspec.options],
                            "artifact_path": sr["artifact_path"],
                        }
                    )
                elif sr["status"] == "pending" and sspec.type != "gate" and sid not in deferred_blocked_steps:
                    dep_statuses = [step_by_id[d]["status"] for d in sspec.needs]
                    if all(st in ("completed", "skipped") for st in dep_statuses):
                        ready_steps.append(self._build_ready_step_item(ctx, sspec, sr))

        return {
            "run_id": run_row["run_id"],
            "workflow_id": spec.id,
            "workflow_name": spec.name,
            "status": run_row["status"],
            "execution_mode": self._resolve_run_execution_mode(run_row, spec),
            "topic": self._resolve_run_topic(run_row),
            "ready_steps": ready_steps,
            "waiting_gates": waiting_gates,
            "running_steps": running_steps,
        }

    # ------------------------------------------------------------------
    # Public workflow lifecycle operations
    # ------------------------------------------------------------------

    def start(
        self,
        wf_ref: str,
        raw_inputs: Optional[Mapping[str, Any]] = None,
        *,
        run_id: Optional[str] = None,
        metadata: Optional[Mapping[str, Any]] = None,
        topic: Optional[str] = None,
        execution_mode: Optional[str] = None,
        allow_file_path: bool = True,
        spec_override: Optional[WorkflowSpec] = None,
    ) -> Dict[str, Any]:
        ensure_runtime_dirs(self.paths)
        spec = (
            spec_override
            if spec_override is not None
            else find_workflow(
                self.config.workflows_dir,
                wf_ref,
                default_worker_kind=self.config.default_worker_kind,
                default_effort=self.config.default_effort,
                default_timeout_sec=self.config.default_timeout_sec,
                default_stall_timeout_sec=self.config.default_stall_timeout_sec,
                allow_file_path=allow_file_path,
            )
        )
        validated_inputs = validate_inputs(spec, raw_inputs or {})

        resolved_meta: Dict[str, Any] = dict(metadata or {})
        if topic is not None and str(topic).strip():
            resolved_meta["topic"] = str(topic).strip()
        if execution_mode is not None:
            norm_mode = str(execution_mode).strip().lower()
            if norm_mode not in VALID_EXECUTION_MODES:
                raise EngineError(
                    f"非法 execution_mode: {execution_mode!r}，可选: {', '.join(VALID_EXECUTION_MODES)}"
                )
            resolved_meta["execution_mode"] = norm_mode
        else:
            raw_meta_mode = resolved_meta.get("execution_mode")
            if raw_meta_mode is not None and str(raw_meta_mode).strip():
                norm_meta_mode = str(raw_meta_mode).strip().lower()
                if norm_meta_mode not in VALID_EXECUTION_MODES:
                    raise EngineError(
                        f"非法 execution_mode: {raw_meta_mode!r}，可选: {', '.join(VALID_EXECUTION_MODES)}"
                    )
                resolved_meta["execution_mode"] = norm_meta_mode
            else:
                resolved_meta["execution_mode"] = spec.execution_mode

        effective_mode = str(resolved_meta["execution_mode"])
        spec = with_effective_execution_mode(
            spec,
            effective_mode,
            default_timeout_sec=self.config.default_timeout_sec,
        )

        if run_id is not None:
            try:
                rid = validate_run_id(run_id)
            except ValueError as exc:
                raise EngineError(str(exc)) from exc
        else:
            rid = self._generate_run_id()
        run_dir = self._safe_run_dir(rid)

        step_records: List[Dict[str, Any]] = []
        art_dirs_to_create: List[Path] = []
        spec_map = spec.step_map()
        for sid in spec.topo_order:
            sspec = spec_map[sid]
            art_dir = self._safe_step_artifact_dir(str(run_dir), sspec.id, 0, 1)
            art_dirs_to_create.append(art_dir)
            step_records.append(
                {
                    "step_id": sspec.id,
                    "step_type": sspec.type,
                    "title": sspec.title,
                    "max_retries": sspec.max_retries,
                    "timeout_sec": sspec.timeout_sec,
                    "artifact_path": str(art_dir),
                }
            )

        now_dt = self._now_dt()
        now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%S.%fZ")
        self.store.init_db()

        with self.store.transaction(readonly=False) as conn:
            try:
                self.store.create_run_tx(
                    conn,
                    run_id=rid,
                    workflow_id=spec.id,
                    workflow_version=spec.version,
                    workflow_name=spec.name,
                    workflow_snapshot=spec.to_dict(),
                    inputs=validated_inputs,
                    run_dir=str(run_dir),
                    steps=step_records,
                    now=now_iso,
                    metadata=resolved_meta,
                )
            except sqlite3.IntegrityError as exc:
                raise EngineConflictError(f"Run ID {rid!r} 已存在") from exc

            # Create per-attempt artifact directories only after unique run_id is claimed in DB
            run_dir.mkdir(parents=True, exist_ok=True)
            for art_dir in art_dirs_to_create:
                art_dir.mkdir(parents=True, exist_ok=True)

            run_row, run_spec, step_rows = self._advance_run_tx(
                conn, rid, now_dt=now_dt, now_iso=now_iso
            )
            nxt = self._build_next_payload(run_row, run_spec, step_rows, now_dt=now_dt)

        self._log(
            f"run={rid} workflow={spec.id} started inputs={json.dumps(validated_inputs, ensure_ascii=False)}"
        )
        return {
            "run_id": rid,
            "workflow_id": spec.id,
            "workflow_name": spec.name,
            "workflow_version": spec.version,
            "execution_mode": nxt["execution_mode"],
            "topic": nxt["topic"],
            "run_dir": str(run_dir),
            "inputs": validated_inputs,
            "status": nxt["status"],
            "ready_steps": nxt["ready_steps"],
            "waiting_gates": nxt["waiting_gates"],
        }

    def dry_run_start(
        self,
        wf_ref: str,
        raw_inputs: Optional[Mapping[str, Any]] = None,
        *,
        run_id: Optional[str] = None,
        allow_file_path: bool = True,
    ) -> Dict[str, Any]:
        """Validate inputs and simulate first-layer DAG dispatch without mutating DB or disk."""
        spec = find_workflow(
            self.config.workflows_dir,
            wf_ref,
            default_worker_kind=self.config.default_worker_kind,
            default_effort=self.config.default_effort,
            default_timeout_sec=self.config.default_timeout_sec,
            default_stall_timeout_sec=self.config.default_stall_timeout_sec,
            allow_file_path=allow_file_path,
        )
        validated_inputs = validate_inputs(spec, raw_inputs or {})
        if run_id is not None:
            try:
                preview_rid = validate_run_id(run_id)
            except ValueError as exc:
                raise EngineError(str(exc)) from exc
        else:
            preview_rid = "<dry-run>"

        now_dt = self._now_dt()
        now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%S.%fZ")
        run_dir = (self.paths.runs_dir.expanduser().resolve() / preview_rid)

        spec_map = spec.step_map()
        step_rows: List[Dict[str, Any]] = []
        for sid in spec.topo_order:
            sspec = spec_map[sid]
            art_dir = run_dir / sspec.id / "attempt-1"
            step_rows.append(
                {
                    "step_id": sspec.id,
                    "step_type": sspec.type,
                    "title": sspec.title,
                    "status": "pending",
                    "attempt": 0,
                    "max_retries": sspec.max_retries,
                    "timeout_sec": sspec.timeout_sec,
                    "worker_name": None,
                    "artifact_path": str(art_dir),
                    "summary": None,
                    "output_json": None,
                    "choice": None,
                    "decision_note": None,
                    "error": None,
                    "timed_out": 0,
                    "started_at": None,
                    "finished_at": None,
                    "claim_id": None,
                    "generation": 0,
                }
            )
        run_row: Dict[str, Any] = {
            "run_id": preview_rid,
            "workflow_id": spec.id,
            "workflow_name": spec.name,
            "workflow_version": spec.version,
            "inputs_json": json.dumps(validated_inputs, ensure_ascii=False, allow_nan=False),
            "status": "running",
            "run_dir": str(run_dir),
            "created_at": now_iso,
        }

        step_by_id = {sr["step_id"]: sr for sr in step_rows}
        skipped_steps: List[Dict[str, Any]] = []
        changed = True
        while changed:
            changed = False
            for sid in spec.topo_order:
                sr = step_by_id[sid]
                if sr["status"] != "pending":
                    continue
                sspec = spec_map[sid]
                dep_statuses = [step_by_id[d]["status"] for d in sspec.needs]
                if not all(st in ("completed", "skipped") for st in dep_statuses):
                    continue
                if sspec.when:
                    ctx = self._build_context(run_row, spec, step_rows)
                    if not eval_when(sspec.when, ctx):
                        reason = f"条件不满足，将跳过 ({sspec.when})"
                        sr["status"] = "skipped"
                        sr["summary"] = reason
                        skipped_steps.append({"step_id": sid, "title": sspec.title, "reason": reason})
                        changed = True
                        continue
                elif any(st == "skipped" for st in dep_statuses):
                    reason = "上游依赖已跳过，级联跳过"
                    sr["status"] = "skipped"
                    sr["summary"] = reason
                    skipped_steps.append({"step_id": sid, "title": sspec.title, "reason": reason})
                    changed = True
                    continue
                if sspec.type == "gate":
                    sr["status"] = "waiting_gate"
                    changed = True

        nxt = self._build_next_payload(run_row, spec, step_rows, now_dt=now_dt)
        return {
            "dry_run": True,
            "workflow_id": spec.id,
            "workflow_name": spec.name,
            "workflow_version": spec.version,
            "inputs": validated_inputs,
            "topo_order": list(spec.topo_order),
            "ready_steps": nxt["ready_steps"],
            "waiting_gates": nxt["waiting_gates"],
            "skipped_steps": skipped_steps,
        }

    def rerun(
        self,
        source_run_id: str,
        *,
        run_id: Optional[str] = None,
        dry_run: bool = False,
    ) -> Dict[str, Any]:
        """Re-launch a workflow using the same workflow_id and inputs as an existing Run."""
        if not self.store.db_path.exists():
            raise EngineError(f"未找到 Run: {source_run_id}")
        with self.store.transaction(readonly=True) as conn:
            run_row = self.store.get_run_tx(conn, source_run_id)
            if run_row is None:
                raise EngineError(f"未找到 Run: {source_run_id}")
            source_wf_id = str(run_row["workflow_id"])
            source_inputs = _parse_json_or_empty(run_row.get("inputs_json"))
            snapshot = _parse_json_or_empty(run_row.get("workflow_snapshot_json"))

        # Prefer workflow by ID in workflows_dir; fallback to original source_path if present
        wf_ref = source_wf_id
        try:
            find_workflow(
                self.config.workflows_dir,
                source_wf_id,
                default_worker_kind=self.config.default_worker_kind,
                default_effort=self.config.default_effort,
                default_timeout_sec=self.config.default_timeout_sec,
                default_stall_timeout_sec=self.config.default_stall_timeout_sec,
                allow_file_path=False,
            )
        except Exception:
            src_path = snapshot.get("source_path") if isinstance(snapshot, Mapping) else None
            if isinstance(src_path, str) and Path(src_path).is_file():
                wf_ref = src_path

        if dry_run:
            plan = self.dry_run_start(wf_ref, source_inputs, run_id=run_id)
            plan["rerun_of"] = source_run_id
            return plan

        started = self.start(
            wf_ref,
            source_inputs,
            run_id=run_id,
            metadata={"rerun_of": source_run_id},
        )
        started["rerun_of"] = source_run_id
        return started

    def list_artifacts(self, run_id: str, step_id: Optional[str] = None) -> Dict[str, Any]:
        """List non-symlink artifact files and full paths for a Run (or single step)."""
        status_data = self.get_status(run_id, include_events=False, _skip_advance=True, readonly=True)
        steps = status_data["steps"]
        if step_id is not None:
            steps = [s for s in steps if s["step_id"] == step_id]
            if not steps:
                raise EngineError(f"步骤 {step_id!r} 不存在于 Run {run_id}")

        out_steps: List[Dict[str, Any]] = []
        for s in steps:
            sid = s["step_id"]
            art_path = s.get("artifact_path") or ""
            files: List[Dict[str, Any]] = []
            if art_path:
                try:
                    dfd, art_dir = self._open_verified_step_artifact_dir(
                        run_id, sid, art_path, create=False
                    )
                except EngineError:
                    dfd, art_dir = -1, Path(art_path)
                if dfd >= 0:
                    try:
                        for name in sorted(os.listdir(dfd)):
                            if name.startswith(".") or not _ARTIFACT_NAME_RE.fullmatch(name) or ".." in name:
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
                                    "path": str(art_dir / name),
                                    "size": st.st_size,
                                    "mtime": int(st.st_mtime),
                                }
                            )
                    except OSError:
                        pass
                    finally:
                        os.close(dfd)
            out_steps.append(
                {
                    "step_id": sid,
                    "title": s["title"],
                    "status": s["status"],
                    "artifact_path": art_path,
                    "files": files,
                }
            )
        return {
            "run_id": run_id,
            "run_dir": status_data["run_dir"],
            "steps": out_steps,
        }

    def sweep_timeouts(self) -> List[Dict[str, Any]]:
        """Scan active running runs and enforce timeouts on overdue running steps."""
        if not self.store.db_path.exists():
            return []
        now_dt = self._now_dt()
        now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%S.%fZ")

        overdue_run_ids: List[str] = []
        with self.store.transaction(readonly=True) as conn:
            rows = conn.execute(
                """
                SELECT sr.run_id, sr.step_id, sr.claim_id, sr.started_at, sr.timeout_sec, r.metadata_json
                FROM step_runs sr
                JOIN runs r ON r.run_id = sr.run_id
                WHERE r.status = 'running'
                  AND sr.status = 'running'
                  AND sr.timeout_sec IS NOT NULL
                  AND sr.timeout_sec > 0
                  AND sr.started_at IS NOT NULL
                """
            ).fetchall()
            seen_runs: Set[str] = set()
            for row in rows:
                rd = dict(row)
                if self._get_reaping_claim_entry(rd, str(rd["step_id"]), rd.get("claim_id")) is not None:
                    continue
                started = _parse_iso(rd["started_at"])
                if started is None:
                    continue
                if (now_dt - started).total_seconds() > float(rd["timeout_sec"]):
                    rid = str(rd["run_id"])
                    if rid not in seen_runs:
                        seen_runs.add(rid)
                        overdue_run_ids.append(rid)

        if not overdue_run_ids:
            return []

        enforced: List[Dict[str, Any]] = []
        for rid in overdue_run_ids:
            with self.store.transaction(readonly=False) as conn:
                run_row, _, before_steps = self._load_run_bundle_tx(conn, rid)
                if run_row["status"] != "running":
                    continue
                before_running = {
                    sr["step_id"]: (sr["attempt"], sr.get("worker_name"), sr.get("step_type"))
                    for sr in before_steps
                    if sr["status"] == "running"
                }
                run_row, _, after_steps = self._advance_run_tx(
                    conn, rid, now_dt=now_dt, now_iso=now_iso
                )
                for sr in after_steps:
                    sid = sr["step_id"]
                    if sid in before_running and sr["status"] != "running" and sr.get("timed_out"):
                        _, prev_worker, prev_type = before_running[sid]
                        enforced.append(
                            {
                                "run_id": rid,
                                "step_id": sid,
                                "step_type": prev_type,
                                "worker_name": prev_worker,
                                "step_status": sr["status"],
                                "run_status": run_row["status"],
                                "error": sr.get("error"),
                            }
                        )
        for item in enforced:
            self._log(
                f"run={item['run_id']} step={item['step_id']} timeout_enforced "
                f"step_status={item['step_status']} run_status={item['run_status']}"
            )
        return enforced

    def next(self, run_id: str) -> Dict[str, Any]:
        if not self.store.db_path.exists():
            raise EngineError(f"未找到 Run: {run_id}")
        now_dt = self._now_dt()
        now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%S.%fZ")
        with self.store.transaction(readonly=False) as conn:
            run_row, spec, step_rows = self._advance_run_tx(
                conn, run_id, now_dt=now_dt, now_iso=now_iso
            )
            return self._build_next_payload(run_row, spec, step_rows, now_dt=now_dt)

    def step_start(
        self,
        run_id: str,
        step_id: str,
        *,
        worker: Optional[str] = None,
        track_spawn: bool = False,
        track_local_exec: bool = False,
        expected_generation: Optional[int] = None,
        expected_attempt: Optional[int] = None,
        include_execution_payload: bool = False,
    ) -> Dict[str, Any]:
        if not self.store.db_path.exists():
            raise EngineError(f"未找到 Run: {run_id}")
        if expected_generation is not None and (
            isinstance(expected_generation, bool)
            or not isinstance(expected_generation, int)
            or expected_generation < 0
        ):
            raise EngineError("expected_generation 必须为非负整数")
        if expected_attempt is not None and (
            isinstance(expected_attempt, bool)
            or not isinstance(expected_attempt, int)
            or expected_attempt < 0
        ):
            raise EngineError("expected_attempt 必须为非负整数")
        now_dt = self._now_dt()
        now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%S.%fZ")

        exec_payload: Optional[Dict[str, Any]] = None
        run_topic: Optional[str] = None
        with self.store.transaction(readonly=False) as conn:
            run_row, spec, step_rows = self._advance_run_tx(
                conn, run_id, now_dt=now_dt, now_iso=now_iso
            )
            if run_row["status"] in ("paused", "cancelled", "completed", "failed"):
                raise EngineError(f"Run {run_id} 当前状态为 {run_row['status']}，不能启动步骤")

            spec_map = spec.step_map()
            if step_id not in spec_map:
                raise EngineError(f"步骤 {step_id!r} 不存在于工作流 {spec.id}")
            sspec = spec_map[step_id]
            if sspec.type == "gate":
                raise EngineError(f"步骤 {step_id!r} 是人工门禁（gate），请使用 gate-decide")

            if step_id in self._get_deferred_reopen_blocked_steps(run_row):
                raise EngineConflictError(
                    f"步骤 {step_id!r} 正等待并行旧 Worker 停止确认后触发级联重开，暂不可启动"
                )

            step_by_id = {sr["step_id"]: sr for sr in step_rows}
            sr = step_by_id[step_id]
            if sr["status"] != "pending":
                raise EngineConflictError(
                    f"步骤 {step_id!r} 当前状态为 {sr['status']}（已由 {sr.get('worker_name') or '其他执行器'} 认领或已结束），仅 pending 状态可启动"
                )

            cur_gen = int(sr.get("generation") or 0)
            cur_attempt = int(sr["attempt"])
            if expected_generation is not None and cur_gen != expected_generation:
                raise EngineConflictError(
                    f"步骤 {step_id!r} 代际已变更（期望 gen={expected_generation}，当前 gen={cur_gen}），拒绝使用过期载荷认领"
                )
            if expected_attempt is not None and cur_attempt != expected_attempt:
                raise EngineConflictError(
                    f"步骤 {step_id!r} 尝试次数已变更（期望 attempt={expected_attempt}，当前 attempt={cur_attempt}），拒绝使用过期载荷认领"
                )

            unmet = [d for d in sspec.needs if step_by_id[d]["status"] not in ("completed", "skipped")]
            if unmet:
                raise EngineError(f"步骤 {step_id!r} 尚有未完成的前置依赖: {', '.join(unmet)}")

            # Runtime hard safety gate enforcement: prod_write / external_send require explicit
            # gate + choice authorization verified inside the claim transaction.
            if sspec.safety in HIGH_RISK_SAFETY_LEVELS and not sspec.allow_auto_write:
                self._verify_high_risk_gate_approval(spec, spec_map, step_by_id, sspec)

            new_attempt = cur_attempt + 1
            claim_id = secrets.token_hex(12)
            art_path = sr["artifact_path"]
            dfd, _ = self._open_verified_step_artifact_dir(run_id, step_id, art_path, create=True)
            os.close(dfd)

            if include_execution_payload:
                ctx = self._build_context(run_row, spec, step_rows)
                exec_payload = self._build_ready_step_item(ctx, sspec, sr)
            run_topic = self._resolve_run_topic(run_row)

            updated = self.store.update_step_tx(
                conn,
                run_id,
                step_id,
                {
                    "status": "running",
                    "attempt": new_attempt,
                    "worker_name": worker,
                    "claim_id": claim_id,
                    "started_at": now_iso,
                    "finished_at": None,
                    "error": None,
                    "timed_out": 0,
                },
                expected_status="pending",
                expected_attempt=cur_attempt,
                now=now_iso,
            )
            if updated != 1:
                raise EngineConflictError(f"步骤 {step_id!r} 认领发生并发冲突，请刷新状态后重试")

            if track_spawn and worker and worker not in _INTERNAL_EXECUTOR_NAMES:
                self._set_spawn_claim_tx(
                    conn,
                    run_row,
                    step_id=step_id,
                    claim_id=claim_id,
                    worker_name=worker,
                    state="pending",
                    now_iso=now_iso,
                )
            elif track_local_exec and sspec.type in ("shell", "http"):
                self._set_local_exec_claim_tx(
                    conn,
                    run_row,
                    step_id=step_id,
                    claim_id=claim_id,
                    step_type=sspec.type,
                    worker_name=worker or f"{sspec.type}-executor",
                    state="pending",
                    now_iso=now_iso,
                )

            self.store.append_event_tx(
                conn,
                run_id,
                "step_started",
                step_id=step_id,
                payload={"attempt": new_attempt, "worker": worker, "claim_id": claim_id},
                now=now_iso,
            )

        self._log(
            f"run={run_id} step={step_id} started attempt={new_attempt} worker={worker or '-'} claim={claim_id}"
        )
        out: Dict[str, Any] = {
            "run_id": run_id,
            "step_id": step_id,
            "status": "running",
            "attempt": new_attempt,
            "generation": cur_gen,
            "claim_id": claim_id,
            "worker_name": worker,
            "artifact_path": art_path,
            "started_at": now_iso,
            "topic": run_topic,
        }
        if include_execution_payload and exec_payload is not None:
            out["execution_payload"] = exec_payload
        return out

    def step_done(
        self,
        run_id: str,
        step_id: str,
        *,
        summary: Optional[str] = None,
        output_data: Optional[Any] = None,
        claim_id: Optional[str] = None,
        force: bool = False,
        validate_output: bool = True,
    ) -> Dict[str, Any]:
        if not self.store.db_path.exists():
            raise EngineError(f"未找到 Run: {run_id}")
        now_dt = self._now_dt()
        now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%S.%fZ")
        clean_claim = (claim_id or "").strip() or None

        # Pre-serialize and stage output.json outside the SQLite BEGIN IMMEDIATE lock
        out_json_compact: Optional[str] = None
        out_json_pretty: Optional[str] = None
        staged_tmp: Optional[Path] = None
        staged_dir: Optional[Path] = None

        if output_data is not None:
            try:
                out_json_compact = json.dumps(output_data, ensure_ascii=False, allow_nan=False)
                out_json_pretty = json.dumps(output_data, ensure_ascii=False, indent=2, allow_nan=False) + "\n"
            except (TypeError, ValueError) as exc:
                raise EngineError(f"步骤输出无法序列化为合法 JSON: {exc}") from exc
            if len(out_json_pretty.encode("utf-8")) > _MAX_OUTPUT_JSON_BYTES:
                raise EngineError(
                    f"步骤输出 JSON 体积超过上限（{_MAX_OUTPUT_JSON_BYTES // (1024 * 1024)} MiB）"
                )
            # Preliminary readonly lookup so unauthorized/stale callers never write temp files
            with self.store.transaction(readonly=True) as pre_conn:
                pre_run, pre_spec, pre_steps = self._load_run_bundle_tx(pre_conn, run_id)
                if pre_run["status"] in ("cancelled", "completed", "failed"):
                    raise EngineError(f"Run {run_id} 当前状态为 {pre_run['status']}，不能完成步骤")
                pre_map = pre_spec.step_map()
                if step_id not in pre_map:
                    raise EngineError(f"步骤 {step_id!r} 不存在于工作流 {pre_spec.id}")
                pre_sspec = pre_map[step_id]
                if pre_sspec.type == "gate":
                    raise EngineError(f"步骤 {step_id!r} 是人工门禁（gate），请使用 gate-decide")
                pre_sr = next(s for s in pre_steps if s["step_id"] == step_id)
                if pre_run["status"] == "paused" and pre_sr["status"] != "running":
                    raise EngineError(
                        f"Run {run_id} 当前状态为 paused，仅允许已在运行中的步骤完成排空"
                    )
                if not force:
                    if pre_sr["status"] == "pending":
                        raise EngineConflictError(
                            f"步骤 {step_id!r} 尚未通过 step-start 认领，不能绕过原子认领直接结算（人工强行结算请显式指定 --force）"
                        )
                    if pre_sr["status"] != "running":
                        raise EngineConflictError(f"步骤 {step_id!r} 当前状态为 {pre_sr['status']}，不能标记完成")
                    if not clean_claim:
                        raise EngineConflictError(
                            f"步骤 {step_id!r} 结算缺少必填参数 claim_id（请传递 step-start 返回的 claim_id；人工强行结算请显式指定 --force）"
                        )
                    if not pre_sr.get("claim_id") or pre_sr.get("claim_id") != clean_claim:
                        raise EngineConflictError(
                            f"步骤 {step_id!r} 的 claim_id 不匹配（可能已被重新认领或返工），拒绝过期回执"
                        )
                    if self._get_reaping_claim_entry(pre_run, step_id, clean_claim) is not None:
                        raise EngineConflictError(
                            f"步骤 {step_id!r} 的当前认领已进入回收停止状态，拒绝过期回执"
                        )
                if validate_output:
                    validate_output_against_schema(step_id, output_data, pre_sspec.output_schema)
                pre_dfd, pre_art_dir = self._open_verified_step_artifact_dir(
                    run_id, step_id, pre_sr["artifact_path"], create=True
                )
                os.close(pre_dfd)
            staged_tmp = _stage_json_temp(pre_art_dir, "output.json", out_json_pretty)
            staged_dir = pre_art_dir

        timed_out_rejection: Optional[str] = None
        nxt: Optional[Dict[str, Any]] = None
        reopen_triggered = False
        reopen_deferred = False
        reopen_target: Optional[str] = None
        reopen_blocking_steps: List[str] = []
        result_loop_count = 0
        try:
            with self.store.transaction(readonly=False) as conn:
                run_row, spec, step_rows = self._load_run_bundle_tx(conn, run_id)
                if run_row["status"] in ("cancelled", "completed", "failed"):
                    raise EngineError(f"Run {run_id} 当前状态为 {run_row['status']}，不能完成步骤")

                spec_map = spec.step_map()
                if step_id not in spec_map:
                    raise EngineError(f"步骤 {step_id!r} 不存在于工作流 {spec.id}")
                sspec = spec_map[step_id]
                if sspec.type == "gate":
                    raise EngineError(f"步骤 {step_id!r} 是人工门禁（gate），请使用 gate-decide")

                step_by_id = {sr["step_id"]: sr for sr in step_rows}
                sr = step_by_id[step_id]

                # Graceful pause draining: allow already-running steps to complete; reject non-running steps
                if run_row["status"] == "paused" and sr["status"] != "running":
                    raise EngineError(
                        f"Run {run_id} 当前状态为 paused，仅允许已在运行中的步骤完成排空"
                    )

                if not force:
                    if sr["status"] == "pending":
                        raise EngineConflictError(
                            f"步骤 {step_id!r} 尚未通过 step-start 认领，不能绕过原子认领直接结算（人工强行结算请显式指定 --force）"
                        )
                    if sr["status"] != "running":
                        raise EngineConflictError(f"步骤 {step_id!r} 当前状态为 {sr['status']}，不能标记完成")
                    if not clean_claim:
                        raise EngineConflictError(
                            f"步骤 {step_id!r} 结算缺少必填参数 claim_id（请传递 step-start 返回的 claim_id；人工强行结算请显式指定 --force）"
                        )
                    if not sr.get("claim_id") or sr.get("claim_id") != clean_claim:
                        raise EngineConflictError(
                            f"步骤 {step_id!r} 的 claim_id 不匹配（可能已被重新认领或返工），拒绝过期回执"
                        )
                    if self._get_reaping_claim_entry(run_row, step_id, clean_claim) is not None:
                        raise EngineConflictError(
                            f"步骤 {step_id!r} 的当前认领已进入回收停止状态，拒绝过期回执"
                        )

                    # Block late/stale completion after step timeout and persist timeout transition
                    if sr.get("timeout_sec") and sr.get("started_at"):
                        started_dt = _parse_iso(sr.get("started_at"))
                        if started_dt is not None:
                            elapsed = (now_dt - started_dt).total_seconds()
                            if elapsed > float(sr["timeout_sec"]) or bool(sr.get("timed_out")):
                                eff_elapsed = max(elapsed, float(sr["timeout_sec"]))
                                if self._requires_fenced_timeout_reap(run_row, sr):
                                    reason = f"执行超时 ({round(eff_elapsed, 1)}s > {int(sr['timeout_sec'])}s)"
                                    self._fence_step_reap_tx(
                                        conn,
                                        run_row,
                                        sr,
                                        reason=reason,
                                        kind="timeout",
                                        now_iso=now_iso,
                                        initial_attempts=0,
                                    )
                                    self._advance_run_tx(conn, run_id, now_dt=now_dt, now_iso=now_iso)
                                    timed_out_rejection = (
                                        f"步骤 {step_id!r} 已超时（{round(eff_elapsed, 2)}s > {int(sr['timeout_sec'])}s），"
                                        f"已登记待停止回收（等待确认原 Worker 退出后结算），拒绝过期完成回执（人工强行结算请显式指定 --force）"
                                    )
                                else:
                                    info = self._enforce_step_timeout_tx(
                                        conn, run_row, sr, elapsed=eff_elapsed, cur_iso=now_iso
                                    )
                                    self._advance_run_tx(conn, run_id, now_dt=now_dt, now_iso=now_iso)
                                    timed_out_rejection = (
                                        f"步骤 {step_id!r} 已超时（{info['elapsed_sec']}s > {info['timeout_sec']}s），"
                                        f"已转为 {info['step_status']}，拒绝过期完成回执（人工强行结算请显式指定 --force）"
                                    )
                else:
                    if sr["status"] not in ("running", "pending"):
                        raise EngineConflictError(f"步骤 {step_id!r} 当前状态为 {sr['status']}，不能标记完成")
                    if sr["status"] == "pending":
                        unmet = [d for d in sspec.needs if step_by_id[d]["status"] not in ("completed", "skipped")]
                        if unmet:
                            raise EngineError(f"步骤 {step_id!r} 尚有未完成的前置依赖: {', '.join(unmet)}")

                if timed_out_rejection is None:
                    dfd, art_dir = self._open_verified_step_artifact_dir(
                        run_id, step_id, sr["artifact_path"], create=True
                    )
                    effective_output: Any = output_data
                    try:
                        if output_data is None:
                            found, loaded = _read_regular_json_fd(dfd, "output.json")
                            effective_output = loaded if found else None
                            out_json_str = (
                                json.dumps(loaded, ensure_ascii=False, allow_nan=False)
                                if found
                                else None
                            )
                        else:
                            try:
                                st = os.lstat("output.json", dir_fd=dfd)
                                if stat.S_ISLNK(st.st_mode):
                                    raise EngineError("拒绝写入符号链接产物文件: output.json")
                            except FileNotFoundError:
                                pass
                            out_json_str = out_json_compact
                    finally:
                        os.close(dfd)

                    if validate_output:
                        validate_output_against_schema(step_id, effective_output, sspec.output_schema)

                    cur_attempt = int(sr["attempt"])
                    attempt = cur_attempt if cur_attempt > 0 else 1
                    updated = self.store.update_step_tx(
                        conn,
                        run_id,
                        step_id,
                        {
                            "status": "completed",
                            "attempt": attempt,
                            "summary": (summary or "").strip() or "已完成",
                            "output_json": out_json_str,
                            "error": None,
                            "started_at": sr.get("started_at") or now_iso,
                            "finished_at": now_iso,
                        },
                        expected_status=sr["status"],
                        expected_attempt=cur_attempt,
                        now=now_iso,
                    )
                    if updated != 1:
                        raise EngineConflictError(f"步骤 {step_id!r} 完成更新发生并发冲突")
                    self._clear_reaping_claims_tx(conn, run_row, {step_id}, now_iso)
                    if sr.get("claim_id"):
                        self._remove_local_exec_claim_tx(conn, run_row, step_id, str(sr["claim_id"]), now_iso)

                    ev_payload: Dict[str, Any] = {
                        "attempt": attempt,
                        "claim_id": sr.get("claim_id"),
                        "summary": (summary or "").strip(),
                    }
                    if force:
                        ev_payload["forced"] = True
                        if clean_claim:
                            ev_payload["provided_claim_id"] = clean_claim
                    if not validate_output and sspec.output_schema:
                        ev_payload["output_validation_skipped"] = True
                    if run_row["status"] == "paused":
                        ev_payload["drained_while_paused"] = True
                    self.store.append_event_tx(
                        conn,
                        run_id,
                        "step_completed",
                        step_id=step_id,
                        payload=ev_payload,
                        now=now_iso,
                    )

                    # Reflect completion in-memory before evaluating `reopen_on`
                    sr["status"] = "completed"
                    sr["attempt"] = attempt
                    sr["summary"] = (summary or "").strip() or "已完成"
                    sr["output_json"] = out_json_str
                    sr["error"] = None
                    sr["finished_at"] = now_iso

                    # Bounded self-healing loop: evaluate `reopen_on` BEFORE publishing output.json so
                    # any DB conflict/rollback can never leave output.json out of sync with SQLite.
                    # Also evaluate during `paused` draining so a pending reopen is persisted and
                    # applied upon `resume()` BEFORE downstream steps/gates can open.
                    result_loop_count = (
                        self._get_reopen_edge_count(run_row, step_id, sspec.reopen_on.target, sr)
                        if sspec.reopen_on is not None
                        else int(sr.get("loop_count") or 0)
                    )
                    if sspec.reopen_on is not None:
                        eval_ctx = self._build_context(run_row, spec, step_rows)
                        eval_ctx["output"] = effective_output if effective_output is not None else {}
                        if eval_when(sspec.reopen_on.when, eval_ctx, allow_output=True):
                            if result_loop_count < sspec.reopen_on.max_loops:
                                reopen_target = sspec.reopen_on.target
                                reopen_outcome = self._cascade_reopen_on_tx(
                                    conn,
                                    run_row=run_row,
                                    spec=spec,
                                    step_by_id=step_by_id,
                                    target_step_id=reopen_target,
                                    trigger_step_id=step_id,
                                    new_loop_count=result_loop_count + 1,
                                    max_loops=sspec.reopen_on.max_loops,
                                    when_expr=sspec.reopen_on.when,
                                    now_dt=now_dt,
                                    now_iso=now_iso,
                                    defer_due_to_pause=(run_row["status"] == "paused"),
                                )
                                reopen_triggered = bool(reopen_outcome.get("applied"))
                                reopen_deferred = bool(reopen_outcome.get("deferred"))
                                reopen_blocking_steps = list(reopen_outcome.get("blocking_steps") or [])
                                if reopen_triggered:
                                    result_loop_count += 1
                            else:
                                self.store.append_event_tx(
                                    conn,
                                    run_id,
                                    "step_reopen_limit_reached",
                                    step_id=step_id,
                                    payload={
                                        "target": sspec.reopen_on.target,
                                        "loop_count": result_loop_count,
                                        "max_loops": sspec.reopen_on.max_loops,
                                        "when": sspec.reopen_on.when,
                                    },
                                    now=now_iso,
                                )

                    # Publish current generation's output.json only after all DB checks & transitions pass
                    if output_data is not None and out_json_pretty is not None:
                        if staged_tmp is None or staged_dir != art_dir:
                            if staged_tmp is not None:
                                staged_tmp.unlink(missing_ok=True)
                            staged_tmp = _stage_json_temp(art_dir, "output.json", out_json_pretty)
                            staged_dir = art_dir
                        try:
                            os.replace(staged_tmp, art_dir / "output.json")
                            staged_tmp = None
                        except OSError as exc:
                            raise EngineError(f"写入步骤产物 output.json 失败: {exc}") from exc

                    run_row, spec, step_rows = self._advance_run_tx(
                        conn, run_id, now_dt=now_dt, now_iso=now_iso
                    )
                    nxt = self._build_next_payload(run_row, spec, step_rows, now_dt=now_dt)
        finally:
            if staged_tmp is not None:
                try:
                    staged_tmp.unlink(missing_ok=True)
                except OSError:
                    pass

        if timed_out_rejection is not None:
            self._log(f"run={run_id} step={step_id} rejected_late_done_after_timeout")
            raise EngineConflictError(timed_out_rejection)

        assert nxt is not None
        self._log(
            f"run={run_id} step={step_id} completed"
            + (" forced=true" if force else "")
            + (f" reopen_on={reopen_target} loop={result_loop_count}" if reopen_triggered else "")
            + (f" reopen_deferred={reopen_target} blockers={reopen_blocking_steps}" if reopen_deferred else "")
        )
        res_out: Dict[str, Any] = {
            "run_id": run_id,
            "step_id": step_id,
            "step_status": "pending" if reopen_triggered else "completed",
            "run_status": nxt["status"],
            "ready_steps": [s["step_id"] for s in nxt["ready_steps"]],
            "waiting_gates": [g["step_id"] for g in nxt["waiting_gates"]],
            "reopen_triggered": reopen_triggered,
            "reopen_deferred": reopen_deferred,
            "loop_count": result_loop_count,
        }
        if (reopen_triggered or reopen_deferred) and reopen_target:
            res_out["reopen_target"] = reopen_target
        if reopen_deferred and reopen_blocking_steps:
            res_out["reopen_blocking_steps"] = reopen_blocking_steps
        return res_out

    def _set_reopen_edge_count_tx(
        self,
        conn: sqlite3.Connection,
        run_row: Dict[str, Any],
        trigger_step_id: str,
        target_step_id: str,
        count: int,
        now_iso: str,
    ) -> None:
        meta = _parse_json_or_empty(run_row.get("metadata_json"))
        if not isinstance(meta, dict):
            meta = {}
        counts = meta.get("reopen_loop_counts")
        if not isinstance(counts, dict):
            counts = {}
            meta["reopen_loop_counts"] = counts
        counts[self._reopen_edge_key(trigger_step_id, target_step_id)] = max(0, int(count))
        new_meta_json = json.dumps(meta, ensure_ascii=False, allow_nan=False)
        self.store.update_run_tx(conn, str(run_row["run_id"]), {"metadata_json": new_meta_json}, now=now_iso)
        run_row["metadata_json"] = new_meta_json

    def _clear_reopen_edge_counts_tx(
        self,
        conn: sqlite3.Connection,
        run_row: Dict[str, Any],
        trigger_step_ids: Optional[Set[str]],
        now_iso: str,
    ) -> None:
        meta = _parse_json_or_empty(run_row.get("metadata_json"))
        if not isinstance(meta, dict):
            return
        counts = meta.get("reopen_loop_counts")
        if not isinstance(counts, dict) or not counts:
            return
        changed = False
        if trigger_step_ids is None:
            meta.pop("reopen_loop_counts", None)
            changed = True
        else:
            for k in list(counts.keys()):
                trig = str(k).split("->", 1)[0]
                if trig in trigger_step_ids:
                    counts.pop(k, None)
                    changed = True
            if not counts:
                meta.pop("reopen_loop_counts", None)
        if changed:
            new_meta_json = json.dumps(meta, ensure_ascii=False, allow_nan=False)
            self.store.update_run_tx(conn, str(run_row["run_id"]), {"metadata_json": new_meta_json}, now=now_iso)
            run_row["metadata_json"] = new_meta_json

    def _apply_cascade_reopen_tx(
        self,
        conn: sqlite3.Connection,
        *,
        run_row: Dict[str, Any],
        spec: WorkflowSpec,
        step_by_id: Mapping[str, Dict[str, Any]],
        target_step_id: str,
        trigger_step_id: str,
        new_loop_count: int,
        max_loops: int,
        when_expr: str,
        now_dt: datetime,
        now_iso: str,
        from_deferred: bool = False,
    ) -> List[str]:
        """Reset `target_step_id` and all downstream steps to `pending` (generation + 1)."""
        run_id = str(run_row["run_id"])
        stamp = now_dt.strftime("%Y%m%d-%H%M%S") + "-" + secrets.token_hex(2)
        to_reset = spec.downstream_closure(target_step_id)
        spec_map = spec.step_map()

        # Persist consumed budget independently per trigger->target edge so another
        # step sharing the same upstream target can never clear this edge's count.
        self._set_reopen_edge_count_tx(
            conn, run_row, trigger_step_id, target_step_id, new_loop_count, now_iso
        )

        for sid in to_reset:
            sr = step_by_id[sid]
            sspec = spec_map[sid]
            new_gen = int(sr.get("generation") or 0) + 1
            self._archive_legacy_step_files(run_row["run_dir"], sid, stamp)
            new_art_dir = self._safe_step_artifact_dir(run_row["run_dir"], sid, new_gen, 1)
            new_art_dir.mkdir(parents=True, exist_ok=True)
            if sid == trigger_step_id:
                next_loop_val = new_loop_count
            elif sspec.reopen_on is not None:
                next_loop_val = self._get_reopen_edge_count(run_row, sid, sspec.reopen_on.target, sr)
            else:
                next_loop_val = int(sr.get("loop_count") or 0)
            reset_fields = {
                "status": "pending",
                "title": sspec.title,
                "step_type": sspec.type,
                "max_retries": sspec.max_retries,
                "timeout_sec": sspec.timeout_sec,
                "attempt": 0,
                "worker_name": None,
                "claim_id": None,
                "request_id": None,
                "generation": new_gen,
                "loop_count": next_loop_val,
                "artifact_path": str(new_art_dir),
                "summary": None,
                "output_json": None,
                "choice": None,
                "decision_note": None,
                "error": None,
                "timed_out": 0,
                "started_at": None,
                "finished_at": None,
            }
            self.store.update_step_tx(conn, run_id, sid, reset_fields, now=now_iso)
            sr.update(reset_fields)

        # Drop any superseded pending reopens whose trigger step was just reset by this cascade.
        self._clear_pending_reopens_tx(conn, run_row, set(to_reset), now_iso)

        self.store.update_run_tx(
            conn,
            run_id,
            {"status": "running", "finished_at": None, "error": None},
            now=now_iso,
        )
        run_row["status"] = "running"
        run_row["finished_at"] = None
        run_row["error"] = None
        ev_payload: Dict[str, Any] = {
            "target": target_step_id,
            "reset_steps": to_reset,
            "loop_count": new_loop_count,
            "max_loops": max_loops,
            "when": when_expr,
        }
        if from_deferred:
            ev_payload["from_deferred"] = True
        self.store.append_event_tx(
            conn,
            run_id,
            "step_reopen_triggered",
            step_id=trigger_step_id,
            payload=ev_payload,
            now=now_iso,
        )
        return to_reset

    def _cascade_reopen_on_tx(
        self,
        conn: sqlite3.Connection,
        *,
        run_row: Dict[str, Any],
        spec: WorkflowSpec,
        step_by_id: Mapping[str, Dict[str, Any]],
        target_step_id: str,
        trigger_step_id: str,
        new_loop_count: int,
        max_loops: int,
        when_expr: str,
        now_dt: datetime,
        now_iso: str,
        defer_due_to_pause: bool = False,
    ) -> Dict[str, Any]:
        """Atomically cascade-reopen `target_step_id` and downstream, or defer while paused or while parallel steps are in-flight."""
        run_id = str(run_row["run_id"])
        to_reset = spec.downstream_closure(target_step_id)
        inflight_blockers = self._find_inflight_blockers_for_steps(
            run_row, step_by_id, set(to_reset), now_dt=now_dt
        )
        if defer_due_to_pause or inflight_blockers:
            blocking_steps = sorted(
                {str(b.get("step_id") or "") for b in inflight_blockers if b.get("step_id")}
            )
            blocking_workers = [
                str(b.get("worker_name") or "") for b in inflight_blockers if b.get("worker_name")
            ]
            meta = _parse_json_or_empty(run_row.get("metadata_json"))
            if not isinstance(meta, dict):
                meta = {}
            pending_list = meta.get("pending_reopens")
            if not isinstance(pending_list, list):
                pending_list = []
            # Replace any existing pending reopen for the same target/trigger pair
            pending_list = [
                p
                for p in pending_list
                if not (
                    isinstance(p, Mapping)
                    and p.get("target_step_id") == target_step_id
                    and p.get("trigger_step_id") == trigger_step_id
                )
            ]
            pending_entry: Dict[str, Any] = {
                "target_step_id": target_step_id,
                "trigger_step_id": trigger_step_id,
                "new_loop_count": int(new_loop_count),
                "max_loops": int(max_loops),
                "when_expr": when_expr,
                "reset_steps": list(to_reset),
                "blocking_steps": blocking_steps,
                "created_at": now_iso,
            }
            if defer_due_to_pause:
                pending_entry["deferred_reason"] = "paused"
            pending_list.append(pending_entry)
            meta["pending_reopens"] = pending_list
            new_meta_json = json.dumps(meta, ensure_ascii=False, allow_nan=False)
            self.store.update_run_tx(conn, run_id, {"metadata_json": new_meta_json}, now=now_iso)
            run_row["metadata_json"] = new_meta_json
            ev_payload: Dict[str, Any] = {
                "target": target_step_id,
                "reset_steps": list(to_reset),
                "blocking_steps": blocking_steps,
                "blocking_workers": blocking_workers,
                "loop_count": new_loop_count,
                "max_loops": max_loops,
                "when": when_expr,
            }
            if defer_due_to_pause:
                ev_payload["reason"] = "paused"
            self.store.append_event_tx(
                conn,
                run_id,
                "step_reopen_deferred",
                step_id=trigger_step_id,
                payload=ev_payload,
                now=now_iso,
            )
            return {
                "applied": False,
                "deferred": True,
                "reset_steps": list(to_reset),
                "blocking_steps": blocking_steps,
            }

        reset_steps = self._apply_cascade_reopen_tx(
            conn,
            run_row=run_row,
            spec=spec,
            step_by_id=step_by_id,
            target_step_id=target_step_id,
            trigger_step_id=trigger_step_id,
            new_loop_count=new_loop_count,
            max_loops=max_loops,
            when_expr=when_expr,
            now_dt=now_dt,
            now_iso=now_iso,
        )
        return {"applied": True, "deferred": False, "reset_steps": reset_steps, "blocking_steps": []}

    @classmethod
    def _get_deferred_reopen_blocked_steps(cls, run_row: Mapping[str, Any]) -> Set[str]:
        meta = _parse_json_or_empty(run_row.get("metadata_json"))
        if not isinstance(meta, Mapping):
            return set()
        pending = meta.get("pending_reopens")
        if not isinstance(pending, list) or not pending:
            return set()
        blocked: Set[str] = set()
        for entry in pending:
            if not isinstance(entry, Mapping):
                continue
            for sid in entry.get("reset_steps") or ():
                if isinstance(sid, str) and sid.strip():
                    blocked.add(sid.strip())
        return blocked

    def _clear_pending_reopens_tx(
        self,
        conn: sqlite3.Connection,
        run_row: Dict[str, Any],
        step_ids: Optional[Set[str]],
        now_iso: str,
    ) -> None:
        meta = _parse_json_or_empty(run_row.get("metadata_json"))
        if not isinstance(meta, dict):
            return
        pending = meta.get("pending_reopens")
        if not isinstance(pending, list) or not pending:
            return
        if step_ids is None:
            meta.pop("pending_reopens", None)
            changed = True
        else:
            kept = [
                p
                for p in pending
                if isinstance(p, Mapping)
                and str(p.get("trigger_step_id") or "").strip() not in step_ids
            ]
            changed = len(kept) != len(pending)
            if kept:
                meta["pending_reopens"] = kept
            else:
                meta.pop("pending_reopens", None)
        if changed:
            new_meta_json = json.dumps(meta, ensure_ascii=False, allow_nan=False)
            self.store.update_run_tx(conn, str(run_row["run_id"]), {"metadata_json": new_meta_json}, now=now_iso)
            run_row["metadata_json"] = new_meta_json

    def _flush_pending_reopens_tx(
        self,
        conn: sqlite3.Connection,
        *,
        run_row: Dict[str, Any],
        spec: WorkflowSpec,
        step_by_id: Mapping[str, Dict[str, Any]],
        now_dt: datetime,
        now_iso: str,
    ) -> Set[str]:
        """Apply any deferred `reopen_on` whose in-flight blockers have cleared; return still-blocked step IDs."""
        meta = _parse_json_or_empty(run_row.get("metadata_json"))
        if not isinstance(meta, dict):
            return set()
        pending = meta.get("pending_reopens")
        if not isinstance(pending, list) or not pending:
            return set()

        spec_map = spec.step_map()
        remaining: List[Dict[str, Any]] = []
        to_apply: List[Dict[str, Any]] = []
        for entry in pending:
            if not isinstance(entry, Mapping):
                continue
            target_sid = str(entry.get("target_step_id") or "").strip()
            trigger_sid = str(entry.get("trigger_step_id") or "").strip()
            if not target_sid or target_sid not in spec_map or trigger_sid not in spec_map:
                continue
            reset_steps = spec.downstream_closure(target_sid)
            blockers = self._find_inflight_blockers_for_steps(
                run_row, step_by_id, set(reset_steps), now_dt=now_dt
            )
            if blockers:
                updated_entry = dict(entry)
                updated_entry["reset_steps"] = list(reset_steps)
                updated_entry["blocking_steps"] = sorted(
                    {str(b.get("step_id") or "") for b in blockers if b.get("step_id")}
                )
                remaining.append(updated_entry)
            else:
                to_apply.append(dict(entry))

        if to_apply or len(remaining) != len(pending):
            if remaining:
                meta["pending_reopens"] = remaining
            else:
                meta.pop("pending_reopens", None)
            new_meta_json = json.dumps(meta, ensure_ascii=False, allow_nan=False)
            self.store.update_run_tx(conn, str(run_row["run_id"]), {"metadata_json": new_meta_json}, now=now_iso)
            run_row["metadata_json"] = new_meta_json

        already_reset: Set[str] = set()
        for entry in to_apply:
            target_sid = str(entry["target_step_id"])
            trigger_sid = str(entry["trigger_step_id"])
            if trigger_sid in already_reset:
                continue
            trig_spec = spec_map.get(trigger_sid)
            eff_max_loops = (
                int(trig_spec.reopen_on.max_loops)
                if trig_spec is not None and trig_spec.reopen_on is not None
                else int(entry.get("max_loops") or 1)
            )
            cur_count = self._get_reopen_edge_count(
                run_row, trigger_sid, target_sid, step_by_id.get(trigger_sid)
            )
            if cur_count >= eff_max_loops:
                self.store.append_event_tx(
                    conn,
                    str(run_row["run_id"]),
                    "step_reopen_limit_reached",
                    step_id=trigger_sid,
                    payload={
                        "target": target_sid,
                        "loop_count": cur_count,
                        "max_loops": eff_max_loops,
                        "when": str(entry.get("when_expr") or ""),
                        "from_deferred": True,
                    },
                    now=now_iso,
                )
                continue
            reset_done = self._apply_cascade_reopen_tx(
                conn,
                run_row=run_row,
                spec=spec,
                step_by_id=step_by_id,
                target_step_id=target_sid,
                trigger_step_id=trigger_sid,
                new_loop_count=cur_count + 1,
                max_loops=eff_max_loops,
                when_expr=str(entry.get("when_expr") or ""),
                now_dt=now_dt,
                now_iso=now_iso,
                from_deferred=True,
            )
            already_reset.update(reset_done)

        still_blocked: Set[str] = set()
        for entry in remaining:
            for sid in entry.get("reset_steps") or ():
                if isinstance(sid, str) and sid:
                    still_blocked.add(sid)
        return still_blocked

    def step_fail(
        self,
        run_id: str,
        step_id: str,
        *,
        error: str,
        no_retry: bool = False,
        claim_id: Optional[str] = None,
        force: bool = False,
        _from_reaper: bool = False,
    ) -> Dict[str, Any]:
        if not self.store.db_path.exists():
            raise EngineError(f"未找到 Run: {run_id}")
        now_dt = self._now_dt()
        now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%S.%fZ")
        clean_claim = (claim_id or "").strip() or None

        with self.store.transaction(readonly=False) as conn:
            run_row, spec, step_rows = self._load_run_bundle_tx(conn, run_id)
            if run_row["status"] in ("cancelled", "completed", "failed"):
                raise EngineError(f"Run {run_id} 当前状态为 {run_row['status']}，不能标记步骤失败")

            spec_map = spec.step_map()
            if step_id not in spec_map:
                raise EngineError(f"步骤 {step_id!r} 不存在于工作流 {spec.id}")
            sspec = spec_map[step_id]
            if sspec.type == "gate":
                raise EngineError(f"步骤 {step_id!r} 是人工门禁（gate），不能执行 step-fail")

            step_by_id = {sr["step_id"]: sr for sr in step_rows}
            sr = step_by_id[step_id]

            # Graceful pause draining: allow already-running steps to report failure; reject non-running
            if run_row["status"] == "paused" and sr["status"] != "running":
                raise EngineError(
                    f"Run {run_id} 当前状态为 paused，仅允许已在运行中的步骤提交结果"
                )
            if not force:
                if sr["status"] == "pending":
                    raise EngineConflictError(
                        f"步骤 {step_id!r} 尚未通过 step-start 认领，不能绕过原子认领直接标记失败（人工强行标记请显式指定 --force）"
                    )
                if sr["status"] != "running":
                    raise EngineConflictError(f"步骤 {step_id!r} 当前状态为 {sr['status']}，不能标记失败")
                if not clean_claim:
                    raise EngineConflictError(
                        f"步骤 {step_id!r} 上报失败缺少必填参数 claim_id（请传递 step-start 返回的 claim_id；人工强行标记请显式指定 --force）"
                    )
                if not sr.get("claim_id") or sr.get("claim_id") != clean_claim:
                    raise EngineConflictError(
                        f"步骤 {step_id!r} 的 claim_id 不匹配（可能已被重新认领或返工），拒绝过期失败回执"
                    )
                if not _from_reaper and self._get_reaping_claim_entry(run_row, step_id, clean_claim) is not None:
                    raise EngineConflictError(
                        f"步骤 {step_id!r} 的当前认领正在回收停止中，等待确认停止后结算"
                    )
            else:
                if sr["status"] not in ("running", "pending"):
                    raise EngineConflictError(f"步骤 {step_id!r} 当前状态为 {sr['status']}，不能标记失败")
                if sr["status"] == "pending":
                    unmet = [d for d in sspec.needs if step_by_id[d]["status"] not in ("completed", "skipped")]
                    if unmet:
                        raise EngineError(f"步骤 {step_id!r} 尚有未完成的前置依赖: {', '.join(unmet)}")

            cur_attempt = int(sr["attempt"])
            attempt = cur_attempt if cur_attempt > 0 else 1
            max_retries = int(sr["max_retries"])
            err_msg = error.strip() or "unknown error"
            gen = int(sr.get("generation") or 0)

            ev_payload: Dict[str, Any] = {
                "attempt": attempt,
                "max_retries": max_retries,
                "claim_id": sr.get("claim_id"),
                "error": err_msg,
            }
            if force:
                ev_payload["forced"] = True
                if clean_claim:
                    ev_payload["provided_claim_id"] = clean_claim
            self.store.append_event_tx(
                conn,
                run_id,
                "step_failed",
                step_id=step_id,
                payload=ev_payload,
                now=now_iso,
            )

            if (not no_retry) and attempt <= max_retries:
                next_art_dir = self._safe_step_artifact_dir(
                    run_row["run_dir"], step_id, gen, attempt + 1
                )
                next_art_dir.mkdir(parents=True, exist_ok=True)
                updated = self.store.update_step_tx(
                    conn,
                    run_id,
                    step_id,
                    {
                        "status": "pending",
                        "attempt": attempt,
                        "worker_name": None,
                        "claim_id": None,
                        "artifact_path": str(next_art_dir),
                        "error": err_msg,
                        "timed_out": 0,
                        "finished_at": now_iso,
                    },
                    expected_status=sr["status"],
                    expected_attempt=cur_attempt,
                    now=now_iso,
                )
                if updated != 1:
                    raise EngineConflictError(f"步骤 {step_id!r} 重试更新发生并发冲突")
                self._clear_reaping_claims_tx(conn, run_row, {step_id}, now_iso)
                if sr.get("claim_id"):
                    self._remove_local_exec_claim_tx(conn, run_row, step_id, str(sr["claim_id"]), now_iso)

                self.store.append_event_tx(
                    conn,
                    run_id,
                    "step_retry_scheduled",
                    step_id=step_id,
                    payload={"completed_attempts": attempt, "max_retries": max_retries},
                    now=now_iso,
                )
                run_row, _, _ = self._advance_run_tx(conn, run_id, now_dt=now_dt, now_iso=now_iso)
                retry_scheduled = True
                step_status = "pending"
                remaining = max_retries - attempt + 1
                final_run_status = run_row["status"]
            else:
                updated = self.store.update_step_tx(
                    conn,
                    run_id,
                    step_id,
                    {
                        "status": "failed",
                        "attempt": attempt,
                        "error": err_msg,
                        "finished_at": now_iso,
                    },
                    expected_status=sr["status"],
                    expected_attempt=cur_attempt,
                    now=now_iso,
                )
                if updated != 1:
                    raise EngineConflictError(f"步骤 {step_id!r} 失败更新发生并发冲突")
                self._clear_reaping_claims_tx(conn, run_row, {step_id}, now_iso)
                if sr.get("claim_id"):
                    self._remove_local_exec_claim_tx(conn, run_row, step_id, str(sr["claim_id"]), now_iso)

                self.store.append_event_tx(
                    conn,
                    run_id,
                    "step_failed_terminal",
                    step_id=step_id,
                    payload={
                        "attempt": attempt,
                        "max_retries": max_retries,
                        "timed_out": False,
                        "error": err_msg,
                    },
                    now=now_iso,
                )

                run_row, _, _ = self._advance_run_tx(conn, run_id, now_dt=now_dt, now_iso=now_iso)
                retry_scheduled = False
                step_status = "failed"
                remaining = 0
                final_run_status = run_row["status"]

        if retry_scheduled:
            self._log(
                f"run={run_id} step={step_id} failed attempt={attempt}/{max_retries + 1}, requeued for retry"
            )
        else:
            self._log(f"run={run_id} step={step_id} permanently failed: {err_msg}")

        return {
            "run_id": run_id,
            "step_id": step_id,
            "step_status": step_status,
            "retry_scheduled": retry_scheduled,
            "attempt": attempt,
            "max_retries": max_retries,
            "remaining_retries": remaining,
            "error": err_msg,
            "run_status": final_run_status,
        }

    def gate_decide(
        self,
        run_id: str,
        step_id: str,
        *,
        choice: str,
        note: Optional[str] = None,
        request_id: Optional[str] = None,
        expected_generation: Optional[int] = None,
    ) -> Dict[str, Any]:
        if not self.store.db_path.exists():
            raise EngineError(f"未找到 Run: {run_id}")
        if expected_generation is not None and (
            isinstance(expected_generation, bool)
            or not isinstance(expected_generation, int)
            or expected_generation < 0
        ):
            raise EngineError("expected_generation 必须为非负整数")
        now_dt = self._now_dt()
        now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%S.%fZ")
        resolved_choice = choice.strip()
        clean_note = (note or "").strip()
        clean_req_id = (request_id or "").strip() or None

        with self.store.transaction(readonly=False) as conn:
            run_row, spec, step_rows = self._advance_run_tx(
                conn, run_id, now_dt=now_dt, now_iso=now_iso
            )
            spec_map = spec.step_map()
            if step_id not in spec_map:
                raise EngineError(f"步骤 {step_id!r} 不存在于工作流 {spec.id}")
            sspec = spec_map[step_id]
            if sspec.type != "gate":
                raise EngineError(f"步骤 {step_id!r} 不是人工门禁（gate）")

            chosen_opt = self._resolve_gate_option(sspec, resolved_choice)
            canonical_choice = chosen_opt.label
            choice_value = chosen_opt.value

            sr = next(s for s in step_rows if s["step_id"] == step_id)
            cur_gen = int(sr.get("generation") or 0)

            if expected_generation is None and cur_gen > 0:
                raise EngineConflictError(
                    f"门禁步骤 {step_id!r} 已发生返工（当前 gen={cur_gen}），必须显式携带 expected_generation 核对代际后再拍板"
                )
            if expected_generation is not None and cur_gen != expected_generation:
                raise EngineConflictError(
                    f"门禁步骤 {step_id!r} 代际已变更（期望 gen={expected_generation}，当前 gen={cur_gen}），请刷新查看最新证据后再拍板"
                )

            # Idempotent replay or conflict on already-decided gate
            if sr["status"] == "completed":
                existing_raw = str(sr.get("choice") or "")
                same_choice = existing_raw == canonical_choice or (
                    choice_value is not None and existing_raw == choice_value
                )
                if clean_req_id is not None and sr.get("request_id") == clean_req_id and same_choice:
                    nxt = self._build_next_payload(run_row, spec, step_rows, now_dt=now_dt)
                    replay_out: Dict[str, Any] = {
                        "run_id": run_id,
                        "step_id": step_id,
                        "choice": sr["choice"],
                        "note": sr.get("decision_note") or "",
                        "generation": cur_gen,
                        "idempotent_replay": True,
                        "run_status": nxt["status"],
                        "ready_steps": [s["step_id"] for s in nxt["ready_steps"]],
                        "waiting_gates": [g["step_id"] for g in nxt["waiting_gates"]],
                    }
                    if choice_value is not None:
                        replay_out["choice_value"] = choice_value
                    return replay_out
                raise EngineConflictError(
                    f"门禁步骤 {step_id!r} 已拍板（{sr.get('choice') or '-'}），不能重复提交"
                )

            if run_row["status"] in ("paused", "cancelled", "completed", "failed"):
                raise EngineError(f"Run {run_id} 当前状态为 {run_row['status']}，不能进行门禁拍板")

            if sr["status"] != "waiting_gate":
                raise EngineError(f"门禁步骤 {step_id!r} 当前状态为 {sr['status']}，尚未进入 waiting_gate")

            canonical_choice, clean_note, choice_value, gate_output = (
                self._build_gate_decision_artifacts(
                    spec, sspec, chosen_opt, clean_note, include_approval_digests=True
                )
            )
            summary = f"已拍板：{canonical_choice}" + (f"（{clean_note}）" if clean_note else "")

            updated = self.store.update_step_tx(
                conn,
                run_id,
                step_id,
                {
                    "status": "completed",
                    "choice": canonical_choice,
                    "decision_note": clean_note,
                    "summary": summary,
                    "output_json": json.dumps(gate_output, ensure_ascii=False),
                    "request_id": clean_req_id,
                    "finished_at": now_iso,
                },
                expected_status="waiting_gate",
                now=now_iso,
            )
            if updated != 1:
                raise EngineConflictError(f"门禁步骤 {step_id!r} 拍板发生并发冲突，请刷新状态")

            self.store.append_event_tx(
                conn,
                run_id,
                "gate_decided",
                step_id=step_id,
                payload={
                    **gate_output,
                    "generation": cur_gen,
                    **({"request_id": clean_req_id} if clean_req_id else {}),
                },
                now=now_iso,
            )

            run_row, spec, step_rows = self._advance_run_tx(
                conn, run_id, now_dt=now_dt, now_iso=now_iso
            )
            nxt = self._build_next_payload(run_row, spec, step_rows, now_dt=now_dt)

        self._log(f"run={run_id} gate={step_id} decided choice={canonical_choice!r} gen={cur_gen}")
        res_out: Dict[str, Any] = {
            "run_id": run_id,
            "step_id": step_id,
            "choice": canonical_choice,
            "note": clean_note,
            "generation": cur_gen,
            "idempotent_replay": False,
            "run_status": nxt["status"],
            "ready_steps": [s["step_id"] for s in nxt["ready_steps"]],
            "waiting_gates": [g["step_id"] for g in nxt["waiting_gates"]],
        }
        if choice_value is not None:
            res_out["choice_value"] = choice_value
        return res_out

    def preview_gate_decision(
        self,
        run_id: str,
        step_id: str,
        *,
        choice: str,
        note: Optional[str] = None,
        expected_generation: Optional[int] = None,
    ) -> Dict[str, Any]:
        """Read-only server-side DSL preview of downstream impact for a candidate gate choice + note."""
        if not self.store.db_path.exists():
            raise EngineError(f"未找到 Run: {run_id}")
        if not isinstance(choice, str) or not choice.strip():
            raise EngineError("预览门禁影响必须提供非空 choice")
        if note is not None and not isinstance(note, str):
            raise EngineError("note 必须为字符串")
        if expected_generation is not None and (
            isinstance(expected_generation, bool)
            or not isinstance(expected_generation, int)
            or expected_generation < 0
        ):
            raise EngineError("expected_generation 必须为非负整数")

        from .expressions import extract_when_refs

        with self.store.transaction(readonly=True) as conn:
            run_row, spec, step_rows = self._load_run_bundle_tx(conn, run_id)

        spec_map = spec.step_map()
        if step_id not in spec_map:
            raise EngineError(f"步骤 {step_id!r} 不存在于工作流 {spec.id}")
        sspec = spec_map[step_id]
        if sspec.type != "gate":
            raise EngineError(f"步骤 {step_id!r} 不是人工门禁（gate）")

        chosen_opt = self._resolve_gate_option(sspec, choice.strip())
        sr = next(s for s in step_rows if s["step_id"] == step_id)
        cur_gen = int(sr.get("generation") or 0)
        if expected_generation is not None and cur_gen != expected_generation:
            raise EngineConflictError(
                f"门禁步骤 {step_id!r} 代际已变更（期望 gen={expected_generation}，当前 gen={cur_gen}），请刷新查看最新证据后再预览"
            )

        canonical_choice, clean_note, choice_value, gate_output = (
            self._build_gate_decision_artifacts(
                spec, sspec, chosen_opt, note, include_approval_digests=False
            )
        )

        sim_rows = [dict(r) for r in step_rows]
        sim_by_id = {r["step_id"]: r for r in sim_rows}
        sim_by_id[step_id]["status"] = "completed"
        sim_by_id[step_id]["choice"] = canonical_choice
        sim_by_id[step_id]["decision_note"] = clean_note
        sim_by_id[step_id]["output_json"] = json.dumps(gate_output, ensure_ascii=False)

        downstream_ids = [sid for sid in spec.downstream_closure(step_id) if sid != step_id]
        outcomes: Dict[str, str] = {}
        will_run: List[Dict[str, Any]] = []
        will_skip: List[Dict[str, Any]] = []
        uncertain: List[Dict[str, Any]] = []

        for sid in downstream_ids:
            dspec = spec_map[sid]
            dsr = sim_by_id[sid]
            dep_states: List[str] = []
            for dep in dspec.needs:
                if dep in outcomes:
                    dep_states.append(outcomes[dep])
                else:
                    dep_states.append(str(sim_by_id[dep]["status"]))

            if any(st in ("failed", "cancelled") for st in dep_states):
                outcome = "will_skip"
                dsr["status"] = "skipped"
            else:
                if dspec.when:
                    try:
                        refs = extract_when_refs(dspec.when)
                    except ExpressionError:
                        refs = []
                    unknown_ref = False
                    for ref in refs:
                        if len(ref) >= 2 and ref[0] == "steps" and isinstance(ref[1], str):
                            ref_sid = ref[1]
                            if ref_sid == step_id:
                                continue
                            if ref_sid in outcomes:
                                if outcomes[ref_sid] != "will_skip":
                                    unknown_ref = True
                                    break
                            else:
                                ref_st = str(sim_by_id.get(ref_sid, {}).get("status") or "")
                                if ref_st not in ("completed", "skipped"):
                                    unknown_ref = True
                                    break
                    if unknown_ref:
                        outcome = "uncertain"
                    else:
                        sim_ctx = self._build_context(run_row, spec, sim_rows)
                        try:
                            cond_ok = eval_when(dspec.when, sim_ctx)
                        except ExpressionError:
                            outcome = "uncertain"
                        else:
                            if not cond_ok:
                                outcome = "will_skip"
                                dsr["status"] = "skipped"
                            elif any(st in ("pending", "running", "waiting_gate", "uncertain") for st in dep_states):
                                outcome = "uncertain"
                            else:
                                outcome = "will_run"
                else:
                    if any(st in ("skipped", "will_skip") for st in dep_states):
                        outcome = "will_skip"
                        dsr["status"] = "skipped"
                    elif any(st in ("pending", "running", "waiting_gate", "uncertain") for st in dep_states):
                        outcome = "uncertain"
                    else:
                        outcome = "will_run"

                if outcome != "will_skip" and dspec.required_gate is not None:
                    rg_gate_id = dspec.required_gate.gate
                    rg_sr = sim_by_id.get(rg_gate_id)
                    if rg_sr is not None and rg_sr.get("status") in ("completed", "skipped"):
                        rg_ok, _, _ = self._check_required_gate_satisfied(spec_map, sim_by_id, dspec)
                        if not rg_ok:
                            outcome = "will_skip"
                            dsr["status"] = "skipped"
                    elif rg_gate_id in outcomes and outcomes[rg_gate_id] != "will_skip":
                        outcome = "uncertain"

            outcomes[sid] = outcome
            entry = {
                "id": dspec.id,
                "title": dspec.title,
                "type": dspec.type,
                "safety": dspec.safety,
                "allow_auto_write": dspec.allow_auto_write,
            }
            if outcome == "will_run":
                will_run.append(entry)
            elif outcome == "will_skip":
                will_skip.append(entry)
            else:
                uncertain.append(entry)

        has_write = any(
            (s.get("safety") or "read_only") != "read_only" for s in (will_run + uncertain)
        )
        res_out: Dict[str, Any] = {
            "run_id": run_id,
            "step_id": step_id,
            "generation": cur_gen,
            "choice": canonical_choice,
            "will_run": will_run,
            "will_skip": will_skip,
            "uncertain": uncertain,
            "has_write": has_write,
            "has_uncertain": bool(uncertain),
        }
        if choice_value is not None:
            res_out["choice_value"] = choice_value
        return res_out

    @staticmethod
    def _compute_spec_drift(old_spec: WorkflowSpec, new_spec: WorkflowSpec) -> Dict[str, Any]:
        old_map = old_spec.step_map()
        new_map = new_spec.step_map()
        added = [sid for sid in new_spec.topo_order if sid not in old_map]
        removed = [sid for sid in old_spec.topo_order if sid not in new_map]
        compare_fields = (
            "title",
            "type",
            "needs",
            "when",
            "safety",
            "allow_auto_write",
            "required_gate",
            "worker_kind",
            "effort",
            "model",
            "cwd",
            "machine",
            "skills",
            "timeout_sec",
            "stall_timeout_sec",
            "max_retries",
            "prompt",
            "options",
            "output_schema",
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
        )
        modified: List[Dict[str, Any]] = []
        for sid in new_spec.topo_order:
            if sid not in old_map:
                continue
            o_s = old_map[sid]
            n_s = new_map[sid]
            changed = [f for f in compare_fields if getattr(o_s, f) != getattr(n_s, f)]
            if changed:
                modified.append({"step_id": sid, "changed_fields": changed})
        version_changed = old_spec.version != new_spec.version
        name_changed = old_spec.name != new_spec.name
        has_drift = bool(version_changed or name_changed or added or removed or modified)
        return {
            "has_drift": has_drift,
            "version": {"from": old_spec.version, "to": new_spec.version} if version_changed else None,
            "added_steps": added,
            "removed_steps": removed,
            "modified_steps": modified,
        }

    def reopen(
        self,
        run_id: str,
        step_id: str,
        *,
        reason: Optional[str] = None,
        refresh_spec: bool = False,
    ) -> Dict[str, Any]:
        if not self.store.db_path.exists():
            raise EngineError(f"未找到 Run: {run_id}")
        now_dt = self._now_dt()
        now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%S.%fZ")
        stamp = now_dt.strftime("%Y%m%d-%H%M%S") + "-" + secrets.token_hex(2)

        spec_drift: Optional[Dict[str, Any]] = None
        with self.store.transaction(readonly=False) as conn:
            run_row, spec, step_rows = self._load_run_bundle_tx(conn, run_id)
            old_spec = spec
            step_by_id = {sr["step_id"]: sr for sr in step_rows}

            if refresh_spec:
                try:
                    new_spec = find_workflow(
                        self.config.workflows_dir,
                        old_spec.id,
                        default_worker_kind=self.config.default_worker_kind,
                        default_effort=self.config.default_effort,
                        default_timeout_sec=self.config.default_timeout_sec,
                        default_stall_timeout_sec=self.config.default_stall_timeout_sec,
                        allow_file_path=False,
                    )
                except Exception:
                    if old_spec.source_path and Path(old_spec.source_path).is_file():
                        new_spec = load_workflow_file(
                            Path(old_spec.source_path),
                            default_worker_kind=self.config.default_worker_kind,
                            default_effort=self.config.default_effort,
                            default_timeout_sec=self.config.default_timeout_sec,
                            default_stall_timeout_sec=self.config.default_stall_timeout_sec,
                        )
                    else:
                        raise

                effective_mode = self._resolve_stored_execution_mode(run_row)
                new_spec = with_effective_execution_mode(
                    new_spec,
                    effective_mode,
                    default_timeout_sec=self.config.default_timeout_sec,
                )

                if step_id not in new_spec.step_map():
                    raise EngineError(f"刷新后的工作流 {new_spec.id} 中不存在步骤 {step_id!r}")

                spec_drift = self._compute_spec_drift(old_spec, new_spec)
                new_map = new_spec.step_map()
                old_downstream = set(old_spec.downstream_closure(step_id)) if step_id in old_spec.step_map() else set()
                new_downstream = set(new_spec.downstream_closure(step_id))

                for rem_sid in spec_drift["removed_steps"]:
                    rem_sr = step_by_id.get(rem_sid)
                    rem_blockers = self._find_inflight_blockers_for_steps(
                        run_row, step_by_id, {rem_sid}, now_dt=now_dt
                    )
                    if rem_blockers:
                        first_rb = rem_blockers[0]
                        raise EngineConflictError(
                            f"步骤 {rem_sid!r} 的旧执行认领 ({first_rb.get('worker_name') or first_rb.get('blocker_type') or 'unknown'}) "
                            "仍在运行或回收停止中（尚未确认停止），请等待停止确认后再刷新重开"
                        )
                    if rem_sr and rem_sid not in old_downstream and rem_sr["status"] in ("running", "completed", "waiting_gate"):
                        raise EngineError(
                            f"刷新后的工作流移除了已执行/运行中/待审批的上游或并行步骤 {rem_sid!r}，无法安全刷新快照"
                        )

                # Reject spec changes outside the reopen reset closure that would corrupt live
                # running workers, waiting gates (without generation bump), or already-settled step types.
                modified_outside: Dict[str, List[str]] = {}
                for mod in spec_drift["modified_steps"]:
                    mod_sid = str(mod["step_id"])
                    if mod_sid in new_downstream:
                        continue
                    changed_fields = list(mod.get("changed_fields") or [])
                    modified_outside[mod_sid] = changed_fields
                    mod_sr = step_by_id.get(mod_sid)
                    if not mod_sr:
                        continue
                    mod_blockers = self._find_inflight_blockers_for_steps(
                        run_row, step_by_id, {mod_sid}, now_dt=now_dt
                    )
                    if mod_blockers or mod_sr["status"] == "running":
                        raise EngineConflictError(
                            f"刷新后的工作流修改了重开范围之外仍在运行中的步骤 {mod_sid!r}"
                            f"（变更字段: {', '.join(changed_fields)}），请等待其结束或从共同上游重开"
                        )
                    if mod_sr["status"] == "waiting_gate":
                        raise EngineConflictError(
                            f"刷新后的工作流修改了重开范围之外待审批门禁 {mod_sid!r}"
                            f"（变更字段: {', '.join(changed_fields)}），请将其纳入重开范围以刷新代际后再审批"
                        )
                    if mod_sr["status"] in ("completed", "skipped") and "type" in changed_fields:
                        raise EngineConflictError(
                            f"刷新后的工作流变更了重开范围之外已结算步骤 {mod_sid!r} 的类型 (type)，请从该步骤或其上游重开"
                        )
                    old_mod_spec = old_spec.step_map().get(mod_sid)
                    new_mod_spec = new_map.get(mod_sid)
                    if (
                        mod_sr["status"] == "completed"
                        and old_mod_spec is not None
                        and new_mod_spec is not None
                        and old_mod_spec.type == "gate"
                        and self._gate_options_digest(old_mod_spec) != self._gate_options_digest(new_mod_spec)
                    ):
                        raise EngineConflictError(
                            f"刷新后的工作流修改了重开范围之外已结算门禁 {mod_sid!r} 的选项或审批说明，"
                            f"旧审批决定不能按新选项复用，请从门禁 {mod_sid!r} 重新审批"
                        )

                # Reject changes or additions to high-risk steps when their authorizing gate is
                # already completed OUTSIDE the reopen reset closure (prevents reusing an old approval
                # to run a mutated action B).
                old_map = old_spec.step_map()
                for hr_sid in new_spec.topo_order:
                    new_hr = new_map[hr_sid]
                    if new_hr.safety not in HIGH_RISK_SAFETY_LEVELS or new_hr.allow_auto_write:
                        continue
                    old_hr = old_map.get(hr_sid)
                    action_changed = (
                        old_hr is None
                        or old_hr.safety not in HIGH_RISK_SAFETY_LEVELS
                        or old_hr.allow_auto_write
                        or self._high_risk_step_action_digest(old_hr) != self._high_risk_step_action_digest(new_hr)
                    )
                    if not action_changed:
                        continue
                    req_checks = self._extract_high_risk_required_checks(new_spec, new_map, new_hr)
                    for gate_id, _ in req_checks:
                        if gate_id in new_downstream:
                            continue
                        gate_sr = step_by_id.get(gate_id)
                        if gate_sr is not None and gate_sr["status"] == "completed":
                            raise EngineConflictError(
                                f"刷新后的工作流变更或新增了高风险步骤 {hr_sid!r} (safety={new_hr.safety}) 的执行定义，"
                                f"但授权门禁 {gate_id!r} 已在重开范围之外完成审批；禁止复用旧批准，请从门禁 {gate_id!r} 重新审批"
                            )

                changed_or_added_outside: Set[str] = (
                    set(spec_drift["added_steps"])
                    | set(spec_drift["removed_steps"])
                    | set(modified_outside.keys())
                )
                if changed_or_added_outside:
                    for live_sid in new_spec.topo_order:
                        if live_sid in new_downstream:
                            continue
                        live_sr = step_by_id.get(live_sid)
                        if not live_sr or live_sr["status"] not in ("running", "waiting_gate"):
                            continue
                        live_anc = new_spec.ancestors_of(live_sid)
                        affected_anc = sorted(live_anc & changed_or_added_outside)
                        if affected_anc:
                            raise EngineConflictError(
                                f"刷新后的工作流变更了重开范围之外活跃步骤 {live_sid!r} (status={live_sr['status']}) "
                                f"的上游依赖/定义（{', '.join(affected_anc)}），请等待排空或将其纳入重开范围"
                            )

                # Pre-check all in-flight blockers across the entire reset closure BEFORE mutating/deleting any step rows
                pre_reset_set: Set[str] = set(new_downstream) | set(old_downstream) | set(spec_drift["removed_steps"])
                if run_row["status"] == "cancelled" or any(sr["status"] == "cancelled" for sr in step_rows):
                    for sr in step_rows:
                        if sr["status"] == "cancelled":
                            pre_reset_set.add(sr["step_id"])
                            if sr["step_id"] in new_map:
                                pre_reset_set.update(new_spec.downstream_closure(sr["step_id"]))
                pre_blockers = self._find_inflight_blockers_for_steps(
                    run_row,
                    step_by_id,
                    None if run_row["status"] == "cancelled" else pre_reset_set,
                    now_dt=now_dt,
                )
                if pre_blockers:
                    first_b = pre_blockers[0]
                    raise EngineConflictError(
                        f"步骤 {first_b.get('step_id')!r} 的执行认领 ({first_b.get('worker_name') or first_b.get('blocker_type') or 'unknown'}) "
                        "仍在运行或回收停止中（尚未确认停止），请等待排空或停止确认后再刷新重开"
                    )

                for rem_sid in spec_drift["removed_steps"]:
                    self.store.delete_step_run_tx(conn, run_id, rem_sid)
                    step_by_id.pop(rem_sid, None)

                for add_sid in spec_drift["added_steps"]:
                    add_sspec = new_map[add_sid]
                    add_art_dir = self._safe_step_artifact_dir(run_row["run_dir"], add_sid, 1, 1)
                    add_art_dir.mkdir(parents=True, exist_ok=True)
                    self.store.insert_step_run_tx(
                        conn,
                        run_id=run_id,
                        step_id=add_sid,
                        step_type=add_sspec.type,
                        title=add_sspec.title,
                        max_retries=add_sspec.max_retries,
                        timeout_sec=add_sspec.timeout_sec,
                        artifact_path=str(add_art_dir),
                        now=now_iso,
                        generation=1,
                    )

                self.store.update_run_tx(
                    conn,
                    run_id,
                    {
                        "workflow_snapshot_json": json.dumps(
                            new_spec.to_dict(), ensure_ascii=False, allow_nan=False
                        ),
                        "workflow_version": new_spec.version,
                        "workflow_name": new_spec.name,
                    },
                    now=now_iso,
                )
                spec = new_spec
                step_rows = self.store.get_step_runs_tx(conn, run_id)
                step_by_id = {sr["step_id"]: sr for sr in step_rows}

            if step_id not in spec.step_map():
                raise EngineError(f"步骤 {step_id!r} 不存在于工作流 {spec.id}")

            reset_set: Set[str] = set(spec.downstream_closure(step_id))
            unblocked_cancelled: List[str] = []

            # If the Run (or any steps) were cancelled, also reset cancelled steps & their downstream
            # so reopening a cancelled Run never leaves orphaned cancelled branches that deadlock fan-in.
            if run_row["status"] == "cancelled" or any(sr["status"] == "cancelled" for sr in step_rows):
                for sr in step_rows:
                    if sr["status"] == "cancelled" and sr["step_id"] not in reset_set:
                        unblocked_cancelled.append(sr["step_id"])
                        for dsid in spec.downstream_closure(sr["step_id"]):
                            reset_set.add(dsid)

            to_reset = [sid for sid in spec.topo_order if sid in reset_set]
            inflight_blockers = self._find_inflight_blockers_for_steps(
                run_row,
                step_by_id,
                None if run_row["status"] == "cancelled" else set(to_reset),
                now_dt=now_dt,
            )
            if inflight_blockers:
                first_b = inflight_blockers[0]
                raise EngineConflictError(
                    f"步骤 {first_b.get('step_id')!r} 的执行认领 ({first_b.get('worker_name') or first_b.get('blocker_type') or 'unknown'}) "
                    "仍在运行或回收停止中（尚未确认停止），请等待排空或停止确认后再重开"
                )
            spec_map = spec.step_map()

            for sid in to_reset:
                sr = step_by_id[sid]
                sspec = spec_map[sid]
                new_gen = int(sr.get("generation") or 0) + 1
                self._archive_legacy_step_files(run_row["run_dir"], sid, stamp)
                new_art_dir = self._safe_step_artifact_dir(run_row["run_dir"], sid, new_gen, 1)
                new_art_dir.mkdir(parents=True, exist_ok=True)
                self.store.update_step_tx(
                    conn,
                    run_id,
                    sid,
                    {
                        "status": "pending",
                        "title": sspec.title,
                        "step_type": sspec.type,
                        "max_retries": sspec.max_retries,
                        "timeout_sec": sspec.timeout_sec,
                        "attempt": 0,
                        "worker_name": None,
                        "claim_id": None,
                        "request_id": None,
                        "generation": new_gen,
                        "loop_count": 0,
                        "artifact_path": str(new_art_dir),
                        "summary": None,
                        "output_json": None,
                        "choice": None,
                        "decision_note": None,
                        "error": None,
                        "timed_out": 0,
                        "started_at": None,
                        "finished_at": None,
                    },
                    now=now_iso,
                )

            self._clear_reaping_claims_tx(conn, run_row, set(to_reset), now_iso)
            self._clear_pending_reopens_tx(conn, run_row, set(to_reset), now_iso)
            self._clear_reopen_edge_counts_tx(conn, run_row, set(to_reset), now_iso)
            prev_run_status = run_row["status"]
            self.store.update_run_tx(
                conn,
                run_id,
                {"status": "running", "finished_at": None, "error": None},
                now=now_iso,
            )
            if prev_run_status == "paused":
                self.store.append_event_tx(
                    conn,
                    run_id,
                    "run_resumed",
                    payload={"reason": f"reopen:{step_id}"},
                    now=now_iso,
                )
            ev_payload: Dict[str, Any] = {
                "reset_steps": to_reset,
                "reason": (reason or "").strip(),
            }
            if unblocked_cancelled:
                ev_payload["unblocked_cancelled_steps"] = unblocked_cancelled
            if refresh_spec:
                ev_payload["refreshed_spec"] = True
                ev_payload["spec_drift"] = spec_drift
            self.store.append_event_tx(
                conn,
                run_id,
                "step_reopened",
                step_id=step_id,
                payload=ev_payload,
                now=now_iso,
            )

            run_row, spec, step_rows = self._advance_run_tx(
                conn, run_id, now_dt=now_dt, now_iso=now_iso
            )
            nxt = self._build_next_payload(run_row, spec, step_rows, now_dt=now_dt)

        self._log(
            f"run={run_id} reopened step={step_id} reset={to_reset}"
            + (" refresh_spec=true" if refresh_spec else "")
        )
        out: Dict[str, Any] = {
            "run_id": run_id,
            "reopened_step": step_id,
            "reset_steps": to_reset,
            "unblocked_cancelled_steps": unblocked_cancelled,
            "run_status": nxt["status"],
            "ready_steps": [s["step_id"] for s in nxt["ready_steps"]],
            "waiting_gates": [g["step_id"] for g in nxt["waiting_gates"]],
        }
        if refresh_spec:
            out["spec_refreshed"] = True
            out["spec_drift"] = spec_drift
        return out

    def pause(self, run_id: str, *, reason: Optional[str] = None) -> Dict[str, Any]:
        if not self.store.db_path.exists():
            raise EngineError(f"未找到 Run: {run_id}")
        now_iso = self._now_iso()
        with self.store.transaction(readonly=False) as conn:
            run_row, _, step_rows = self._load_run_bundle_tx(conn, run_id)
            if run_row["status"] not in ("running", "waiting_gate"):
                raise EngineError(
                    f"Run {run_id} 当前状态为 {run_row['status']}，仅 running/waiting_gate 可暂停"
                )
            prev_status = run_row["status"]
            draining_steps = [sr["step_id"] for sr in step_rows if sr["status"] == "running"]
            updated = self.store.update_run_tx(
                conn, run_id, {"status": "paused"}, expected_status=prev_status, now=now_iso
            )
            if updated != 1:
                raise EngineConflictError(f"Run {run_id} 暂停发生并发冲突")
            self.store.append_event_tx(
                conn,
                run_id,
                "run_paused",
                payload={
                    "previous_status": prev_status,
                    "reason": (reason or "").strip(),
                    "draining_steps": draining_steps,
                },
                now=now_iso,
            )
        self._log(f"run={run_id} paused draining={draining_steps}")
        return {
            "run_id": run_id,
            "status": "paused",
            "previous_status": prev_status,
            "draining_steps": draining_steps,
        }

    def resume(self, run_id: str) -> Dict[str, Any]:
        if not self.store.db_path.exists():
            raise EngineError(f"未找到 Run: {run_id}")
        now_dt = self._now_dt()
        now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%S.%fZ")
        with self.store.transaction(readonly=False) as conn:
            run_row, _, _ = self._load_run_bundle_tx(conn, run_id)
            if run_row["status"] != "paused":
                raise EngineError(f"Run {run_id} 当前状态为 {run_row['status']}，仅 paused 状态可恢复")
            updated = self.store.update_run_tx(
                conn, run_id, {"status": "running"}, expected_status="paused", now=now_iso
            )
            if updated != 1:
                raise EngineConflictError(f"Run {run_id} 恢复发生并发冲突")
            self.store.append_event_tx(conn, run_id, "run_resumed", now=now_iso)
            run_row, spec, step_rows = self._advance_run_tx(
                conn, run_id, now_dt=now_dt, now_iso=now_iso
            )
            nxt = self._build_next_payload(run_row, spec, step_rows, now_dt=now_dt)
        self._log(f"run={run_id} resumed")
        return {
            "run_id": run_id,
            "status": nxt["status"],
            "ready_steps": [s["step_id"] for s in nxt["ready_steps"]],
            "waiting_gates": [g["step_id"] for g in nxt["waiting_gates"]],
        }

    def cancel(self, run_id: str, *, reason: Optional[str] = None) -> Dict[str, Any]:
        if not self.store.db_path.exists():
            raise EngineError(f"未找到 Run: {run_id}")
        now_iso = self._now_iso()
        with self.store.transaction(readonly=False) as conn:
            run_row, _, step_rows = self._load_run_bundle_tx(conn, run_id)
            if run_row["status"] in ("completed", "failed", "cancelled"):
                raise EngineError(f"Run {run_id} 已处于终态 {run_row['status']}，无需取消")
            cancelled_steps: List[str] = []
            stopped_workers: List[str] = []
            seen_workers: Set[str] = set()
            cancelled_running_steps: List[Dict[str, Any]] = []
            clean_reason = (reason or "").strip()
            for sr in step_rows:
                if sr["status"] in ("pending", "running", "waiting_gate"):
                    if sr["status"] == "running":
                        sid = str(sr["step_id"])
                        cid = str(sr.get("claim_id") or "").strip() or None
                        wname = sr.get("worker_name")
                        clean_wname = wname.strip() if isinstance(wname, str) and wname.strip() else None
                        spawn_entry = self._get_spawn_claim_entry(run_row, sid, cid)
                        spawn_state = str(spawn_entry.get("state") or "") if spawn_entry else ""
                        local_entry = self._get_local_exec_claim_entry(run_row, sid, cid)
                        local_state = str(local_entry.get("state") or "") if local_entry else ""
                        aborted_before_spawn = False
                        aborted_before_local_exec = False
                        fenced = False
                        if self._requires_fenced_timeout_reap(run_row, sr):
                            if spawn_state == "pending":
                                # `collie spawn` has NOT been issued yet; remove the pending spawn claim
                                # atomically so `begin_agent_spawn` is guaranteed to abort without spawning.
                                self._remove_spawn_claim_tx(conn, run_row, sid, cid or "", now_iso)
                                aborted_before_spawn = True
                            else:
                                spawn_inflight = spawn_state == "spawning"
                                if clean_wname and clean_wname not in seen_workers:
                                    stopped_workers.append(clean_wname)
                                    seen_workers.add(clean_wname)
                                existing_reap = self._get_reaping_claim_entry(run_row, sid, cid)
                                if existing_reap is None or (spawn_inflight and not existing_reap.get("spawn_inflight")):
                                    self._fence_step_reap_tx(
                                        conn,
                                        run_row,
                                        sr,
                                        reason=f"Run 已取消: {clean_reason or 'cancelled'}",
                                        kind="cancel",
                                        now_iso=now_iso,
                                        initial_attempts=0,
                                        spawn_inflight=spawn_inflight,
                                    )
                                fenced = True
                        else:
                            if local_state == "pending" and cid:
                                # Queued shell/HTTP step has NOT started yet; remove its pending claim
                                # atomically so `begin_local_execution` is guaranteed to abort on dequeue.
                                self._remove_local_exec_claim_tx(conn, run_row, sid, cid, now_iso)
                                aborted_before_local_exec = True
                            if clean_wname and clean_wname not in seen_workers:
                                stopped_workers.append(clean_wname)
                                seen_workers.add(clean_wname)
                        cancelled_running_steps.append(
                            {
                                "step_id": sr["step_id"],
                                "step_type": sr.get("step_type"),
                                "worker_name": wname,
                                "claim_id": sr.get("claim_id"),
                                "reaping_fenced": fenced,
                                "aborted_before_spawn": aborted_before_spawn,
                                "aborted_before_local_exec": aborted_before_local_exec,
                                "spawn_inflight": bool(spawn_state == "spawning"),
                            }
                        )
                    self.store.update_step_tx(
                        conn,
                        run_id,
                        sr["step_id"],
                        {"status": "cancelled", "claim_id": None, "finished_at": now_iso},
                        now=now_iso,
                    )
                    cancelled_steps.append(sr["step_id"])
            # Clear any deferred reopens since the Run is now cancelled.
            self._clear_pending_reopens_tx(conn, run_row, None, now_iso)
            # Preserve all unconfirmed reaping_claims across cancel so reopen stays blocked until
            # stop is confirmed (either by the caller's immediate stop or Dispatcher's reaper).
            pending_reap_workers = self._get_reaping_entries_for_steps(run_row, None)
            for rentry in pending_reap_workers:
                rw = str(rentry.get("worker_name") or "").strip()
                if rw and rw not in seen_workers:
                    stopped_workers.append(rw)
                    seen_workers.add(rw)
            self.store.update_run_tx(
                conn,
                run_id,
                {"status": "cancelled", "finished_at": now_iso, "error": clean_reason or None},
                now=now_iso,
            )
            self.store.append_event_tx(
                conn,
                run_id,
                "run_cancelled",
                payload={
                    "reason": clean_reason,
                    "cancelled_steps": cancelled_steps,
                    "stopped_workers": stopped_workers,
                    "pending_reap_count": len(pending_reap_workers),
                },
                now=now_iso,
            )
        self._log(f"run={run_id} cancelled stopped_workers={stopped_workers}")
        return {
            "run_id": run_id,
            "status": "cancelled",
            "cancelled_steps": cancelled_steps,
            "stopped_workers": stopped_workers,
            "cancelled_running_steps": cancelled_running_steps,
            "pending_reap_workers": pending_reap_workers,
        }

    def delete_run(self, run_id: str, *, force: bool = False) -> Dict[str, Any]:
        if not self.store.db_path.exists():
            raise EngineError(f"未找到 Run: {run_id}")
        with self.store.transaction(readonly=False) as conn:
            run_row = self.store.get_run_tx(conn, run_id)
            if run_row is None:
                raise EngineError(f"未找到 Run: {run_id}")
            if not force:
                if run_row["status"] in ("running", "waiting_gate", "paused"):
                    raise EngineError(
                        f"Run {run_id} 仍处于活跃状态 ({run_row['status']})，请先 cancel 或追加 --force"
                    )
                reaping_blockers = self._get_reaping_entries_for_steps(run_row, None)
                if reaping_blockers:
                    names = [
                        str(b.get("worker_name") or b.get("step_id") or "unknown")
                        for b in reaping_blockers
                    ]
                    raise EngineConflictError(
                        f"Run {run_id} 仍有待确认停止回收的旧 Worker ({', '.join(names)})，"
                        "请等待回收停止确认后再删除，或追加 --force 强制删除"
                    )
                active_spawns = self._get_active_spawn_entries(run_row)
                if active_spawns:
                    names = [
                        str(s.get("worker_name") or s.get("step_id") or "unknown")
                        for s in active_spawns
                    ]
                    raise EngineConflictError(
                        f"Run {run_id} 仍有在途启动中的 Worker ({', '.join(names)})，"
                        "请等待停止确认后再删除，或追加 --force 强制删除"
                    )
            run_dir = Path(run_row["run_dir"])
            cur = conn.execute("DELETE FROM runs WHERE run_id = ?", (run_id,))
            deleted = cur.rowcount > 0
        # Safely remove artifacts dir only if it resides strictly inside runs_dir
        try:
            resolved_dir = run_dir.resolve()
            runs_root = self.paths.runs_dir.resolve()
            if resolved_dir.is_dir() and resolved_dir.parent == runs_root:
                shutil.rmtree(resolved_dir, ignore_errors=True)
        except OSError:
            pass
        self._log(f"run={run_id} deleted")
        return {"run_id": run_id, "deleted": deleted}

    def get_status(
        self,
        run_id: str,
        *,
        include_events: bool = False,
        events_limit: int = 200,
        _skip_advance: bool = False,
        readonly: bool = False,
    ) -> Dict[str, Any]:
        if not self.store.db_path.exists():
            raise EngineError(f"未找到 Run: {run_id}")

        now_dt = self._now_dt()
        now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%S.%fZ")

        events_rows: List[Dict[str, Any]] = []
        events_total = 0
        events_has_more = False

        if readonly:
            with self.store.transaction(readonly=True) as conn:
                run_row, spec, step_rows = self._load_run_bundle_tx(conn, run_id)
                if include_events:
                    events_rows, events_total, events_has_more = self.store.get_events_tx(
                        conn, run_id, limit=events_limit, latest=True
                    )
        else:
            with self.store.transaction(readonly=False) as conn:
                if _skip_advance:
                    run_row, spec, step_rows = self._load_run_bundle_tx(conn, run_id)
                else:
                    run_row, spec, step_rows = self._advance_run_tx(
                        conn, run_id, now_dt=now_dt, now_iso=now_iso
                    )
                if include_events:
                    events_rows, events_total, events_has_more = self.store.get_events_tx(
                        conn, run_id, limit=events_limit, latest=True
                    )

        spec_map = spec.step_map()
        step_by_id = {sr["step_id"]: sr for sr in step_rows}
        ctx = self._build_context(run_row, spec, step_rows)

        deferred_blocked_steps = self._get_deferred_reopen_blocked_steps(run_row)
        ordered_steps: List[Dict[str, Any]] = []
        for sid in spec.topo_order:
            sr = step_by_id[sid]
            sspec = spec_map[sid]
            elapsed = None
            started = _parse_iso(sr.get("started_at"))
            finished = _parse_iso(sr.get("finished_at"))
            if started is not None:
                end_dt = finished or now_dt
                elapsed = round(max(0.0, (end_dt - started).total_seconds()), 1)

            # Read-only real-time timeout computation (never writes to DB or wakes Router)
            timeout_sec = sr.get("timeout_sec")
            live_timed_out = (
                sr["status"] == "running"
                and timeout_sec is not None
                and elapsed is not None
                and elapsed > float(timeout_sec)
            )
            timed_out = bool(sr.get("timed_out")) or live_timed_out

            dep_statuses = [step_by_id[d]["status"] for d in sspec.needs]
            is_ready = (
                sr["status"] == "pending"
                and sspec.type != "gate"
                and sid not in deferred_blocked_steps
                and run_row["status"] not in ("paused", "cancelled", "completed", "failed")
                and all(st in ("completed", "skipped") for st in dep_statuses)
            )
            rendered_prompt = None
            if sr["status"] == "waiting_gate" and sspec.prompt:
                try:
                    rendered_prompt = render_template(sspec.prompt, ctx)
                except Exception:
                    rendered_prompt = sspec.prompt
            ordered_steps.append(
                {
                    "step_id": sid,
                    "title": sspec.title,
                    "type": sspec.type,
                    "safety": sspec.safety,
                    "allow_auto_write": sspec.allow_auto_write,
                    "worker_kind": sspec.worker_kind,
                    "effort": sspec.effort,
                    "model": sspec.model,
                    "cwd": sspec.cwd,
                    "machine": sspec.machine,
                    "needs": list(sspec.needs),
                    "when": sspec.when,
                    "reopen_on": sspec.reopen_on.to_dict() if sspec.reopen_on is not None else None,
                    "status": sr["status"],
                    "ready": is_ready,
                    "attempt": sr["attempt"],
                    "generation": int(sr.get("generation") or 0),
                    "loop_count": int(sr.get("loop_count") or 0),
                    "claim_id": sr.get("claim_id"),
                    "max_retries": sr["max_retries"],
                    "timeout_sec": timeout_sec,
                    "timed_out": timed_out,
                    "currently_timed_out": sr["status"] == "running" and timed_out,
                    "elapsed_sec": elapsed,
                    "worker_name": sr.get("worker_name"),
                    "artifact_path": sr["artifact_path"],
                    "summary": sr.get("summary"),
                    "output": _parse_json_or_empty(sr.get("output_json")) if sr.get("output_json") else None,
                    "choice": sr.get("choice"),
                    "decision_note": sr.get("decision_note"),
                    "error": sr.get("error"),
                    "options": [o.label for o in sspec.options] if sspec.type == "gate" else [],
                    "option_details": [o.to_dict() for o in sspec.options] if sspec.type == "gate" else [],
                    "rendered_prompt": rendered_prompt,
                    "started_at": sr.get("started_at"),
                    "finished_at": sr.get("finished_at"),
                }
            )

        run_started = _parse_iso(run_row.get("started_at") or run_row.get("created_at"))
        run_finished = _parse_iso(run_row.get("finished_at"))
        duration_sec = None
        if run_started is not None:
            duration_sec = round(max(0.0, ((run_finished or now_dt) - run_started).total_seconds()), 1)

        run_meta = self._resolve_run_metadata(run_row)
        res: Dict[str, Any] = {
            "run_id": run_row["run_id"],
            "workflow_id": run_row["workflow_id"],
            "workflow_name": run_row["workflow_name"],
            "workflow_version": run_row["workflow_version"],
            "execution_mode": self._resolve_run_execution_mode(run_row, spec),
            "topic": self._resolve_run_topic(run_row),
            "metadata": run_meta,
            "status": run_row["status"],
            "inputs": _parse_json_or_empty(run_row.get("inputs_json")),
            "run_dir": run_row["run_dir"],
            "created_at": run_row["created_at"],
            "updated_at": run_row["updated_at"],
            "started_at": run_row.get("started_at"),
            "finished_at": run_row.get("finished_at"),
            "duration_sec": duration_sec,
            "error": run_row.get("error"),
            "steps": ordered_steps,
            "workflow_snapshot": spec.to_dict(),
        }
        if include_events:
            res["events"] = [
                {
                    "event_id": ev["event_id"],
                    "step_id": ev["step_id"],
                    "event_type": ev["event_type"],
                    "payload": _parse_json_or_empty(ev.get("payload_json")),
                    "created_at": ev["created_at"],
                }
                for ev in events_rows
            ]
            res["events_total"] = events_total
            res["events_has_more"] = events_has_more
        return res

    def list_runs(
        self,
        *,
        status: Optional[str] = None,
        workflow_id: Optional[str] = None,
        limit: int = 50,
        readonly: bool = False,
    ) -> List[Dict[str, Any]]:
        rows, steps_by_run = self.store.list_runs_with_steps(
            status=status, workflow_id=workflow_id, limit=limit, readonly=readonly
        )
        now_dt = self._now_dt()
        out: List[Dict[str, Any]] = []
        for r in rows:
            steps = steps_by_run.get(r["run_id"], [])
            done_cnt = sum(1 for s in steps if s["status"] in ("completed", "skipped"))
            gate_cnt = sum(1 for s in steps if s["status"] == "waiting_gate")

            current_step = None
            for priority_status in ("waiting_gate", "running", "failed"):
                hit = next((s for s in steps if s["status"] == priority_status), None)
                if hit is not None:
                    current_step = {
                        "step_id": hit["step_id"],
                        "title": hit["title"],
                        "status": hit["status"],
                    }
                    break
            if current_step is None:
                pend = next((s for s in steps if s["status"] == "pending"), None)
                if pend is not None:
                    current_step = {
                        "step_id": pend["step_id"],
                        "title": pend["title"],
                        "status": pend["status"],
                    }
                elif steps:
                    last = steps[-1]
                    current_step = {
                        "step_id": last["step_id"],
                        "title": last["title"],
                        "status": last["status"],
                    }

            started = _parse_iso(r.get("started_at") or r.get("created_at"))
            finished = _parse_iso(r.get("finished_at"))
            duration_sec = None
            if started is not None:
                duration_sec = round(max(0.0, ((finished or now_dt) - started).total_seconds()), 1)

            out.append(
                {
                    "run_id": r["run_id"],
                    "workflow_id": r["workflow_id"],
                    "workflow_name": r["workflow_name"],
                    "status": r["status"],
                    "progress": f"{done_cnt}/{len(steps)}",
                    "done_steps": done_cnt,
                    "total_steps": len(steps),
                    "waiting_gates": gate_cnt,
                    "current_step": current_step,
                    "duration_sec": duration_sec,
                    "inputs": _parse_json_or_empty(r.get("inputs_json")),
                    "created_at": r["created_at"],
                    "updated_at": r["updated_at"],
                    "started_at": r.get("started_at"),
                    "finished_at": r.get("finished_at"),
                }
            )
        return out

    # ------------------------------------------------------------------
    # Dispatcher inspection & boundary notification helpers
    # ------------------------------------------------------------------

    @classmethod
    def _resolve_stored_execution_mode(cls, run_row: Mapping[str, Any]) -> str:
        """Resolve execution_mode from stored run metadata/snapshot.

        Pre-v0.4 legacy runs that contain no explicit `execution_mode` in either
        `metadata_json` or `workflow_snapshot_json` default to `router_managed` so
        upgrading to v0.4 never retroactively hijacks or replays historical runs.
        """
        meta = cls._resolve_run_metadata(run_row)
        raw_meta = meta.get("execution_mode")
        if isinstance(raw_meta, str) and raw_meta.strip().lower() in VALID_EXECUTION_MODES:
            return raw_meta.strip().lower()
        snap = _parse_json_or_empty(run_row.get("workflow_snapshot_json"))
        if isinstance(snap, Mapping):
            raw_snap = snap.get("execution_mode")
            if isinstance(raw_snap, str) and raw_snap.strip().lower() in VALID_EXECUTION_MODES:
                return raw_snap.strip().lower()
        return "router_managed"

    def list_active_runs_for_dispatch(self) -> List[Dict[str, Any]]:
        """List active `running` runs along with their execution_mode and topic."""
        if not self.store.db_path.exists():
            return []
        out: List[Dict[str, Any]] = []
        with self.store.transaction(readonly=True) as conn:
            rows = conn.execute(
                "SELECT run_id, workflow_id, status, metadata_json, workflow_snapshot_json FROM runs WHERE status = 'running' ORDER BY created_at ASC"
            ).fetchall()
            for r in rows:
                rd = dict(r)
                mode = self._resolve_stored_execution_mode(rd)
                out.append(
                    {
                        "run_id": rd["run_id"],
                        "workflow_id": rd["workflow_id"],
                        "execution_mode": mode,
                        "topic": self._resolve_run_topic(rd),
                    }
                )
        return out

    @classmethod
    def _requires_fenced_timeout_reap(cls, run_row: Mapping[str, Any], sr: Mapping[str, Any]) -> bool:
        """Return True when a running step is an autonomous Collie agent worker requiring confirmed stop."""
        if cls._resolve_stored_execution_mode(run_row) != "autonomous":
            return False
        if not is_agent_step_type(str(sr.get("step_type") or "")):
            return False
        wname = str(sr.get("worker_name") or "").strip()
        claim_id = str(sr.get("claim_id") or "").strip()
        return bool(wname and claim_id and wname not in _INTERNAL_EXECUTOR_NAMES)

    @staticmethod
    def _reaping_claim_key(step_id: str, claim_id: str) -> str:
        return f"{step_id}:{claim_id}"

    @classmethod
    def _get_reaping_claim_entry(
        cls, run_row: Mapping[str, Any], step_id: str, claim_id: Optional[str]
    ) -> Optional[Dict[str, Any]]:
        if not claim_id:
            return None
        meta = _parse_json_or_empty(run_row.get("metadata_json"))
        if not isinstance(meta, Mapping):
            return None
        reaping = meta.get("reaping_claims")
        if not isinstance(reaping, Mapping):
            return None
        entry = reaping.get(cls._reaping_claim_key(step_id, claim_id))
        return dict(entry) if isinstance(entry, Mapping) else None

    @classmethod
    def _get_reaping_entries_for_steps(
        cls, run_row: Mapping[str, Any], step_ids: Optional[Set[str]]
    ) -> List[Dict[str, Any]]:
        """Return all unconfirmed reaping_claims entries matching `step_ids` (or all if `step_ids is None`)."""
        meta = _parse_json_or_empty(run_row.get("metadata_json"))
        if not isinstance(meta, Mapping):
            return []
        reaping = meta.get("reaping_claims")
        if not isinstance(reaping, Mapping) or not reaping:
            return []
        out: List[Dict[str, Any]] = []
        for k, v in reaping.items():
            if not isinstance(v, Mapping):
                continue
            sid = str(v.get("step_id") or "").strip()
            if not sid and ":" in str(k):
                sid = str(k).split(":", 1)[0]
            if step_ids is None or sid in step_ids:
                item = dict(v)
                if not item.get("step_id") and sid:
                    item["step_id"] = sid
                out.append(item)
        return out

    @classmethod
    def _get_local_exec_claim_entry(
        cls, run_row: Mapping[str, Any], step_id: str, claim_id: Optional[str]
    ) -> Optional[Dict[str, Any]]:
        if not claim_id:
            return None
        meta = _parse_json_or_empty(run_row.get("metadata_json"))
        if not isinstance(meta, Mapping):
            return None
        local_execs = meta.get("local_exec_claims")
        if not isinstance(local_execs, Mapping):
            return None
        entry = local_execs.get(cls._reaping_claim_key(step_id, claim_id))
        return dict(entry) if isinstance(entry, Mapping) else None

    @classmethod
    def _find_inflight_blockers_for_steps(
        cls,
        run_row: Mapping[str, Any],
        step_by_id: Mapping[str, Mapping[str, Any]],
        step_ids: Optional[Set[str]],
        *,
        now_dt: Optional[datetime] = None,
    ) -> List[Dict[str, Any]]:
        """Enumerate ALL in-flight claims/executions matching `step_ids` (or all steps if None).

        Covers unconfirmed `reaping_claims`, live `spawn_claims`, live `local_exec_claims`,
        and any `step_runs` row still in `status == 'running'`.
        """
        blockers: List[Dict[str, Any]] = []
        seen: Set[Tuple[str, str]] = set()
        eff_now = now_dt or datetime.now(timezone.utc)

        # 1. Unconfirmed reaping claims (even on cancelled runs or already-removed steps)
        for rentry in cls._get_reaping_entries_for_steps(run_row, step_ids):
            sid = str(rentry.get("step_id") or "").strip()
            cid = str(rentry.get("claim_id") or "").strip()
            if not sid:
                continue
            key = (sid, cid)
            if key in seen:
                continue
            seen.add(key)
            item = dict(rentry)
            item["blocker_type"] = "reaping"
            blockers.append(item)

        meta = _parse_json_or_empty(run_row.get("metadata_json"))
        if isinstance(meta, Mapping):
            # 2. Active spawn claims (pending / spawning) whose owning dispatcher is still alive
            spawns = meta.get("spawn_claims")
            if isinstance(spawns, Mapping):
                for k, v in spawns.items():
                    if not isinstance(v, Mapping):
                        continue
                    if str(v.get("state") or "") not in ("pending", "spawning"):
                        continue
                    if cls._is_spawn_entry_stale(v, now_dt=eff_now):
                        continue
                    sid = str(v.get("step_id") or "").strip()
                    if not sid and ":" in str(k):
                        sid = str(k).split(":", 1)[0]
                    cid = str(v.get("claim_id") or "").strip()
                    if not sid or (step_ids is not None and sid not in step_ids):
                        continue
                    key = (sid, cid)
                    if key in seen:
                        continue
                    seen.add(key)
                    item = dict(v)
                    item["step_id"] = sid
                    item["blocker_type"] = "spawn_inflight"
                    blockers.append(item)

            # 3. Active local execution claims (shell / http) whose owning process is still alive
            local_execs = meta.get("local_exec_claims")
            if isinstance(local_execs, Mapping):
                for k, v in local_execs.items():
                    if not isinstance(v, Mapping):
                        continue
                    if str(v.get("state") or "") not in ("pending", "running"):
                        continue
                    pid = v.get("pid")
                    if pid is not None and not _is_pid_alive(pid):
                        continue
                    sid = str(v.get("step_id") or "").strip()
                    if not sid and ":" in str(k):
                        sid = str(k).split(":", 1)[0]
                    cid = str(v.get("claim_id") or "").strip()
                    if not sid or (step_ids is not None and sid not in step_ids):
                        continue
                    key = (sid, cid)
                    if key in seen:
                        continue
                    seen.add(key)
                    item = dict(v)
                    item["step_id"] = sid
                    item["blocker_type"] = "local_exec"
                    blockers.append(item)

        # 4. Any normal `running` step in the target closure
        for sid, sr in step_by_id.items():
            if step_ids is not None and sid not in step_ids:
                continue
            if sr.get("status") != "running":
                continue
            cid = str(sr.get("claim_id") or "").strip()
            key = (sid, cid)
            if key in seen:
                continue
            seen.add(key)
            blockers.append(
                {
                    "step_id": sid,
                    "claim_id": cid,
                    "worker_name": sr.get("worker_name"),
                    "step_type": sr.get("step_type"),
                    "blocker_type": "running",
                }
            )

        return blockers

    def _set_local_exec_claim_tx(
        self,
        conn: sqlite3.Connection,
        run_row: Dict[str, Any],
        *,
        step_id: str,
        claim_id: str,
        step_type: str,
        worker_name: str,
        state: str,
        now_iso: str,
    ) -> Dict[str, Any]:
        meta = _parse_json_or_empty(run_row.get("metadata_json"))
        if not isinstance(meta, dict):
            meta = {}
        local_execs = meta.get("local_exec_claims")
        if not isinstance(local_execs, dict):
            local_execs = {}
            meta["local_exec_claims"] = local_execs
        lkey = self._reaping_claim_key(step_id, claim_id)
        existing = local_execs.get(lkey)
        started_at = (
            str(existing.get("started_at") or now_iso)
            if isinstance(existing, Mapping)
            else now_iso
        )
        entry = {
            "step_id": step_id,
            "claim_id": claim_id,
            "step_type": step_type,
            "worker_name": worker_name,
            "state": state,
            "pid": os.getpid(),
            "started_at": started_at,
            "updated_at": now_iso,
        }
        local_execs[lkey] = entry
        new_meta_json = json.dumps(meta, ensure_ascii=False, allow_nan=False)
        self.store.update_run_tx(conn, str(run_row["run_id"]), {"metadata_json": new_meta_json}, now=now_iso)
        run_row["metadata_json"] = new_meta_json
        return dict(entry)

    def _remove_local_exec_claim_tx(
        self,
        conn: sqlite3.Connection,
        run_row: Dict[str, Any],
        step_id: str,
        claim_id: str,
        now_iso: str,
    ) -> Optional[Dict[str, Any]]:
        meta = _parse_json_or_empty(run_row.get("metadata_json"))
        if not isinstance(meta, dict):
            return None
        local_execs = meta.get("local_exec_claims")
        if not isinstance(local_execs, dict):
            return None
        lkey = self._reaping_claim_key(step_id, claim_id)
        removed = local_execs.pop(lkey, None)
        if not isinstance(removed, Mapping):
            return None
        if not local_execs:
            meta.pop("local_exec_claims", None)
        new_meta_json = json.dumps(meta, ensure_ascii=False, allow_nan=False)
        self.store.update_run_tx(conn, str(run_row["run_id"]), {"metadata_json": new_meta_json}, now=now_iso)
        run_row["metadata_json"] = new_meta_json
        return dict(removed)

    def begin_local_execution(
        self,
        run_id: str,
        step_id: str,
        *,
        claim_id: str,
    ) -> Dict[str, Any]:
        """Atomically gate queued shell/HTTP execution against concurrent cancel/reap before launching."""
        if not self.store.db_path.exists():
            return {"allowed": False, "reason": "db_missing"}
        clean_claim = (claim_id or "").strip()
        if not clean_claim:
            return {"allowed": False, "reason": "missing_claim_id"}
        now_iso = self._now_iso()
        with self.store.transaction(readonly=False) as conn:
            try:
                run_row, _, step_rows = self._load_run_bundle_tx(conn, run_id)
            except EngineError:
                return {"allowed": False, "reason": "run_not_found"}
            sr = next((s for s in step_rows if s["step_id"] == step_id), None)
            local_entry = self._get_local_exec_claim_entry(run_row, step_id, clean_claim)
            reaping_entry = self._get_reaping_claim_entry(run_row, step_id, clean_claim)
            if (
                run_row["status"] not in ("running", "paused")
                or sr is None
                or sr["status"] != "running"
                or sr.get("claim_id") != clean_claim
                or reaping_entry is not None
            ):
                if local_entry is not None:
                    self._remove_local_exec_claim_tx(conn, run_row, step_id, clean_claim, now_iso)
                return {
                    "allowed": False,
                    "reason": f"run={run_row['status']}, step={sr['status'] if sr else 'missing'}, claim_match={bool(sr and sr.get('claim_id') == clean_claim)}",
                }
            if local_entry is not None and local_entry.get("state") != "pending":
                return {"allowed": False, "reason": f"unexpected_local_exec_state:{local_entry.get('state')}"}
            self._set_local_exec_claim_tx(
                conn,
                run_row,
                step_id=step_id,
                claim_id=clean_claim,
                step_type=str(sr.get("step_type") or "shell"),
                worker_name=str(sr.get("worker_name") or ""),
                state="running",
                now_iso=now_iso,
            )
            return {"allowed": True}

    def finish_local_execution(
        self,
        run_id: str,
        step_id: str,
        *,
        claim_id: str,
    ) -> None:
        """Remove a claim's local execution marker once shell/HTTP finishes or aborts."""
        if not self.store.db_path.exists():
            return
        clean_claim = (claim_id or "").strip()
        if not clean_claim:
            return
        now_iso = self._now_iso()
        with self.store.transaction(readonly=False) as conn:
            try:
                run_row, _, _ = self._load_run_bundle_tx(conn, run_id)
            except EngineError:
                return
            self._remove_local_exec_claim_tx(conn, run_row, step_id, clean_claim, now_iso)

    def is_step_claim_active(
        self,
        run_id: str,
        step_id: str,
        *,
        claim_id: str,
    ) -> bool:
        """Read-only check whether `(run_id, step_id, claim_id)` is still actively running and not cancelled."""
        if not self.store.db_path.exists():
            return False
        clean_claim = (claim_id or "").strip()
        if not clean_claim:
            return False
        with self.store.transaction(readonly=True) as conn:
            run_row = self.store.get_run_tx(conn, run_id)
            if run_row is None or run_row["status"] not in ("running", "paused"):
                return False
            sr = self.store.get_step_run_tx(conn, run_id, step_id)
            if sr is None or sr["status"] != "running" or sr.get("claim_id") != clean_claim:
                return False
            if self._get_reaping_claim_entry(run_row, step_id, clean_claim) is not None:
                return False
            return True

    @classmethod
    def _get_spawn_claim_entry(
        cls, run_row: Mapping[str, Any], step_id: str, claim_id: Optional[str]
    ) -> Optional[Dict[str, Any]]:
        if not claim_id:
            return None
        meta = _parse_json_or_empty(run_row.get("metadata_json"))
        if not isinstance(meta, Mapping):
            return None
        spawns = meta.get("spawn_claims")
        if not isinstance(spawns, Mapping):
            return None
        entry = spawns.get(cls._reaping_claim_key(step_id, claim_id))
        return dict(entry) if isinstance(entry, Mapping) else None

    @classmethod
    def _get_active_spawn_entries(cls, run_row: Mapping[str, Any]) -> List[Dict[str, Any]]:
        meta = _parse_json_or_empty(run_row.get("metadata_json"))
        if not isinstance(meta, Mapping):
            return []
        spawns = meta.get("spawn_claims")
        if not isinstance(spawns, Mapping) or not spawns:
            return []
        out: List[Dict[str, Any]] = []
        for v in spawns.values():
            if isinstance(v, Mapping) and str(v.get("state") or "") in ("pending", "spawning"):
                out.append(dict(v))
        return out

    @staticmethod
    def _is_spawn_entry_stale(
        spawn_entry: Optional[Mapping[str, Any]],
        *,
        now_dt: datetime,
    ) -> bool:
        if not isinstance(spawn_entry, Mapping):
            return False
        pid = spawn_entry.get("pid")
        if pid is not None and not _is_pid_alive(pid):
            return True
        started = _parse_iso(str(spawn_entry.get("updated_at") or spawn_entry.get("started_at") or ""))
        if started is not None and (now_dt - started).total_seconds() > _SPAWN_INFLIGHT_STALE_SEC:
            return True
        return False

    def _set_spawn_claim_tx(
        self,
        conn: sqlite3.Connection,
        run_row: Dict[str, Any],
        *,
        step_id: str,
        claim_id: str,
        worker_name: str,
        state: str,
        now_iso: str,
    ) -> Dict[str, Any]:
        meta = _parse_json_or_empty(run_row.get("metadata_json"))
        if not isinstance(meta, dict):
            meta = {}
        spawns = meta.get("spawn_claims")
        if not isinstance(spawns, dict):
            spawns = {}
            meta["spawn_claims"] = spawns
        skey = self._reaping_claim_key(step_id, claim_id)
        existing = spawns.get(skey)
        started_at = (
            str(existing.get("started_at") or now_iso)
            if isinstance(existing, Mapping)
            else now_iso
        )
        entry = {
            "step_id": step_id,
            "claim_id": claim_id,
            "worker_name": worker_name,
            "state": state,
            "pid": os.getpid(),
            "started_at": started_at,
            "updated_at": now_iso,
        }
        spawns[skey] = entry
        new_meta_json = json.dumps(meta, ensure_ascii=False, allow_nan=False)
        self.store.update_run_tx(conn, str(run_row["run_id"]), {"metadata_json": new_meta_json}, now=now_iso)
        run_row["metadata_json"] = new_meta_json
        return dict(entry)

    def _remove_spawn_claim_tx(
        self,
        conn: sqlite3.Connection,
        run_row: Dict[str, Any],
        step_id: str,
        claim_id: str,
        now_iso: str,
    ) -> Optional[Dict[str, Any]]:
        meta = _parse_json_or_empty(run_row.get("metadata_json"))
        if not isinstance(meta, dict):
            return None
        spawns = meta.get("spawn_claims")
        if not isinstance(spawns, dict):
            return None
        skey = self._reaping_claim_key(step_id, claim_id)
        removed = spawns.pop(skey, None)
        if not isinstance(removed, Mapping):
            return None
        if not spawns:
            meta.pop("spawn_claims", None)
        new_meta_json = json.dumps(meta, ensure_ascii=False, allow_nan=False)
        self.store.update_run_tx(conn, str(run_row["run_id"]), {"metadata_json": new_meta_json}, now=now_iso)
        run_row["metadata_json"] = new_meta_json
        return dict(removed)

    @classmethod
    def _get_worker_identity_entry(
        cls, run_row: Mapping[str, Any], step_id: str, claim_id: Optional[str]
    ) -> Optional[Dict[str, Any]]:
        if not claim_id:
            return None
        meta = _parse_json_or_empty(run_row.get("metadata_json"))
        if not isinstance(meta, Mapping):
            return None
        identities = meta.get("worker_identities")
        if not isinstance(identities, Mapping):
            return None
        entry = identities.get(cls._reaping_claim_key(step_id, claim_id))
        return dict(entry) if isinstance(entry, Mapping) else None

    def record_worker_identity(
        self,
        run_id: str,
        step_id: str,
        *,
        claim_id: str,
        instance_id: Optional[str] = None,
        pane_id: Optional[str] = None,
        session_id: Optional[str] = None,
        created: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        """Persist first-observed immutable worker identity (`instance_id`, `pane_id`, `created`) for a claim."""
        if not self.store.db_path.exists():
            return None
        clean_claim = (claim_id or "").strip()
        clean_inst = (instance_id or "").strip() or None
        clean_pane = (pane_id or "").strip() or None
        clean_sess = (session_id or "").strip() or None
        clean_created = (created or "").strip() or None
        if not clean_claim or not any((clean_inst, clean_pane, clean_sess, clean_created)):
            return None
        now_iso = self._now_iso()
        with self.store.transaction(readonly=False) as conn:
            run_row, _, step_rows = self._load_run_bundle_tx(conn, run_id)
            sr = next((s for s in step_rows if s["step_id"] == step_id), None)
            if sr is None or sr["status"] != "running" or sr.get("claim_id") != clean_claim:
                return None
            meta = _parse_json_or_empty(run_row.get("metadata_json"))
            if not isinstance(meta, dict):
                meta = {}
            identities = meta.get("worker_identities")
            if not isinstance(identities, dict):
                identities = {}
                meta["worker_identities"] = identities
            ikey = self._reaping_claim_key(step_id, clean_claim)
            existing = identities.get(ikey)
            entry: Dict[str, Any] = dict(existing) if isinstance(existing, Mapping) else {}
            changed = False
            if clean_inst and not entry.get("instance_id"):
                entry["instance_id"] = clean_inst
                changed = True
            if clean_pane and not entry.get("pane_id"):
                entry["pane_id"] = clean_pane
                changed = True
            if clean_created and not entry.get("created"):
                entry["created"] = clean_created
                changed = True
            if clean_sess and not entry.get("session_id"):
                entry["session_id"] = clean_sess
                changed = True
            if not changed:
                return entry
            entry["recorded_at"] = entry.get("recorded_at") or now_iso
            identities[ikey] = entry
            new_meta_json = json.dumps(meta, ensure_ascii=False, allow_nan=False)
            self.store.update_run_tx(conn, run_id, {"metadata_json": new_meta_json}, now=now_iso)
            return dict(entry)

    def begin_agent_spawn(
        self,
        run_id: str,
        step_id: str,
        *,
        claim_id: str,
    ) -> Dict[str, Any]:
        """Atomically gate `collie spawn` against concurrent cancel/reap before invoking CLI."""
        if not self.store.db_path.exists():
            return {"allowed": False, "reason": "db_missing"}
        clean_claim = (claim_id or "").strip()
        if not clean_claim:
            return {"allowed": False, "reason": "missing_claim_id"}
        now_iso = self._now_iso()
        with self.store.transaction(readonly=False) as conn:
            try:
                run_row, _, step_rows = self._load_run_bundle_tx(conn, run_id)
            except EngineError:
                return {"allowed": False, "reason": "run_not_found"}
            sr = next((s for s in step_rows if s["step_id"] == step_id), None)
            spawn_entry = self._get_spawn_claim_entry(run_row, step_id, clean_claim)
            reaping_entry = self._get_reaping_claim_entry(run_row, step_id, clean_claim)
            if (
                run_row["status"] != "running"
                or sr is None
                or sr["status"] != "running"
                or sr.get("claim_id") != clean_claim
                or reaping_entry is not None
            ):
                if spawn_entry is not None:
                    self._remove_spawn_claim_tx(conn, run_row, step_id, clean_claim, now_iso)
                return {
                    "allowed": False,
                    "reason": f"run={run_row['status']}, step={sr['status'] if sr else 'missing'}, reaping={reaping_entry is not None}",
                }
            # If spawn was tracked (`step_start(..., track_spawn=True)`), require it to still be `pending`
            if spawn_entry is not None and spawn_entry.get("state") != "pending":
                return {"allowed": False, "reason": f"unexpected_spawn_state:{spawn_entry.get('state')}"}
            self._set_spawn_claim_tx(
                conn,
                run_row,
                step_id=step_id,
                claim_id=clean_claim,
                worker_name=str(sr.get("worker_name") or ""),
                state="spawning",
                now_iso=now_iso,
            )
            return {"allowed": True}

    def finish_agent_spawn(
        self,
        run_id: str,
        step_id: str,
        *,
        claim_id: str,
        returncode: int,
        instance_id: Optional[str] = None,
        pane_id: Optional[str] = None,
        session_id: Optional[str] = None,
        created: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Atomically mark an in-flight `collie spawn` complete and report whether cancel/reap raced with it."""
        if not self.store.db_path.exists():
            return {"needs_reap_stop": False, "run_status": None, "reaping": None}
        clean_claim = (claim_id or "").strip()
        if not clean_claim:
            return {"needs_reap_stop": False, "run_status": None, "reaping": None}
        now_iso = self._now_iso()
        clean_inst = (instance_id or "").strip() or None
        clean_pane = (pane_id or "").strip() or None
        clean_sess = (session_id or "").strip() or None
        clean_created = (created or "").strip() or None
        with self.store.transaction(readonly=False) as conn:
            try:
                run_row, _, step_rows = self._load_run_bundle_tx(conn, run_id)
            except EngineError:
                return {"needs_reap_stop": False, "run_status": None, "reaping": None}
            meta = _parse_json_or_empty(run_row.get("metadata_json"))
            if not isinstance(meta, dict):
                meta = {}
            changed = False
            skey = self._reaping_claim_key(step_id, clean_claim)
            spawns = meta.get("spawn_claims")
            if isinstance(spawns, dict) and skey in spawns:
                spawns.pop(skey, None)
                if not spawns:
                    meta.pop("spawn_claims", None)
                changed = True

            if any((clean_inst, clean_pane, clean_sess, clean_created)):
                identities = meta.get("worker_identities")
                if not isinstance(identities, dict):
                    identities = {}
                    meta["worker_identities"] = identities
                id_entry = dict(identities.get(skey)) if isinstance(identities.get(skey), Mapping) else {}
                if clean_inst and not id_entry.get("instance_id"):
                    id_entry["instance_id"] = clean_inst
                if clean_pane and not id_entry.get("pane_id"):
                    id_entry["pane_id"] = clean_pane
                if clean_sess and not id_entry.get("session_id"):
                    id_entry["session_id"] = clean_sess
                if clean_created and not id_entry.get("created"):
                    id_entry["created"] = clean_created
                id_entry["recorded_at"] = id_entry.get("recorded_at") or now_iso
                identities[skey] = id_entry
                changed = True

            reaping_out: Optional[Dict[str, Any]] = None
            reaping = meta.get("reaping_claims")
            if isinstance(reaping, dict) and isinstance(reaping.get(skey), Mapping):
                rentry = dict(reaping[skey])
                rentry["spawn_inflight"] = False
                rentry["spawn_returncode"] = int(returncode)
                rentry["updated_at"] = now_iso
                if clean_inst and not rentry.get("instance_id"):
                    rentry["instance_id"] = clean_inst
                if clean_pane and not rentry.get("pane_id"):
                    rentry["pane_id"] = clean_pane
                if clean_sess and not rentry.get("session_id"):
                    rentry["session_id"] = clean_sess
                if clean_created and not rentry.get("created"):
                    rentry["created"] = clean_created
                reaping[skey] = rentry
                reaping_out = dict(rentry)
                changed = True

            if changed:
                new_meta_json = json.dumps(meta, ensure_ascii=False, allow_nan=False)
                self.store.update_run_tx(conn, run_id, {"metadata_json": new_meta_json}, now=now_iso)

            return {
                "needs_reap_stop": reaping_out is not None,
                "run_status": run_row["status"],
                "reaping": reaping_out,
            }

    def expire_stale_agent_spawn(
        self,
        run_id: str,
        step_id: str,
        *,
        claim_id: str,
    ) -> bool:
        """Clear a stale in-flight spawn entry left behind by a crashed dispatcher process."""
        if not self.store.db_path.exists():
            return False
        clean_claim = (claim_id or "").strip()
        if not clean_claim:
            return False
        now_dt = self._now_dt()
        now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%S.%fZ")
        with self.store.transaction(readonly=False) as conn:
            try:
                run_row, _, _ = self._load_run_bundle_tx(conn, run_id)
            except EngineError:
                return False
            spawn_entry = self._get_spawn_claim_entry(run_row, step_id, clean_claim)
            if spawn_entry is not None and not self._is_spawn_entry_stale(spawn_entry, now_dt=now_dt):
                return False
            meta = _parse_json_or_empty(run_row.get("metadata_json"))
            if not isinstance(meta, dict):
                return False
            skey = self._reaping_claim_key(step_id, clean_claim)
            changed = False
            spawns = meta.get("spawn_claims")
            if isinstance(spawns, dict) and skey in spawns:
                spawns.pop(skey, None)
                if not spawns:
                    meta.pop("spawn_claims", None)
                changed = True
            reaping = meta.get("reaping_claims")
            if isinstance(reaping, dict) and isinstance(reaping.get(skey), Mapping):
                rentry = dict(reaping[skey])
                if rentry.get("spawn_inflight"):
                    rentry["spawn_inflight"] = False
                    rentry["updated_at"] = now_iso
                    reaping[skey] = rentry
                    changed = True
            if changed:
                new_meta_json = json.dumps(meta, ensure_ascii=False, allow_nan=False)
                self.store.update_run_tx(conn, run_id, {"metadata_json": new_meta_json}, now=now_iso)
            return changed

    def _fence_step_reap_tx(
        self,
        conn: sqlite3.Connection,
        run_row: Dict[str, Any],
        sr: Mapping[str, Any],
        *,
        reason: str,
        kind: str,
        now_iso: str,
        initial_attempts: int = 0,
        session_id: Optional[str] = None,
        instance_id: Optional[str] = None,
        pane_id: Optional[str] = None,
        created: Optional[str] = None,
        spawn_inflight: Optional[bool] = None,
    ) -> Dict[str, Any]:
        """Atomically register a reaping fence for `(step_id, claim_id)` inside the caller's transaction."""
        run_id = str(run_row["run_id"])
        step_id = str(sr["step_id"])
        clean_claim = str(sr.get("claim_id") or "").strip()
        clean_reason = (reason or "").strip() or "Liveness Stall 回收"
        clean_kind = (kind or "stall").strip() or "stall"
        recorded_id = self._get_worker_identity_entry(run_row, step_id, clean_claim) or {}
        clean_session = (session_id or "").strip() or str(recorded_id.get("session_id") or "").strip() or None
        clean_instance = (instance_id or "").strip() or str(recorded_id.get("instance_id") or "").strip() or None
        clean_pane = (pane_id or "").strip() or str(recorded_id.get("pane_id") or "").strip() or None
        clean_created = (created or "").strip() or str(recorded_id.get("created") or "").strip() or None
        if spawn_inflight is None:
            sp_entry = self._get_spawn_claim_entry(run_row, step_id, clean_claim)
            spawn_inflight = bool(sp_entry and sp_entry.get("state") == "spawning")

        meta = _parse_json_or_empty(run_row.get("metadata_json"))
        if not isinstance(meta, dict):
            meta = {}
        reaping = meta.get("reaping_claims")
        if not isinstance(reaping, dict):
            reaping = {}
            meta["reaping_claims"] = reaping

        rkey = self._reaping_claim_key(step_id, clean_claim)
        existing = reaping.get(rkey)
        if isinstance(existing, Mapping):
            entry: Dict[str, Any] = dict(existing)
            entry["updated_at"] = now_iso
            if clean_instance and not entry.get("instance_id"):
                entry["instance_id"] = clean_instance
            if clean_pane and not entry.get("pane_id"):
                entry["pane_id"] = clean_pane
            if clean_session and not entry.get("session_id"):
                entry["session_id"] = clean_session
            if clean_created and not entry.get("created"):
                entry["created"] = clean_created
            if spawn_inflight:
                entry["spawn_inflight"] = True
            is_first = False
        else:
            entry = {
                "step_id": step_id,
                "claim_id": clean_claim,
                "worker_name": sr.get("worker_name"),
                "instance_id": clean_instance,
                "pane_id": clean_pane,
                "session_id": clean_session,
                "created": clean_created,
                "spawn_inflight": bool(spawn_inflight),
                "kind": clean_kind,
                "reason": clean_reason,
                "started_at": now_iso,
                "updated_at": now_iso,
                "attempts": int(initial_attempts),
                "last_stop_error": None,
            }
            is_first = True

        reaping[rkey] = entry
        new_meta_json = json.dumps(meta, ensure_ascii=False, allow_nan=False)
        self.store.update_run_tx(
            conn,
            run_id,
            {"metadata_json": new_meta_json},
            now=now_iso,
        )
        run_row["metadata_json"] = new_meta_json
        if is_first:
            self.store.append_event_tx(
                conn,
                run_id,
                "step_reap_started",
                step_id=step_id,
                payload={
                    "claim_id": clean_claim,
                    "worker_name": sr.get("worker_name"),
                    "instance_id": entry.get("instance_id"),
                    "pane_id": entry.get("pane_id"),
                    "session_id": entry.get("session_id"),
                    "created": entry.get("created"),
                    "spawn_inflight": bool(entry.get("spawn_inflight")),
                    "kind": entry.get("kind"),
                    "reason": entry["reason"],
                },
                now=now_iso,
            )
        return dict(entry)

    def _clear_reaping_claims_tx(
        self,
        conn: sqlite3.Connection,
        run_row: Dict[str, Any],
        step_ids: Optional[Set[str]],
        now_iso: str,
    ) -> None:
        meta = _parse_json_or_empty(run_row.get("metadata_json"))
        if not isinstance(meta, dict):
            return
        changed = False
        for bucket_key in ("reaping_claims", "worker_identities"):
            bucket = meta.get(bucket_key)
            if not isinstance(bucket, dict) or not bucket:
                continue
            if step_ids is None:
                meta.pop(bucket_key, None)
                changed = True
            else:
                prefix_matches = [
                    k for k, v in list(bucket.items())
                    if (isinstance(v, Mapping) and str(v.get("step_id") or "") in step_ids)
                    or any(k.startswith(f"{sid}:") for sid in step_ids)
                ]
                for k in prefix_matches:
                    bucket.pop(k, None)
                    changed = True
                if not bucket:
                    meta.pop(bucket_key, None)
        if changed:
            new_meta_json = json.dumps(meta, ensure_ascii=False, allow_nan=False)
            self.store.update_run_tx(
                conn,
                str(run_row["run_id"]),
                {"metadata_json": new_meta_json},
                now=now_iso,
            )
            run_row["metadata_json"] = new_meta_json

    def begin_step_reap(
        self,
        run_id: str,
        step_id: str,
        *,
        claim_id: str,
        reason: str,
        kind: str = "stall",
        session_id: Optional[str] = None,
        instance_id: Optional[str] = None,
        pane_id: Optional[str] = None,
        created: Optional[str] = None,
        pgid: Optional[int] = None,
    ) -> Dict[str, Any]:
        """Atomically fence `(run_id, step_id, claim_id)` as reaping before stopping its worker.

        Reentrant for the same claim (including unconfirmed reaping entries on cancelled Runs):
        if already reaping, increments stop attempts while keeping the original reason and kind.
        Raises `EngineConflictError` if the step already settled or claim changed.
        """
        if not self.store.db_path.exists():
            raise EngineError(f"未找到 Run: {run_id}")
        clean_claim = (claim_id or "").strip()
        if not clean_claim:
            raise EngineConflictError(f"步骤 {step_id!r} 回收缺少 claim_id")
        now_iso = self._now_iso()
        clean_reason = (reason or "").strip() or "Liveness Stall 回收"
        clean_kind = (kind or "stall").strip() or "stall"
        clean_session = (session_id or "").strip() or None
        clean_instance = (instance_id or "").strip() or None
        clean_pane = (pane_id or "").strip() or None
        clean_created = (created or "").strip() or None
        clean_pgid = int(pgid) if isinstance(pgid, int) and not isinstance(pgid, bool) and pgid > 0 else None

        with self.store.transaction(readonly=False) as conn:
            run_row, spec, step_rows = self._load_run_bundle_tx(conn, run_id)
            if step_id not in spec.step_map():
                raise EngineError(f"步骤 {step_id!r} 不存在于工作流 {spec.id}")
            sr = next(s for s in step_rows if s["step_id"] == step_id)

            meta = _parse_json_or_empty(run_row.get("metadata_json"))
            if not isinstance(meta, dict):
                meta = {}
            reaping = meta.get("reaping_claims")
            if not isinstance(reaping, dict):
                reaping = {}
                meta["reaping_claims"] = reaping

            rkey = self._reaping_claim_key(step_id, clean_claim)
            existing = reaping.get(rkey)
            recorded_id = self._get_worker_identity_entry(run_row, step_id, clean_claim) or {}
            eff_instance = clean_instance or str(recorded_id.get("instance_id") or "").strip() or None
            eff_pane = clean_pane or str(recorded_id.get("pane_id") or "").strip() or None
            eff_session = clean_session or str(recorded_id.get("session_id") or "").strip() or None
            eff_created = clean_created or str(recorded_id.get("created") or "").strip() or None
            if run_row["status"] == "cancelled":
                if not isinstance(existing, Mapping):
                    raise EngineConflictError(
                        f"Run {run_id} 当前状态为 cancelled 且无待确认回收记录，跳过步骤回收"
                    )
            elif run_row["status"] not in ("running", "paused"):
                raise EngineConflictError(
                    f"Run {run_id} 当前状态为 {run_row['status']}，跳过步骤回收"
                )
            else:
                if sr["status"] != "running":
                    raise EngineConflictError(
                        f"步骤 {step_id!r} 当前状态为 {sr['status']}（已结算），跳过停止"
                    )
                if not sr.get("claim_id") or sr.get("claim_id") != clean_claim:
                    raise EngineConflictError(
                        f"步骤 {step_id!r} 的 claim_id 已变更，跳过过期回收"
                    )

            if isinstance(existing, Mapping):
                entry: Dict[str, Any] = dict(existing)
                entry["attempts"] = int(entry.get("attempts") or 0) + 1
                entry["updated_at"] = now_iso
                if eff_instance and not entry.get("instance_id"):
                    entry["instance_id"] = eff_instance
                if eff_pane and not entry.get("pane_id"):
                    entry["pane_id"] = eff_pane
                if eff_session and not entry.get("session_id"):
                    entry["session_id"] = eff_session
                if eff_created and not entry.get("created"):
                    entry["created"] = eff_created
                if clean_pgid is not None and not entry.get("pgid"):
                    entry["pgid"] = clean_pgid
                is_first = False
            else:
                entry = {
                    "step_id": step_id,
                    "claim_id": clean_claim,
                    "step_type": sr.get("step_type"),
                    "worker_name": sr.get("worker_name"),
                    "instance_id": eff_instance,
                    "pane_id": eff_pane,
                    "session_id": eff_session,
                    "created": eff_created,
                    "pgid": clean_pgid,
                    "spawn_inflight": bool(
                        (self._get_spawn_claim_entry(run_row, step_id, clean_claim) or {}).get("state") == "spawning"
                    ),
                    "kind": clean_kind,
                    "reason": clean_reason,
                    "started_at": now_iso,
                    "updated_at": now_iso,
                    "attempts": 1,
                    "last_stop_error": None,
                }
                is_first = True

            reaping[rkey] = entry
            new_meta_json = json.dumps(meta, ensure_ascii=False, allow_nan=False)
            self.store.update_run_tx(
                conn,
                run_id,
                {"metadata_json": new_meta_json},
                now=now_iso,
            )
            if is_first:
                self.store.append_event_tx(
                    conn,
                    run_id,
                    "step_reap_started",
                    step_id=step_id,
                    payload={
                        "claim_id": clean_claim,
                        "worker_name": sr.get("worker_name"),
                        "instance_id": entry.get("instance_id"),
                        "pane_id": entry.get("pane_id"),
                        "session_id": entry.get("session_id"),
                        "created": entry.get("created"),
                        "kind": entry.get("kind"),
                        "reason": entry["reason"],
                    },
                    now=now_iso,
                )
        return dict(entry)

    def list_overdue_autonomous_agent_steps(self) -> List[Dict[str, Any]]:
        """List overdue running autonomous `agent`/`auto` steps for fenced wall-clock stop confirmation."""
        if not self.store.db_path.exists():
            return []
        now_dt = self._now_dt()
        out: List[Dict[str, Any]] = []
        with self.store.transaction(readonly=True) as conn:
            rows = conn.execute(
                """
                SELECT sr.run_id, sr.step_id, sr.step_type, sr.worker_name, sr.claim_id,
                       sr.started_at, sr.timeout_sec, r.metadata_json, r.workflow_snapshot_json
                FROM step_runs sr
                JOIN runs r ON r.run_id = sr.run_id
                WHERE r.status = 'running'
                  AND sr.status = 'running'
                  AND sr.step_type IN ('auto', 'agent')
                  AND sr.worker_name IS NOT NULL
                  AND sr.claim_id IS NOT NULL
                  AND sr.timeout_sec IS NOT NULL
                  AND sr.timeout_sec > 0
                  AND sr.started_at IS NOT NULL
                """
            ).fetchall()
            for row in rows:
                rd = dict(row)
                mode = self._resolve_stored_execution_mode(rd)
                if mode != "autonomous":
                    continue
                started = _parse_iso(rd.get("started_at"))
                if started is None:
                    continue
                elapsed = (now_dt - started).total_seconds()
                if elapsed <= float(rd["timeout_sec"]):
                    continue
                reaping_entry = self._get_reaping_claim_entry(rd, str(rd["step_id"]), rd.get("claim_id"))
                spawn_entry = self._get_spawn_claim_entry(rd, str(rd["step_id"]), rd.get("claim_id"))
                worker_identity = self._get_worker_identity_entry(rd, str(rd["step_id"]), rd.get("claim_id"))
                spawn_inflight = bool(
                    (spawn_entry and spawn_entry.get("state") in ("pending", "spawning"))
                    or (reaping_entry and reaping_entry.get("spawn_inflight"))
                )
                spawn_stale = bool(
                    spawn_inflight
                    and (
                        spawn_entry is None
                        or self._is_spawn_entry_stale(spawn_entry, now_dt=now_dt)
                    )
                )
                out.append(
                    {
                        "run_id": rd["run_id"],
                        "step_id": rd["step_id"],
                        "step_type": rd["step_type"],
                        "worker_name": rd["worker_name"],
                        "claim_id": rd["claim_id"],
                        "timeout_sec": int(rd["timeout_sec"]),
                        "elapsed_sec": round(elapsed, 2),
                        "reaping": reaping_entry,
                        "worker_identity": worker_identity,
                        "spawn_inflight": spawn_inflight,
                        "spawn_stale": spawn_stale,
                        "execution_mode": mode,
                    }
                )
        return out

    def complete_reaped_step_timeout(
        self,
        run_id: str,
        step_id: str,
        *,
        claim_id: str,
        elapsed_sec: Optional[float] = None,
    ) -> Dict[str, Any]:
        """Finalize a wall-clock timeout AFTER worker stop has been confirmed on a fenced claim."""
        if not self.store.db_path.exists():
            raise EngineError(f"未找到 Run: {run_id}")
        clean_claim = (claim_id or "").strip()
        if not clean_claim:
            raise EngineConflictError(f"步骤 {step_id!r} 超时结算缺少 claim_id")
        now_dt = self._now_dt()
        now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%S.%fZ")

        with self.store.transaction(readonly=False) as conn:
            run_row, spec, step_rows = self._load_run_bundle_tx(conn, run_id)
            if run_row["status"] not in ("running", "paused"):
                raise EngineConflictError(
                    f"Run {run_id} 当前状态为 {run_row['status']}，跳过超时结算"
                )
            if step_id not in spec.step_map():
                raise EngineError(f"步骤 {step_id!r} 不存在于工作流 {spec.id}")
            sr = next(s for s in step_rows if s["step_id"] == step_id)
            if sr["status"] != "running" or sr.get("claim_id") != clean_claim:
                raise EngineConflictError(
                    f"步骤 {step_id!r} 状态或 claim_id 已变更，跳过超时结算"
                )
            prev_worker = sr.get("worker_name")
            prev_type = sr.get("step_type")
            timeout_sec = int(sr.get("timeout_sec") or 0)
            if elapsed_sec is not None:
                eff_elapsed = float(elapsed_sec)
            else:
                started = _parse_iso(sr.get("started_at"))
                eff_elapsed = (now_dt - started).total_seconds() if started is not None else float(timeout_sec)
            if timeout_sec > 0:
                eff_elapsed = max(eff_elapsed, float(timeout_sec))

            self._clear_reaping_claims_tx(conn, run_row, {step_id}, now_iso)
            self._remove_local_exec_claim_tx(conn, run_row, step_id, clean_claim, now_iso)
            info = self._enforce_step_timeout_tx(
                conn, run_row, sr, elapsed=eff_elapsed, cur_iso=now_iso
            )
            run_row, _, _ = self._advance_run_tx(conn, run_id, now_dt=now_dt, now_iso=now_iso)

        self._log(
            f"run={run_id} step={step_id} timeout_enforced "
            f"step_status={info['step_status']} run_status={run_row['status']}"
        )
        return {
            "run_id": run_id,
            "step_id": step_id,
            "step_type": prev_type,
            "worker_name": prev_worker,
            "step_status": info["step_status"],
            "retry_scheduled": bool(info.get("retry_scheduled")),
            "run_status": run_row["status"],
            "error": info.get("error"),
        }

    def list_reaping_shell_steps(self) -> List[Dict[str, Any]]:
        """List fenced shell steps awaiting confirmed process-group termination across running/paused/cancelled runs."""
        if not self.store.db_path.exists():
            return []
        out: List[Dict[str, Any]] = []
        with self.store.transaction(readonly=True) as conn:
            rows = conn.execute(
                """
                SELECT run_id, status AS run_status, metadata_json
                FROM runs
                WHERE status IN ('running', 'paused', 'cancelled')
                  AND metadata_json IS NOT NULL
                  AND metadata_json LIKE '%reaping_claims%'
                """
            ).fetchall()
            for row in rows:
                rd = dict(row)
                for rentry in self._get_reaping_entries_for_steps(rd, None):
                    pgid = rentry.get("pgid")
                    if not (isinstance(pgid, int) and not isinstance(pgid, bool) and pgid > 0):
                        continue
                    sid = str(rentry.get("step_id") or "").strip()
                    cid = str(rentry.get("claim_id") or "").strip()
                    if not sid or not cid:
                        continue
                    out.append(
                        {
                            "run_id": str(rd["run_id"]),
                            "run_status": str(rd["run_status"]),
                            "step_id": sid,
                            "claim_id": cid,
                            "pgid": int(pgid),
                            "kind": str(rentry.get("kind") or "timeout"),
                            "reason": str(rentry.get("reason") or "Shell 进程组清理中"),
                        }
                    )
        return out

    def record_step_reap_stop_error(
        self,
        run_id: str,
        step_id: str,
        *,
        claim_id: str,
        error: str,
    ) -> Optional[Dict[str, Any]]:
        """Persist a stop failure on an active reaping claim without releasing the claim."""
        if not self.store.db_path.exists():
            return None
        clean_claim = (claim_id or "").strip()
        if not clean_claim:
            return None
        now_iso = self._now_iso()
        err_msg = (error or "").strip() or "stop worker failed"

        with self.store.transaction(readonly=False) as conn:
            run_row, _, step_rows = self._load_run_bundle_tx(conn, run_id)
            sr = next((s for s in step_rows if s["step_id"] == step_id), None)
            if sr is None:
                return None
            if run_row["status"] != "cancelled" and (
                sr["status"] != "running" or sr.get("claim_id") != clean_claim
            ):
                return None
            meta = _parse_json_or_empty(run_row.get("metadata_json"))
            if not isinstance(meta, dict):
                return None
            reaping = meta.get("reaping_claims")
            if not isinstance(reaping, dict):
                return None
            rkey = self._reaping_claim_key(step_id, clean_claim)
            existing = reaping.get(rkey)
            if not isinstance(existing, Mapping):
                return None
            entry = dict(existing)
            entry["last_stop_error"] = err_msg[:500]
            entry["updated_at"] = now_iso
            reaping[rkey] = entry
            new_meta_json = json.dumps(meta, ensure_ascii=False, allow_nan=False)
            self.store.update_run_tx(
                conn,
                run_id,
                {"metadata_json": new_meta_json},
                now=now_iso,
            )
            self.store.append_event_tx(
                conn,
                run_id,
                "step_reap_stop_failed",
                step_id=step_id,
                payload={
                    "claim_id": clean_claim,
                    "worker_name": entry.get("worker_name") or sr.get("worker_name"),
                    "attempts": entry.get("attempts", 1),
                    "error": entry["last_stop_error"],
                },
                now=now_iso,
            )
        self._log(
            f"run={run_id} step={step_id} reap_stop_failed claim={clean_claim} "
            f"attempts={entry.get('attempts', 1)} error={entry['last_stop_error']}"
        )
        return entry

    def confirm_cancelled_worker_stopped(
        self,
        run_id: str,
        step_id: str,
        *,
        claim_id: str,
    ) -> bool:
        """Clear a single reaping_claims entry on a cancelled Run once worker stop is confirmed.

        Refuses to clear while the claim's `collie spawn` is still actively in-flight (`spawn_inflight`)
        so an early `unknown worker` response can never race ahead of a live spawn.
        """
        if not self.store.db_path.exists():
            return False
        clean_claim = (claim_id or "").strip()
        if not clean_claim:
            return False
        now_dt = self._now_dt()
        now_iso = now_dt.strftime("%Y-%m-%dT%H:%M:%S.%fZ")
        removed_worker: Optional[str] = None
        with self.store.transaction(readonly=False) as conn:
            run_row, _, _ = self._load_run_bundle_tx(conn, run_id)
            if run_row["status"] != "cancelled":
                return False
            meta = _parse_json_or_empty(run_row.get("metadata_json"))
            if not isinstance(meta, dict):
                return False
            reaping = meta.get("reaping_claims")
            if not isinstance(reaping, dict):
                return False
            rkey = self._reaping_claim_key(step_id, clean_claim)
            existing = reaping.get(rkey)
            if not isinstance(existing, Mapping):
                return False
            spawn_entry = self._get_spawn_claim_entry(run_row, step_id, clean_claim)
            if spawn_entry is not None and spawn_entry.get("state") in ("pending", "spawning"):
                if not self._is_spawn_entry_stale(spawn_entry, now_dt=now_dt):
                    return False
                spawns = meta.get("spawn_claims")
                if isinstance(spawns, dict):
                    spawns.pop(rkey, None)
                    if not spawns:
                        meta.pop("spawn_claims", None)
            elif existing.get("spawn_inflight"):
                # Still marked spawn_inflight without a cleared finish_agent_spawn
                if not self._is_spawn_entry_stale(existing, now_dt=now_dt):
                    return False
            reaping.pop(rkey, None)
            removed_worker = str(existing.get("worker_name") or "").strip() or None
            if not reaping:
                meta.pop("reaping_claims", None)
            identities = meta.get("worker_identities")
            if isinstance(identities, dict) and rkey in identities:
                identities.pop(rkey, None)
                if not identities:
                    meta.pop("worker_identities", None)
            new_meta_json = json.dumps(meta, ensure_ascii=False, allow_nan=False)
            self.store.update_run_tx(
                conn,
                run_id,
                {"metadata_json": new_meta_json},
                now=now_iso,
            )
            self.store.append_event_tx(
                conn,
                run_id,
                "step_reap_confirmed",
                step_id=step_id,
                payload={
                    "claim_id": clean_claim,
                    "worker_name": removed_worker,
                    "run_status": "cancelled",
                },
                now=now_iso,
            )
        self._log(
            f"run={run_id} step={step_id} cancelled_worker_stop_confirmed "
            f"claim={clean_claim} worker={removed_worker}"
        )
        return True

    def list_running_agent_steps_for_reap(self, *, min_age_sec: float = 15.0) -> List[Dict[str, Any]]:
        """List running `agent`/`auto` steps older than `min_age_sec` (or actively reaping) for reaping."""
        if not self.store.db_path.exists():
            return []
        now_dt = self._now_dt()
        default_stall = (
            int(self.config.default_stall_timeout_sec)
            if self.config.default_stall_timeout_sec and int(self.config.default_stall_timeout_sec) > 0
            else None
        )
        out: List[Dict[str, Any]] = []
        with self.store.transaction(readonly=True) as conn:
            rows = conn.execute(
                """
                SELECT sr.run_id, sr.step_id, sr.step_type, sr.worker_name, sr.claim_id,
                       sr.started_at, sr.attempt, sr.generation, sr.artifact_path,
                       r.status AS run_status, r.metadata_json, r.workflow_snapshot_json
                FROM step_runs sr
                JOIN runs r ON r.run_id = sr.run_id
                WHERE r.status IN ('running', 'paused')
                  AND sr.status = 'running'
                  AND sr.step_type IN ('auto', 'agent')
                  AND sr.worker_name IS NOT NULL
                  AND sr.started_at IS NOT NULL
                """
            ).fetchall()
            for row in rows:
                rd = dict(row)
                started = _parse_iso(rd.get("started_at"))
                if started is None:
                    continue
                reaping_entry = self._get_reaping_claim_entry(rd, str(rd["step_id"]), rd.get("claim_id"))
                if rd.get("run_status") == "paused" and reaping_entry is None:
                    continue
                age = (now_dt - started).total_seconds()
                if reaping_entry is None and age < float(min_age_sec):
                    continue
                mode = self._resolve_stored_execution_mode(rd)
                stall_timeout_sec = default_stall
                snap = _parse_json_or_empty(rd.get("workflow_snapshot_json"))
                if isinstance(snap, Mapping) and isinstance(snap.get("steps"), list):
                    for sitem in snap["steps"]:
                        if isinstance(sitem, Mapping) and str(sitem.get("id") or "") == rd["step_id"]:
                            if "stall_timeout_sec" in sitem:
                                raw_st = sitem.get("stall_timeout_sec")
                                if raw_st is None:
                                    stall_timeout_sec = None
                                elif isinstance(raw_st, int) and not isinstance(raw_st, bool):
                                    stall_timeout_sec = raw_st if raw_st > 0 else None
                            break
                spawn_entry = self._get_spawn_claim_entry(rd, str(rd["step_id"]), rd.get("claim_id"))
                worker_identity = self._get_worker_identity_entry(rd, str(rd["step_id"]), rd.get("claim_id"))
                spawn_inflight = bool(
                    (spawn_entry and spawn_entry.get("state") in ("pending", "spawning"))
                    or (reaping_entry and reaping_entry.get("spawn_inflight"))
                )
                spawn_stale = bool(
                    spawn_inflight
                    and (
                        (spawn_entry is not None and self._is_spawn_entry_stale(spawn_entry, now_dt=now_dt))
                        or (
                            spawn_entry is None
                            and reaping_entry is not None
                            and self._is_spawn_entry_stale(reaping_entry, now_dt=now_dt)
                        )
                    )
                )
                out.append(
                    {
                        "run_id": rd["run_id"],
                        "step_id": rd["step_id"],
                        "step_type": rd["step_type"],
                        "worker_name": rd["worker_name"],
                        "claim_id": rd["claim_id"],
                        "attempt": int(rd["attempt"] or 0),
                        "generation": int(rd["generation"] or 0),
                        "artifact_path": str(rd.get("artifact_path") or ""),
                        "stall_timeout_sec": stall_timeout_sec,
                        "reaping": reaping_entry,
                        "worker_identity": worker_identity,
                        "spawn_inflight": spawn_inflight,
                        "spawn_stale": spawn_stale,
                        "age_sec": round(age, 1),
                        "run_status": rd.get("run_status") or "running",
                        "execution_mode": mode,
                        "topic": self._resolve_run_topic(rd),
                    }
                )

            # Also include unconfirmed reaping_claims on cancelled runs so Dispatcher confirms worker exit
            # and unblocks future reopen safely.
            cancelled_rows = conn.execute(
                """
                SELECT run_id, status AS run_status, metadata_json, workflow_snapshot_json
                FROM runs
                WHERE status = 'cancelled'
                  AND metadata_json IS NOT NULL
                  AND metadata_json LIKE '%reaping_claims%'
                """
            ).fetchall()
            for crow in cancelled_rows:
                crd = dict(crow)
                entries = self._get_reaping_entries_for_steps(crd, None)
                if not entries:
                    continue
                mode = self._resolve_stored_execution_mode(crd)
                topic = self._resolve_run_topic(crd)
                for rentry in entries:
                    sid = str(rentry.get("step_id") or "").strip()
                    cid = str(rentry.get("claim_id") or "").strip()
                    wname = str(rentry.get("worker_name") or "").strip()
                    if not sid or not cid or not wname:
                        continue
                    spawn_entry = self._get_spawn_claim_entry(crd, sid, cid)
                    worker_identity = self._get_worker_identity_entry(crd, sid, cid)
                    spawn_inflight = bool(
                        (spawn_entry and spawn_entry.get("state") in ("pending", "spawning"))
                        or rentry.get("spawn_inflight")
                    )
                    spawn_stale = bool(
                        spawn_inflight
                        and (
                            (spawn_entry is not None and self._is_spawn_entry_stale(spawn_entry, now_dt=now_dt))
                            or (spawn_entry is None and self._is_spawn_entry_stale(rentry, now_dt=now_dt))
                        )
                    )
                    out.append(
                        {
                            "run_id": crd["run_id"],
                            "step_id": sid,
                            "step_type": "agent",
                            "worker_name": wname,
                            "claim_id": cid,
                            "attempt": 0,
                            "generation": 0,
                            "artifact_path": "",
                            "stall_timeout_sec": None,
                            "reaping": dict(rentry),
                            "worker_identity": worker_identity,
                            "spawn_inflight": spawn_inflight,
                            "spawn_stale": spawn_stale,
                            "age_sec": float(min_age_sec),
                            "run_status": "cancelled",
                            "execution_mode": mode,
                            "topic": topic,
                        }
                    )
        return out

    def get_max_event_id(self) -> int:
        """Return the current maximum `run_events.event_id` (0 if DB/table is empty)."""
        if not self.store.db_path.exists():
            return 0
        try:
            with self.store.transaction(readonly=True) as conn:
                row = conn.execute("SELECT COALESCE(MAX(event_id), 0) AS max_id FROM run_events").fetchone()
                return int(row["max_id"]) if row is not None else 0
        except sqlite3.Error:
            return 0

    def list_boundary_events_since(
        self, after_event_id: int, *, limit: int = 200
    ) -> Tuple[List[Dict[str, Any]], int]:
        """Return autonomous boundary transition events strictly after `after_event_id` plus snapshot max id.

        Only actual transition events (`gate_waiting`, `step_failed_terminal`, `run_completed`)
        committed after `after_event_id` are returned, so historical terminal runs in `state.db`
        can NEVER replay webhooks across daemon restarts.
        """
        if not self.store.db_path.exists():
            return [], int(after_event_id)
        with self.store.transaction(readonly=True) as conn:
            max_row = conn.execute("SELECT COALESCE(MAX(event_id), 0) AS max_id FROM run_events").fetchone()
            snapshot_max = int(max_row["max_id"]) if max_row is not None else int(after_event_id)
            if snapshot_max <= after_event_id:
                return [], snapshot_max
            rows = conn.execute(
                """
                SELECT ev.event_id, ev.run_id, ev.step_id, ev.event_type, ev.payload_json, ev.created_at,
                       r.status AS run_status, r.metadata_json, r.workflow_snapshot_json, r.finished_at
                FROM run_events ev
                JOIN runs r ON r.run_id = ev.run_id
                WHERE ev.event_id > ?
                  AND ev.event_id <= ?
                  AND ev.event_type IN ('gate_waiting', 'step_failed_terminal', 'run_completed')
                ORDER BY ev.event_id ASC
                LIMIT ?
                """,
                (int(after_event_id), snapshot_max, max(1, min(limit, 500))),
            ).fetchall()
            out: List[Dict[str, Any]] = []
            for row in rows:
                rd = dict(row)
                mode = self._resolve_stored_execution_mode(rd)
                if mode != "autonomous":
                    continue
                out.append(
                    {
                        "event_id": int(rd["event_id"]),
                        "run_id": str(rd["run_id"]),
                        "step_id": rd.get("step_id"),
                        "event_type": str(rd["event_type"]),
                        "payload": _parse_json_or_empty(rd.get("payload_json")),
                        "run_status": str(rd["run_status"]),
                        "execution_mode": mode,
                        "topic": self._resolve_run_topic(rd),
                        "finished_at": rd.get("finished_at"),
                    }
                )
            # If capped by limit, advance only to last returned event_id; otherwise advance to snapshot_max
            next_cursor = int(rows[-1]["event_id"]) if len(rows) >= limit else snapshot_max
            return out, next_cursor

    def has_router_notified(self, run_id: str, notify_key: str) -> bool:
        if not self.store.db_path.exists():
            return False
        with self.store.transaction(readonly=True) as conn:
            rows = conn.execute(
                "SELECT payload_json FROM run_events WHERE run_id = ? AND event_type = 'router_notified'",
                (run_id,),
            ).fetchall()
            for row in rows:
                payload = _parse_json_or_empty(row["payload_json"])
                if isinstance(payload, Mapping) and payload.get("notify_key") == notify_key:
                    return True
        return False

    def record_router_notified(
        self,
        run_id: str,
        notify_key: str,
        *,
        action: str,
        step_id: Optional[str] = None,
        dispatched: bool = False,
        skipped: bool = False,
        reason: Optional[str] = None,
        suppressed_by_steps: Optional[List[str]] = None,
    ) -> None:
        if not self.store.db_path.exists():
            return
        payload: Dict[str, Any] = {
            "notify_key": notify_key,
            "action": action,
            "dispatched": dispatched,
        }
        if skipped:
            payload["skipped"] = True
        if reason:
            payload["reason"] = reason
        if suppressed_by_steps:
            payload["suppressed_by_steps"] = list(suppressed_by_steps)
        self.store.append_event(
            run_id,
            "router_notified",
            step_id=step_id,
            payload=payload,
            now=self._now_iso(),
        )
        if skipped and reason == "suppress_router_wake":
            steps_label = ",".join(suppressed_by_steps or ([step_id] if step_id else [])) or "-"
            self._log(
                f"run={run_id} hook={action} skipped reason={reason} steps={steps_label}"
            )

    def record_router_notify_failed(
        self,
        run_id: str,
        notify_key: str,
        *,
        action: str,
        step_id: Optional[str] = None,
        attempts: int = 1,
        status: Optional[int] = None,
        error: Optional[str] = None,
        permanent: bool = False,
    ) -> None:
        if not self.store.db_path.exists():
            return
        payload: Dict[str, Any] = {
            "notify_key": notify_key,
            "action": action,
            "attempts": int(attempts),
            "permanent": bool(permanent),
        }
        if status is not None:
            payload["status"] = int(status)
        if error:
            payload["error"] = str(error)[:400]
        try:
            self.store.append_event(
                run_id,
                "router_notify_failed",
                step_id=step_id,
                payload=payload,
                now=self._now_iso(),
            )
            self._log(
                f"run={run_id} hook={action} notify_failed attempts={attempts} "
                f"status={status} permanent={permanent} error={(error or '')[:200]}"
            )
        except Exception:
            pass

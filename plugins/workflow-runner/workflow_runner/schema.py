"""Declarative YAML workflow schema, DAG validation, static reference checks, and input coercion."""

from __future__ import annotations

import ipaddress
import json
import math
import re
import urllib.parse
from collections import deque
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any, Dict, List, Mapping, Optional, Sequence, Set, Tuple

import yaml

from .engines import FALLBACK_WORKER_KINDS, get_valid_worker_kinds, is_valid_worker_kind
from .expressions import (
    ExpressionError,
    extract_strict_gate_choice_requirements,
    extract_template_refs,
    extract_when_info,
)


MUTATING_HTTP_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})
_SHELL_TEMPLATE_BLOCK_RE = re.compile(r"\{\{(.*?)\}\}", re.DOTALL)
_SHELL_QUOTE_FILTER_RE = re.compile(r"\|\s*shell_quote\b")


def _is_static_loopback_http_url(url: str) -> Optional[bool]:
    """Classify a static HTTP(S) URL host as loopback (True), non-loopback (False), or dynamic/invalid (None)."""
    raw = (url or "").strip()
    if not raw or "{{" in raw or "}}" in raw:
        return None
    parsed = urllib.parse.urlsplit(raw)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        return None
    host = (parsed.hostname or "").strip().lower().strip("[]")
    if not host:
        return None
    if host == "localhost":
        return True
    try:
        ip_obj = ipaddress.ip_address(host)
        unwrapped = ip_obj.ipv4_mapped if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped else ip_obj
        return bool(unwrapped.is_loopback)
    except ValueError:
        return False


def find_unquoted_shell_command_templates(command: str) -> List[str]:
    """Return `{{ ... }}` expressions inside `shell.command` that omit the `| shell_quote` filter."""
    unquoted: List[str] = []
    for m in _SHELL_TEMPLATE_BLOCK_RE.finditer(command or ""):
        inner = m.group(1).strip()
        if not inner:
            continue
        if not _SHELL_QUOTE_FILTER_RE.search(inner):
            unquoted.append(m.group(0).strip())
    return unquoted


def collect_workflow_warnings(spec: "WorkflowSpec") -> List[str]:
    """Collect non-blocking static safety/maintainability warnings for a validated WorkflowSpec."""
    warnings: List[str] = []
    for st in spec.steps:
        if st.type == "shell" and st.command:
            unquoted = find_unquoted_shell_command_templates(st.command)
            if unquoted:
                preview = ", ".join(unquoted[:3]) + (" ..." if len(unquoted) > 3 else "")
                warnings.append(
                    f"Shell 步骤 {st.id!r} 的 command 包含未加 `| shell_quote` 过滤器的模板插值 ({preview})，"
                    "存在命令注入风险；建议改用 `| shell_quote` 或 `argv` 列表形式。"
                )
    return warnings


class WorkflowValidationError(ValueError):
    """Raised when a workflow YAML definition fails schema, DAG, or reference checks."""

    def __init__(self, message_or_errors: Any):
        if isinstance(message_or_errors, (list, tuple)):
            errs = [str(e) for e in message_or_errors if str(e).strip()]
            if not errs:
                errs = ["工作流校验失败"]
            self.errors: List[str] = errs
            super().__init__("; ".join(errs))
        else:
            msg = str(message_or_errors)
            self.errors = [msg]
            super().__init__(msg)


class InputValidationError(ValueError):
    """Raised when runtime inputs fail workflow input schema checks."""


ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
RUN_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
VALID_INPUT_TYPES = ("string", "integer", "number", "boolean")
_INPUT_TYPE_ALIASES = {
    "str": "string",
    "string": "string",
    "int": "integer",
    "integer": "integer",
    "float": "number",
    "number": "number",
    "bool": "boolean",
    "boolean": "boolean",
}
VALID_STEP_TYPES = ("auto", "agent", "shell", "http", "gate")
VALID_WORKFLOW_STATUSES = ("active", "archived", "draft")
VALID_EXECUTION_MODES = ("autonomous", "router_managed")
VALID_HTTP_METHODS = ("GET", "POST", "PUT")
VALID_SAFETY_LEVELS = ("read_only", "local_write", "prod_write", "external_send")
HIGH_RISK_SAFETY_LEVELS = frozenset({"prod_write", "external_send"})
VALID_WORKER_KINDS = FALLBACK_WORKER_KINDS
VALID_EFFORTS = ("low", "medium", "high")
VALID_RUN_STATUSES = ("running", "waiting_gate", "paused", "completed", "failed", "cancelled")
COORD_ABS_LIMIT = 50000
DEFAULT_SHELL_TIMEOUT_SEC = 120
DEFAULT_HTTP_TIMEOUT_SEC = 30
DEFAULT_AGENT_STALL_TIMEOUT_SEC = 900
LEGACY_ROUTER_MANAGED_DEFAULT_TIMEOUT_SEC = 900
MAX_REOPEN_LOOPS = 5


def is_agent_step_type(step_type: str) -> bool:
    return step_type in ("auto", "agent")


def is_executable_step_type(step_type: str) -> bool:
    return step_type in ("auto", "agent", "shell", "http")


_ALLOWED_ROOT_YAML_KEYS = frozenset(
    {
        "id",
        "name",
        "version",
        "status",
        "execution_mode",
        "description",
        "tags",
        "defaults",
        "inputs",
        "steps",
    }
)
_ALLOWED_ROOT_DICT_EXTRA_KEYS = frozenset({"topo_order", "source_path"})
_ALLOWED_DEFAULTS_KEYS = frozenset(
    {
        "worker_kind",
        "effort",
        "timeout_sec",
        "stall_timeout_sec",
        "max_retries",
        "model",
        "cwd",
        "machine",
    }
)
_ALLOWED_INPUT_YAML_KEYS = frozenset({"type", "required", "default", "enum", "description"})
_ALLOWED_INPUT_DICT_EXTRA_KEYS = frozenset({"name"})
_ALLOWED_STEP_KEYS = frozenset(
    {
        "id",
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
        "gate_prompt",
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
        "x",
        "y",
    }
)
_ALLOWED_REOPEN_ON_KEYS = frozenset({"when", "target", "max_loops"})
_ALLOWED_GATE_OPTION_KEYS = frozenset({"label", "description", "value"})
_ALLOWED_REQUIRED_GATE_KEYS = frozenset({"gate", "choice", "choices"})


def _check_unknown_keys(
    mapping: Mapping[Any, Any],
    allowed: Set[str] | frozenset[str],
    context_label: str,
    errors: List[str],
) -> None:
    unknown = sorted(str(k) for k in mapping.keys() if k not in allowed)
    if unknown:
        errors.append(
            f"{context_label}包含未知字段: {', '.join(repr(k) for k in unknown)}"
            f"（允许字段: {', '.join(sorted(allowed))}）"
        )


def _parse_optional_str(raw: Any, field_label: str, errors: List[str]) -> Optional[str]:
    if raw is None:
        return None
    if not isinstance(raw, str):
        errors.append(f"{field_label} 必须为字符串")
        return None
    val = raw.strip()
    return val or None


def _format_yaml_error(exc: yaml.YAMLError, source: Optional[str] = None) -> str:
    prefix = f"解析 YAML 失败 ({source}" if source else "解析 YAML 失败 ("
    if isinstance(exc, yaml.MarkedYAMLError):
        mark = exc.problem_mark or exc.context_mark
        problem = str(exc.problem or exc.context or exc).strip()
        if mark is not None:
            line = int(mark.line) + 1
            col = int(mark.column) + 1
            if source:
                return f"解析 YAML 失败 ({source}, line {line}, col {col}): {problem}"
            return f"解析 YAML 失败 (line {line}, col {col}): {problem}"
        return f"{prefix}): {problem}" if source else f"解析 YAML 失败: {problem}"
    return f"{prefix}): {exc}" if source else f"解析 YAML 失败: {exc}"


def _parse_step_coord(raw: Any, axis: str, step_id: str, errors: List[str]) -> Optional[int | float]:
    if raw is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        errors.append(f"步骤 {step_id!r} 的坐标 {axis} 必须为有限数字")
        return None
    fval = float(raw)
    if not math.isfinite(fval):
        errors.append(f"步骤 {step_id!r} 的坐标 {axis} 必须为有限数字，不能为 NaN/Inf")
        return None
    if abs(fval) > COORD_ABS_LIMIT:
        errors.append(
            f"步骤 {step_id!r} 的坐标 {axis} 超出允许范围 [-{COORD_ABS_LIMIT}, {COORD_ABS_LIMIT}]"
        )
        return None
    if isinstance(raw, int) or fval.is_integer():
        return int(fval)
    return round(fval, 2)


def validate_run_id(run_id: str) -> str:
    """Validate run_id format and prevent path traversal."""
    if not isinstance(run_id, str):
        raise ValueError("run_id 必须为字符串")
    rid = run_id.strip()
    if not rid or not RUN_ID_RE.fullmatch(rid) or ".." in rid or "/" in rid or "\\" in rid:
        raise ValueError(
            f"run_id 非法: {run_id!r}（仅允许字母、数字、点、下划线和连字符，且不能包含 '..'）"
        )
    return rid


class _StrictSafeLoader(yaml.SafeLoader):
    """YAML SafeLoader that rejects duplicate mapping keys."""


def _construct_strict_mapping(loader: yaml.SafeLoader, node: yaml.MappingNode, deep: bool = False) -> Dict[Any, Any]:
    mapping: Dict[Any, Any] = {}
    for key_node, value_node in node.value:
        key = loader.construct_object(key_node, deep=deep)
        if key in mapping:
            raise yaml.constructor.ConstructorError(
                "while constructing a mapping",
                node.start_mark,
                f"YAML 存在重复键: {key!r}",
                key_node.start_mark,
            )
        mapping[key] = loader.construct_object(value_node, deep=deep)
    return mapping


_StrictSafeLoader.add_constructor(
    yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG,
    _construct_strict_mapping,
)


def _strict_yaml_load(raw_text: str) -> Any:
    return yaml.load(raw_text, Loader=_StrictSafeLoader)


@dataclass(frozen=True)
class InputSpec:
    name: str
    type: str = "string"
    required: bool = False
    default: Any = None
    has_default: bool = False
    enum: Optional[List[Any]] = None
    description: str = ""

    def to_dict(self) -> Dict[str, Any]:
        data: Dict[str, Any] = {
            "name": self.name,
            "type": self.type,
            "required": self.required,
            "description": self.description,
        }
        if self.has_default:
            data["default"] = self.default
        if self.enum is not None:
            data["enum"] = list(self.enum)
        return data


@dataclass(frozen=True)
class GateOption:
    label: str
    description: str = ""
    value: Optional[str] = None

    def to_dict(self) -> Dict[str, str]:
        out: Dict[str, str] = {"label": self.label, "description": self.description}
        if self.value is not None:
            out["value"] = self.value
        return out


@dataclass(frozen=True)
class ReopenOnSpec:
    when: str
    target: str
    max_loops: int = 1

    def to_dict(self) -> Dict[str, Any]:
        return {
            "when": self.when,
            "target": self.target,
            "max_loops": self.max_loops,
        }


@dataclass(frozen=True)
class RequiredGateSpec:
    gate: str
    choices: Tuple[str, ...]

    def to_dict(self) -> Dict[str, Any]:
        if len(self.choices) == 1:
            return {"gate": self.gate, "choice": self.choices[0]}
        return {"gate": self.gate, "choices": list(self.choices)}


@dataclass(frozen=True)
class StepSpec:
    id: str
    title: str
    type: str = "auto"
    needs: Tuple[str, ...] = ()
    when: Optional[str] = None
    safety: str = "read_only"
    worker_kind: str = "claude"
    effort: str = "high"
    model: Optional[str] = None
    cwd: Optional[str] = None
    machine: Optional[str] = None
    skills: Tuple[str, ...] = ()
    timeout_sec: Optional[int] = None
    stall_timeout_sec: Optional[int] = None
    max_retries: int = 0
    prompt: str = ""
    options: Tuple[GateOption, ...] = ()
    output_schema: Optional[Dict[str, Any]] = None
    x: Optional[int | float] = None
    y: Optional[int | float] = None
    argv: Optional[Tuple[str, ...]] = None
    command: Optional[str] = None
    parse_json: Optional[bool] = None
    allow_exit_codes: Tuple[int, ...] = (0,)
    method: Optional[str] = None
    url: Optional[str] = None
    headers: Optional[Dict[str, str]] = None
    body: Any = None
    expect_status: Tuple[int, ...] = (200,)
    reopen_on: Optional[ReopenOnSpec] = None
    allow_auto_write: bool = False
    required_gate: Optional[RequiredGateSpec] = None
    timeout_sec_explicit: bool = False
    stall_timeout_sec_explicit: bool = False
    step_timeout_sec_declared: bool = False
    step_timeout_sec_declared_zero: bool = False
    step_stall_timeout_sec_declared: bool = False
    step_stall_timeout_sec_declared_zero: bool = False

    def _to_dict_impl(
        self,
        *,
        for_edit: bool,
        workflow_defaults: Optional[Mapping[str, Any]] = None,
    ) -> Dict[str, Any]:
        defs = workflow_defaults if isinstance(workflow_defaults, Mapping) else {}
        data: Dict[str, Any] = {
            "id": self.id,
            "title": self.title,
            "type": self.type,
            "needs": list(self.needs),
            "when": self.when,
            "safety": self.safety,
            "worker_kind": self.worker_kind,
            "effort": self.effort,
            "skills": list(self.skills),
            "max_retries": self.max_retries,
            "prompt": self.prompt,
        }
        if not for_edit:
            data["timeout_sec"] = self.timeout_sec
            data["stall_timeout_sec"] = self.stall_timeout_sec
        else:
            if is_agent_step_type(self.type):
                if self.step_timeout_sec_declared:
                    data["timeout_sec"] = 0 if self.timeout_sec is None else self.timeout_sec
                if self.step_stall_timeout_sec_declared:
                    data["stall_timeout_sec"] = 0 if self.stall_timeout_sec is None else self.stall_timeout_sec
            else:
                data["timeout_sec"] = self.timeout_sec
        if self.allow_auto_write:
            data["allow_auto_write"] = True
        if self.required_gate is not None:
            data["required_gate"] = self.required_gate.to_dict()
        if self.model:
            data["model"] = self.model
        elif is_agent_step_type(self.type) and defs.get("model") is not None:
            data["model"] = None
        if self.cwd:
            data["cwd"] = self.cwd
        elif (is_agent_step_type(self.type) or self.type == "shell") and defs.get("cwd") is not None:
            data["cwd"] = None
        if self.machine:
            data["machine"] = self.machine
        elif is_agent_step_type(self.type) and defs.get("machine") is not None:
            data["machine"] = None
        if self.type == "shell":
            if self.argv is not None:
                data["argv"] = list(self.argv)
            if self.command is not None:
                data["command"] = self.command
            data["parse_json"] = bool(self.parse_json) if self.parse_json is not None else False
            data["allow_exit_codes"] = list(self.allow_exit_codes)
        elif self.type == "http":
            if self.method is not None:
                data["method"] = self.method
            if self.url is not None:
                data["url"] = self.url
            if self.headers is not None:
                data["headers"] = dict(self.headers)
            if self.body is not None:
                data["body"] = self.body
            data["expect_status"] = list(self.expect_status)
            data["parse_json"] = True if self.parse_json is None else bool(self.parse_json)
        if self.options:
            data["options"] = [opt.to_dict() for opt in self.options]
        if self.output_schema is not None:
            data["output_schema"] = self.output_schema
        if self.reopen_on is not None:
            data["reopen_on"] = self.reopen_on.to_dict()
        if self.x is not None and self.y is not None:
            data["x"] = self.x
            data["y"] = self.y
        return data

    def to_dict(self, *, workflow_defaults: Optional[Mapping[str, Any]] = None) -> Dict[str, Any]:
        """Serialize resolved step spec (used for runtime snapshots and inspection)."""
        return self._to_dict_impl(for_edit=False, workflow_defaults=workflow_defaults)

    def to_edit_dict(self, *, workflow_defaults: Optional[Mapping[str, Any]] = None) -> Dict[str, Any]:
        """Serialize authoring/DAG editing step spec preserving explicit vs inherited overrides."""
        return self._to_dict_impl(for_edit=True, workflow_defaults=workflow_defaults)


@dataclass(frozen=True)
class WorkflowSpec:
    id: str
    name: str
    version: str
    description: str
    inputs: Dict[str, InputSpec]
    steps: Tuple[StepSpec, ...]
    topo_order: Tuple[str, ...]
    tags: Tuple[str, ...] = ()
    source_path: Optional[str] = None
    status: str = "active"
    execution_mode: str = "autonomous"
    defaults: Optional[Dict[str, Any]] = None

    def step_map(self) -> Dict[str, StepSpec]:
        return {step.id: step for step in self.steps}

    def ancestors_of(self, step_id: str) -> Set[str]:
        """Return all strict upstream ancestor step IDs of `step_id`."""
        smap = self.step_map()
        if step_id not in smap:
            raise WorkflowValidationError(f"未知步骤 ID: {step_id}")
        anc: Set[str] = set()
        queue = deque(smap[step_id].needs)
        while queue:
            cur = queue.popleft()
            if cur in anc:
                continue
            anc.add(cur)
            for dep in smap[cur].needs:
                if dep not in anc:
                    queue.append(dep)
        return anc

    def downstream_closure(self, step_id: str) -> List[str]:
        """Return `step_id` and all transitive downstream step IDs in topo order."""
        children: Dict[str, List[str]] = {s.id: [] for s in self.steps}
        for s in self.steps:
            for dep in s.needs:
                children[dep].append(s.id)
        if step_id not in children:
            raise WorkflowValidationError(f"未知步骤 ID: {step_id}")

        visited = set()
        queue = deque([step_id])
        while queue:
            cur = queue.popleft()
            if cur in visited:
                continue
            visited.add(cur)
            for nxt in children[cur]:
                if nxt not in visited:
                    queue.append(nxt)
        return [sid for sid in self.topo_order if sid in visited]

    def _to_dict_impl(self, *, for_edit: bool) -> Dict[str, Any]:
        out: Dict[str, Any] = {
            "id": self.id,
            "name": self.name,
            "version": self.version,
            "status": self.status,
            "execution_mode": self.execution_mode,
            "description": self.description,
            "tags": list(self.tags),
            "inputs": {k: v.to_dict() for k, v in self.inputs.items()},
            "steps": [
                s.to_edit_dict(workflow_defaults=self.defaults)
                if for_edit
                else s.to_dict(workflow_defaults=self.defaults)
                for s in self.steps
            ],
            "topo_order": list(self.topo_order),
            "source_path": self.source_path,
        }
        if self.defaults:
            out["defaults"] = dict(self.defaults)
        return out

    def to_dict(self) -> Dict[str, Any]:
        """Serialize resolved workflow spec (preserves resolved timeouts for run snapshots)."""
        return self._to_dict_impl(for_edit=False)

    def to_edit_dict(self) -> Dict[str, Any]:
        """Serialize authoring/DAG editing model preserving `defaults` and step-declared timeouts."""
        return self._to_dict_impl(for_edit=True)


def resolve_agent_timeout_sec(
    *,
    timeout_sec: Optional[int],
    timeout_sec_explicit: bool,
    execution_mode: str,
    default_timeout_sec: Optional[int] = None,
) -> Optional[int]:
    """Resolve effective wall-clock timeout for an agent/auto step under `execution_mode`."""
    if timeout_sec_explicit:
        return timeout_sec if (timeout_sec is not None and timeout_sec > 0) else None
    if default_timeout_sec is not None and int(default_timeout_sec) > 0:
        return int(default_timeout_sec)
    if execution_mode == "router_managed":
        return LEGACY_ROUTER_MANAGED_DEFAULT_TIMEOUT_SEC
    return None


def with_effective_execution_mode(
    spec: WorkflowSpec,
    execution_mode: str,
    *,
    default_timeout_sec: Optional[int] = None,
) -> WorkflowSpec:
    """Return a WorkflowSpec with agent step `timeout_sec` resolved for the run's effective execution_mode."""
    new_steps: List[StepSpec] = []
    changed = False
    for st in spec.steps:
        if is_agent_step_type(st.type):
            eff_to = resolve_agent_timeout_sec(
                timeout_sec=st.timeout_sec,
                timeout_sec_explicit=st.timeout_sec_explicit,
                execution_mode=execution_mode,
                default_timeout_sec=default_timeout_sec,
            )
            if eff_to != st.timeout_sec:
                changed = True
                st = replace(st, timeout_sec=eff_to)
        new_steps.append(st)
    if not changed and spec.execution_mode == execution_mode:
        return spec
    return replace(spec, execution_mode=execution_mode, steps=tuple(new_steps))


def _coerce_value(name: str, raw: Any, target_type: str) -> Any:
    if target_type == "string":
        if isinstance(raw, (dict, list)):
            raise InputValidationError(f"入参 {name!r} 必须为字符串，不能是复合对象")
        return str(raw)
    if target_type == "integer":
        if isinstance(raw, bool):
            raise InputValidationError(f"入参 {name!r} 必须为整数，收到布尔值")
        if isinstance(raw, int):
            return raw
        if isinstance(raw, float):
            if not math.isfinite(raw) or not raw.is_integer():
                raise InputValidationError(f"入参 {name!r} 必须为有限整数: {raw!r}")
            return int(raw)
        if isinstance(raw, str):
            s = raw.strip()
            try:
                return int(s)
            except ValueError as exc:
                raise InputValidationError(f"入参 {name!r} 无法解析为整数: {raw!r}") from exc
        raise InputValidationError(f"入参 {name!r} 必须为整数: {raw!r}")
    if target_type == "number":
        if isinstance(raw, bool):
            raise InputValidationError(f"入参 {name!r} 必须为数值，收到布尔值")
        if isinstance(raw, (int, float)):
            fval = float(raw)
            if not math.isfinite(fval):
                raise InputValidationError(f"入参 {name!r} 必须为有限数值，不能为 NaN/Inf: {raw!r}")
            return fval
        if isinstance(raw, str):
            try:
                fval = float(raw.strip())
            except ValueError as exc:
                raise InputValidationError(f"入参 {name!r} 无法解析为数值: {raw!r}") from exc
            if not math.isfinite(fval):
                raise InputValidationError(f"入参 {name!r} 必须为有限数值，不能为 NaN/Inf: {raw!r}")
            return fval
        raise InputValidationError(f"入参 {name!r} 必须为数值: {raw!r}")
    if target_type == "boolean":
        if isinstance(raw, bool):
            return raw
        if isinstance(raw, str):
            low = raw.strip().lower()
            if low in ("true", "1", "yes", "on"):
                return True
            if low in ("false", "0", "no", "off"):
                return False
        raise InputValidationError(f"入参 {name!r} 必须为布尔值 (true/false): {raw!r}")
    raise InputValidationError(f"未知入参类型: {target_type}")


def validate_inputs(spec: WorkflowSpec, raw_inputs: Mapping[str, Any]) -> Dict[str, Any]:
    """Validate and coerce runtime inputs against workflow `inputs` schema."""
    unknown = [k for k in raw_inputs if k not in spec.inputs]
    if unknown:
        raise InputValidationError(f"未知入参: {', '.join(sorted(unknown))}")

    resolved: Dict[str, Any] = {}
    for name, ispec in spec.inputs.items():
        if name in raw_inputs and raw_inputs[name] is not None:
            val = _coerce_value(name, raw_inputs[name], ispec.type)
            if ispec.required and ispec.type == "string" and isinstance(val, str) and not val.strip():
                raise InputValidationError(f"必填字符串入参 {name!r} 不能为空")
        elif ispec.has_default:
            val = ispec.default
        elif ispec.required:
            raise InputValidationError(f"缺少必填入参: {name}")
        else:
            val = None

        if val is not None and ispec.enum is not None:
            if val not in ispec.enum:
                raise InputValidationError(
                    f"入参 {name!r} 的值 {val!r} 不在允许枚举内: {ispec.enum}"
                )
        resolved[name] = val
    return resolved


def _parse_inputs(raw_inputs: Any, errors: List[str], *, from_yaml: bool = False) -> Dict[str, InputSpec]:
    if raw_inputs is None:
        return {}
    if not isinstance(raw_inputs, Mapping):
        errors.append("`inputs` 必须为映射对象")
        return {}

    allowed_input_keys = (
        _ALLOWED_INPUT_YAML_KEYS
        if from_yaml
        else (_ALLOWED_INPUT_YAML_KEYS | _ALLOWED_INPUT_DICT_EXTRA_KEYS)
    )
    out: Dict[str, InputSpec] = {}
    for key, cfg in raw_inputs.items():
        if not isinstance(key, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_-]{0,63}", key):
            errors.append(f"非法入参名: {key!r}")
            continue
        if cfg is None:
            cfg = {}
        if not isinstance(cfg, Mapping):
            errors.append(f"入参 {key!r} 定义必须为对象")
            continue
        _check_unknown_keys(cfg, allowed_input_keys, f"入参 {key!r} ", errors)

        raw_type = str(cfg.get("type", "string")).strip().lower()
        if raw_type not in _INPUT_TYPE_ALIASES:
            errors.append(
                f"入参 {key!r} 类型 {raw_type!r} 不支持，可选: {', '.join(VALID_INPUT_TYPES)}"
            )
            continue
        norm_type = _INPUT_TYPE_ALIASES[raw_type]

        required = cfg.get("required", False)
        if not isinstance(required, bool):
            errors.append(f"入参 {key!r} 的 required 必须为布尔值")
            required = False

        has_default = "default" in cfg and cfg["default"] is not None
        default_val = None
        if has_default:
            try:
                default_val = _coerce_value(key, cfg["default"], norm_type)
            except InputValidationError as exc:
                errors.append(f"入参 {key!r} 默认值无效: {exc}")
                has_default = False

        enum_vals: Optional[List[Any]] = None
        if "enum" in cfg and cfg["enum"] is not None:
            raw_enum = cfg["enum"]
            if not isinstance(raw_enum, list) or not raw_enum:
                errors.append(f"入参 {key!r} 的 enum 必须为非空列表")
            else:
                parsed_enum: List[Any] = []
                enum_ok = True
                for item in raw_enum:
                    try:
                        parsed_enum.append(_coerce_value(key, item, norm_type))
                    except InputValidationError as exc:
                        errors.append(f"入参 {key!r} 的 enum 元素无效: {exc}")
                        enum_ok = False
                if enum_ok:
                    enum_vals = parsed_enum
                    if has_default and default_val not in enum_vals:
                        errors.append(
                            f"入参 {key!r} 的默认值 {default_val!r} 不在 enum {enum_vals} 中"
                        )

        desc = str(cfg.get("description") or "").strip()
        out[key] = InputSpec(
            name=key,
            type=norm_type,
            required=required,
            default=default_val,
            has_default=has_default,
            enum=enum_vals,
            description=desc,
        )
    return out


def _topological_sort(steps: Sequence[StepSpec], errors: List[str]) -> Optional[Tuple[str, ...]]:
    step_ids = [s.id for s in steps]
    step_set = set(step_ids)
    in_degree: Dict[str, int] = {sid: 0 for sid in step_ids}
    adj: Dict[str, List[str]] = {sid: [] for sid in step_ids}

    dep_error = False
    for s in steps:
        for dep in s.needs:
            if dep == s.id:
                errors.append(f"步骤 {s.id!r} 不能依赖自身")
                dep_error = True
                continue
            if dep not in step_set:
                errors.append(f"步骤 {s.id!r} 依赖了不存在的步骤 {dep!r}")
                dep_error = True
                continue
            adj[dep].append(s.id)
            in_degree[s.id] += 1

    if dep_error:
        return None

    queue = deque([sid for sid in step_ids if in_degree[sid] == 0])
    order: List[str] = []
    while queue:
        cur = queue.popleft()
        order.append(cur)
        for nxt in adj[cur]:
            in_degree[nxt] -= 1
            if in_degree[nxt] == 0:
                queue.append(nxt)

    if len(order) != len(step_ids):
        cyclic = [sid for sid in step_ids if in_degree[sid] > 0]
        errors.append(f"工作流 DAG 存在循环依赖，涉及步骤: {', '.join(cyclic)}")
        return None
    return tuple(order)


def _compute_ancestors(steps: Sequence[StepSpec], topo_order: Tuple[str, ...]) -> Dict[str, Set[str]]:
    step_map = {s.id: s for s in steps}
    ancestors: Dict[str, Set[str]] = {}
    for sid in topo_order:
        anc: Set[str] = set()
        for dep in step_map[sid].needs:
            anc.add(dep)
            anc.update(ancestors.get(dep, set()))
        ancestors[sid] = anc
    return ancestors


_ALLOWED_STEP_ATTRS = frozenset(
    {"status", "artifact_path", "summary", "choice", "choice_value", "note", "output", "attempt", "error"}
)
_GATE_ONLY_STEP_ATTRS = frozenset({"choice", "choice_value", "note"})
_ALLOWED_RUN_ATTRS = frozenset({"id", "workflow_id", "run_dir", "created_at", "status", "generation"})
_ALLOWED_WORKFLOW_ATTRS = frozenset({"id", "name", "version"})


def _collect_value_template_refs(val: Any, refs_out: List[List[Any]]) -> None:
    if isinstance(val, str):
        refs_out.extend(extract_template_refs(val))
    elif isinstance(val, list):
        for elem in val:
            _collect_value_template_refs(elem, refs_out)
    elif isinstance(val, Mapping):
        for k, v in val.items():
            if isinstance(k, str):
                refs_out.extend(extract_template_refs(k))
            _collect_value_template_refs(v, refs_out)


def _validate_single_static_ref(
    ref: List[Any],
    *,
    step: StepSpec,
    kind: str,
    step_map: Mapping[str, StepSpec],
    ancestors: Set[str],
    inputs: Mapping[str, InputSpec],
    errors: List[str],
    allow_output: bool = False,
) -> None:
    if not ref:
        return
    root = ref[0]
    if root == "output":
        if not allow_output:
            errors.append(f"步骤 {step.id!r} 的 {kind} 不允许引用根对象 output")
        return
    if root == "inputs":
        if len(ref) < 2 or not isinstance(ref[1], str) or ref[1] not in inputs:
            key = ref[1] if len(ref) >= 2 else ""
            errors.append(f"步骤 {step.id!r} 的 {kind} 引用了未声明的入参 inputs.{key}")
        elif len(ref) > 2:
            errors.append(
                f"步骤 {step.id!r} 的 {kind} 对标量入参 inputs.{ref[1]} 引用了不支持的子属性"
            )
    elif root == "run":
        if len(ref) != 2 or not isinstance(ref[1], str) or ref[1] not in _ALLOWED_RUN_ATTRS:
            attr = ".".join(str(x) for x in ref[1:]) if len(ref) >= 2 else ""
            errors.append(
                f"步骤 {step.id!r} 的 {kind} 引用了不支持的 run 属性 run.{attr}"
                f"（可选: {', '.join(sorted(_ALLOWED_RUN_ATTRS))}）"
            )
    elif root == "workflow":
        if len(ref) != 2 or not isinstance(ref[1], str) or ref[1] not in _ALLOWED_WORKFLOW_ATTRS:
            attr = ".".join(str(x) for x in ref[1:]) if len(ref) >= 2 else ""
            errors.append(
                f"步骤 {step.id!r} 的 {kind} 引用了不支持的 workflow 属性 workflow.{attr}"
                f"（可选: {', '.join(sorted(_ALLOWED_WORKFLOW_ATTRS))}）"
            )
    elif root == "steps":
        if len(ref) < 2 or not isinstance(ref[1], str):
            errors.append(f"步骤 {step.id!r} 的 {kind} 包含不完整的 steps 引用")
            return
        target_sid = ref[1]
        if target_sid not in step_map:
            errors.append(f"步骤 {step.id!r} 的 {kind} 引用了不存在的步骤 {target_sid!r}")
            return
        if target_sid == step.id:
            if kind == "when":
                errors.append(f"步骤 {step.id!r} 的 when 不能引用自身")
            elif len(ref) != 3 or ref[2] != "artifact_path":
                bad_tail = ".".join(str(x) for x in ref[2:]) if len(ref) >= 3 else ""
                errors.append(
                    f"步骤 {step.id!r} 的 prompt 仅允许引用自身的 artifact_path，不能引用 steps.{target_sid}.{bad_tail}"
                )
            return
        if target_sid not in ancestors:
            errors.append(
                f"步骤 {step.id!r} 的 {kind} 引用了非前置步骤 {target_sid!r}（需在 needs 中声明上游依赖）"
            )
            return
        if len(ref) < 3 or not isinstance(ref[2], str):
            errors.append(
                f"步骤 {step.id!r} 的 {kind} 对步骤 {target_sid!r} 缺少合法属性名"
                f"（可选: {', '.join(sorted(_ALLOWED_STEP_ATTRS))}）"
            )
            return
        attr = ref[2]
        if attr not in _ALLOWED_STEP_ATTRS:
            errors.append(
                f"步骤 {step.id!r} 的 {kind} 引用了不支持的步骤属性 steps.{target_sid}.{attr}"
                f"（可选: {', '.join(sorted(_ALLOWED_STEP_ATTRS))}）"
            )
            return
        if attr in _GATE_ONLY_STEP_ATTRS and step_map[target_sid].type != "gate":
            errors.append(
                f"步骤 {step.id!r} 的 {kind} 对非门禁步骤 {target_sid!r} 引用了仅门禁可用的属性 {attr!r}"
            )
            return
        if attr != "output" and len(ref) > 3:
            errors.append(
                f"步骤 {step.id!r} 的 {kind} 对标量步骤属性 steps.{target_sid}.{attr} 引用了不支持的子属性"
            )


def _validate_static_refs(
    steps: Sequence[StepSpec],
    topo_order: Tuple[str, ...],
    inputs: Mapping[str, InputSpec],
    when_refs_by_step: Mapping[str, List[List[Any]]],
    prompt_refs_by_step: Mapping[str, List[List[Any]]],
    when_choice_checks_by_step: Mapping[str, List[Tuple[str, str, str]]],
    reopen_refs_by_step: Mapping[str, List[List[Any]]],
    errors: List[str],
) -> None:
    step_map = {s.id: s for s in steps}
    ancestors = _compute_ancestors(steps, topo_order)

    for s in steps:
        anc = ancestors.get(s.id, set())

        for ref in when_refs_by_step.get(s.id, []):
            _validate_single_static_ref(
                ref,
                step=s,
                kind="when",
                step_map=step_map,
                ancestors=anc,
                inputs=inputs,
                errors=errors,
            )

        for target_sid, _op, literal_choice in when_choice_checks_by_step.get(s.id, []):
            gate_step = step_map.get(target_sid)
            if gate_step is None or gate_step.type != "gate" or target_sid not in anc:
                continue
            valid_choices = {o.label for o in gate_step.options} | {
                o.value for o in gate_step.options if o.value
            }
            if valid_choices and literal_choice not in valid_choices:
                valid_labels = ", ".join(repr(o.label) for o in gate_step.options)
                errors.append(
                    f"步骤 {s.id!r} 的 when 条件引用了门禁 {target_sid!r} 不存在的选项 {literal_choice!r}"
                    f"（有效选项: {valid_labels}）"
                )

        for ref in prompt_refs_by_step.get(s.id, []):
            _validate_single_static_ref(
                ref,
                step=s,
                kind="prompt",
                step_map=step_map,
                ancestors=anc,
                inputs=inputs,
                errors=errors,
            )

        if s.reopen_on is not None:
            target = s.reopen_on.target
            if target not in step_map:
                errors.append(f"步骤 {s.id!r} 的 reopen_on.target 引用了不存在的步骤 {target!r}")
            elif target == s.id or target not in anc:
                errors.append(
                    f"步骤 {s.id!r} 的 reopen_on.target {target!r} 必须是该步骤的严格上游祖先"
                )
            for ref in reopen_refs_by_step.get(s.id, []):
                _validate_single_static_ref(
                    ref,
                    step=s,
                    kind="reopen_on.when",
                    step_map=step_map,
                    ancestors=anc,
                    inputs=inputs,
                    errors=errors,
                    allow_output=True,
                )

        if s.required_gate is not None:
            rg_gate = s.required_gate.gate
            if rg_gate not in step_map:
                errors.append(
                    f"步骤 {s.id!r} 的 required_gate.gate 引用了不存在的步骤 {rg_gate!r}"
                )
            elif rg_gate == s.id or rg_gate not in anc:
                errors.append(
                    f"步骤 {s.id!r} 的 required_gate.gate {rg_gate!r} 必须是该步骤的前置上游门禁（gate）"
                )
            elif step_map[rg_gate].type != "gate":
                errors.append(
                    f"步骤 {s.id!r} 的 required_gate.gate {rg_gate!r} 不是人工门禁（gate）步骤"
                )
            else:
                gate_step = step_map[rg_gate]
                valid_choices = {o.label for o in gate_step.options} | {
                    o.value for o in gate_step.options if o.value
                }
                for rc in s.required_gate.choices:
                    if rc not in valid_choices:
                        valid_labels = ", ".join(repr(o.label) for o in gate_step.options)
                        errors.append(
                            f"步骤 {s.id!r} 的 required_gate 引用了门禁 {rg_gate!r} 不存在的选项 {rc!r}"
                            f"（有效选项: {valid_labels}）"
                        )

        # Hard safety gate check: prod_write / external_send require an explicit upstream gate + choice
        # authorization (via required_gate or a non-bypassable positive when gate-choice condition)
        # unless allow_auto_write is True.
        if s.type != "gate" and s.safety in HIGH_RISK_SAFETY_LEVELS and not s.allow_auto_write:
            has_explicit_auth = False
            if (
                s.required_gate is not None
                and s.required_gate.gate in anc
                and step_map[s.required_gate.gate].type == "gate"
                and bool(s.required_gate.choices)
            ):
                has_explicit_auth = True
            elif s.when:
                try:
                    strict_reqs = extract_strict_gate_choice_requirements(s.when)
                except ExpressionError:
                    strict_reqs = {}
                for gid, req_choices in strict_reqs.items():
                    if gid in anc and step_map[gid].type == "gate" and req_choices:
                        gstep = step_map[gid]
                        gvalid = {o.label for o in gstep.options} | {
                            o.value for o in gstep.options if o.value
                        }
                        if req_choices.issubset(gvalid):
                            has_explicit_auth = True
                            break
            if not has_explicit_auth:
                has_upstream_gate = any(step_map[aid].type == "gate" for aid in anc)
                if not has_upstream_gate:
                    errors.append(
                        f"步骤 {s.id!r} 声明了高危安全级别 {s.safety!r}，必须存在前置人工门禁（gate）步骤"
                        "并通过 required_gate 或 when 显式声明授权选项"
                        "（或在确认风险后显式设置 allow_auto_write: true）"
                    )
                else:
                    errors.append(
                        f"步骤 {s.id!r} 声明了高危安全级别 {s.safety!r}，必须通过 required_gate"
                        "（或在 when 中使用不可绕过的门禁选项条件）显式声明由哪个前置人工门禁及哪些选项授权"
                        "（或在确认风险后显式设置 allow_auto_write: true）"
                    )


def parse_workflow_dict(
    data: Mapping[str, Any],
    *,
    source_path: Optional[str] = None,
    default_worker_kind: str = "claude",
    default_effort: str = "high",
    default_timeout_sec: Optional[int] = None,
    default_stall_timeout_sec: Optional[int] = DEFAULT_AGENT_STALL_TIMEOUT_SEC,
    allow_unregistered_worker_kind: bool = False,
    _from_yaml: bool = False,
) -> WorkflowSpec:
    if not isinstance(data, Mapping):
        raise WorkflowValidationError("工作流 YAML 顶层必须为对象")

    errors: List[str] = []

    allowed_root = (
        _ALLOWED_ROOT_YAML_KEYS
        if _from_yaml
        else (_ALLOWED_ROOT_YAML_KEYS | _ALLOWED_ROOT_DICT_EXTRA_KEYS)
    )
    _check_unknown_keys(data, allowed_root, "工作流顶层", errors)

    wf_id = str(data.get("id") or "").strip()
    if not wf_id or not ID_RE.match(wf_id):
        errors.append(f"工作流 id 非法: {wf_id!r}（需匹配 ^[a-z0-9][a-z0-9_-]{{0,63}}$）")

    name = str(data.get("name") or "").strip()
    if not name:
        errors.append("工作流缺少必填字段 `name`")

    version = str(data.get("version") or "0.1.0").strip()
    wf_status = str(data.get("status") or "active").strip().lower()
    if wf_status not in VALID_WORKFLOW_STATUSES:
        errors.append(
            f"工作流 status 非法: {wf_status!r}，可选: {', '.join(VALID_WORKFLOW_STATUSES)}"
        )
        wf_status = "active"

    execution_mode = str(data.get("execution_mode") or "autonomous").strip().lower()
    if execution_mode not in VALID_EXECUTION_MODES:
        errors.append(
            f"工作流 execution_mode 非法: {execution_mode!r}，可选: {', '.join(VALID_EXECUTION_MODES)}"
        )
        execution_mode = "autonomous"

    description = str(data.get("description") or "").strip()

    raw_tags = data.get("tags") or []
    tags: Tuple[str, ...] = ()
    if not isinstance(raw_tags, list) or any(not isinstance(t, str) for t in raw_tags):
        errors.append("`tags` 必须为字符串列表")
    else:
        tags = tuple(t.strip() for t in raw_tags if t.strip())

    defaults = data.get("defaults") or {}
    if not isinstance(defaults, Mapping):
        errors.append("`defaults` 必须为对象")
        defaults = {}
    else:
        _check_unknown_keys(defaults, _ALLOWED_DEFAULTS_KEYS, "`defaults` ", errors)

    wf_worker_kind = str(defaults.get("worker_kind") or default_worker_kind).strip()
    if not is_valid_worker_kind(wf_worker_kind, allow_unregistered=allow_unregistered_worker_kind):
        valid_kinds = get_valid_worker_kinds()
        errors.append(
            f"defaults.worker_kind 非法: {wf_worker_kind!r}，当前已注册引擎: {', '.join(valid_kinds)}"
        )
    wf_effort = str(defaults.get("effort") or default_effort).strip().lower()
    if wf_effort not in VALID_EFFORTS:
        errors.append(f"defaults.effort 非法: {wf_effort!r}，可选: {', '.join(VALID_EFFORTS)}")
    wf_model = _parse_optional_str(defaults.get("model"), "defaults.model", errors)
    wf_cwd = _parse_optional_str(defaults.get("cwd"), "defaults.cwd", errors)
    wf_machine = _parse_optional_str(defaults.get("machine"), "defaults.machine", errors)

    # Unified wall-clock timeout resolution for agent steps:
    # 1. Explicit `defaults.timeout_sec` or step `timeout_sec` always wins (0/null = unlimited, positive = cap).
    # 2. Otherwise positive `default_timeout_sec` from plugin config applies across YAML and UI.
    # 3. When `default_timeout_sec` is 0/None: `autonomous` defaults to unlimited (guarded by stall reaper),
    #    while `router_managed` retains the legacy 900s wall-clock safety net because stall reaping skips it.
    defaults_has_timeout = "timeout_sec" in defaults
    if defaults_has_timeout:
        raw_def_to = defaults["timeout_sec"]
        if raw_def_to is None:
            wf_timeout: Optional[int] = None
        elif isinstance(raw_def_to, bool) or not isinstance(raw_def_to, int) or raw_def_to < 0:
            errors.append("defaults.timeout_sec 必须为非负整数（0 或 null 表示不限墙钟超时）")
            wf_timeout = None
        else:
            wf_timeout = raw_def_to if raw_def_to > 0 else None
    else:
        wf_timeout = resolve_agent_timeout_sec(
            timeout_sec=None,
            timeout_sec_explicit=False,
            execution_mode=execution_mode,
            default_timeout_sec=default_timeout_sec,
        )

    defaults_has_stall_timeout = "stall_timeout_sec" in defaults
    wf_stall_timeout: Optional[int] = (
        int(default_stall_timeout_sec)
        if default_stall_timeout_sec is not None and int(default_stall_timeout_sec) > 0
        else None
    )
    if defaults_has_stall_timeout:
        raw_def_stall = defaults["stall_timeout_sec"]
        if raw_def_stall is None:
            wf_stall_timeout = None
        elif isinstance(raw_def_stall, bool) or not isinstance(raw_def_stall, int) or raw_def_stall < 0:
            errors.append("defaults.stall_timeout_sec 必须为非负整数（0 或 null 表示关闭卡死监测）")
        else:
            wf_stall_timeout = raw_def_stall if raw_def_stall > 0 else None

    wf_max_retries = defaults.get("max_retries", 0)
    if "max_retries" in defaults and defaults["max_retries"] is not None:
        raw_def_ret = defaults["max_retries"]
        if isinstance(raw_def_ret, bool) or not isinstance(raw_def_ret, int) or raw_def_ret < 0:
            errors.append("defaults.max_retries 必须为非负整数")
            wf_max_retries = 0

    declared_defaults: Dict[str, Any] = {}
    if "worker_kind" in defaults and str(defaults.get("worker_kind") or "").strip():
        declared_defaults["worker_kind"] = wf_worker_kind
    if "effort" in defaults and str(defaults.get("effort") or "").strip():
        declared_defaults["effort"] = wf_effort
    if "model" in defaults and wf_model is not None:
        declared_defaults["model"] = wf_model
    if "cwd" in defaults and wf_cwd is not None:
        declared_defaults["cwd"] = wf_cwd
    if "machine" in defaults and wf_machine is not None:
        declared_defaults["machine"] = wf_machine
    if defaults_has_timeout:
        raw_def_to_val = defaults["timeout_sec"]
        if raw_def_to_val is None:
            declared_defaults["timeout_sec"] = None
        elif not isinstance(raw_def_to_val, bool) and isinstance(raw_def_to_val, int) and raw_def_to_val == 0:
            declared_defaults["timeout_sec"] = 0
        elif wf_timeout is not None:
            declared_defaults["timeout_sec"] = wf_timeout
    if defaults_has_stall_timeout:
        raw_def_stall_val = defaults["stall_timeout_sec"]
        if raw_def_stall_val is None:
            declared_defaults["stall_timeout_sec"] = None
        elif not isinstance(raw_def_stall_val, bool) and isinstance(raw_def_stall_val, int) and raw_def_stall_val == 0:
            declared_defaults["stall_timeout_sec"] = 0
        elif wf_stall_timeout is not None:
            declared_defaults["stall_timeout_sec"] = wf_stall_timeout
    if "max_retries" in defaults and defaults["max_retries"] is not None:
        declared_defaults["max_retries"] = wf_max_retries

    inputs = _parse_inputs(data.get("inputs"), errors, from_yaml=_from_yaml)

    raw_steps = data.get("steps")
    if not isinstance(raw_steps, list) or not raw_steps:
        errors.append("工作流必须包含至少 1 个 `steps` 步骤")
        raise WorkflowValidationError(errors)

    seen_ids: Set[str] = set()
    steps: List[StepSpec] = []
    when_refs_by_step: Dict[str, List[List[Any]]] = {}
    when_choice_checks_by_step: Dict[str, List[Tuple[str, str, str]]] = {}
    prompt_refs_by_step: Dict[str, List[List[Any]]] = {}
    reopen_refs_by_step: Dict[str, List[List[Any]]] = {}

    for idx, item in enumerate(raw_steps):
        if not isinstance(item, Mapping):
            errors.append(f"steps[{idx}] 必须为对象")
            continue
        sid = str(item.get("id") or "").strip()
        if not sid or not ID_RE.match(sid):
            errors.append(f"steps[{idx}] 的 id 非法: {sid!r}")
            continue
        if sid in seen_ids:
            errors.append(f"重复的步骤 id: {sid!r}")
            continue
        seen_ids.add(sid)

        _check_unknown_keys(item, _ALLOWED_STEP_KEYS, f"步骤 {sid!r} ", errors)

        title = str(item.get("title") or sid).strip()
        stype = str(item.get("type") or "auto").strip().lower()
        if stype not in VALID_STEP_TYPES:
            errors.append(
                f"步骤 {sid!r} 的 type 非法: {stype!r}，可选: {', '.join(VALID_STEP_TYPES)}"
            )
            stype = "auto"

        raw_needs = item.get("needs") or []
        if isinstance(raw_needs, str):
            raw_needs = [raw_needs]
        needs: Tuple[str, ...] = ()
        if not isinstance(raw_needs, list) or any(not isinstance(d, str) or not d.strip() for d in raw_needs):
            errors.append(f"步骤 {sid!r} 的 needs 必须为非空字符串列表")
        else:
            needs = tuple(dict.fromkeys(d.strip() for d in raw_needs))

        raw_when = item.get("when")
        when_expr: Optional[str] = None
        if raw_when is not None and str(raw_when).strip():
            when_expr = str(raw_when).strip()
            try:
                w_refs, w_choices = extract_when_info(when_expr)
                when_refs_by_step[sid] = w_refs
                if w_choices:
                    when_choice_checks_by_step[sid] = w_choices
            except ExpressionError as exc:
                errors.append(f"步骤 {sid!r} 的 when 表达式无效: {exc}")

        safety = str(item.get("safety") or "read_only").strip().lower()
        if safety not in VALID_SAFETY_LEVELS:
            errors.append(
                f"步骤 {sid!r} 的 safety 非法: {safety!r}，可选: {', '.join(VALID_SAFETY_LEVELS)}"
            )

        raw_allow_auto_write = item.get("allow_auto_write", False)
        if not isinstance(raw_allow_auto_write, bool):
            errors.append(f"步骤 {sid!r} 的 allow_auto_write 必须为布尔值")
            allow_auto_write = False
        else:
            allow_auto_write = raw_allow_auto_write

        required_gate_spec: Optional[RequiredGateSpec] = None
        if "required_gate" in item and item["required_gate"] is not None:
            raw_rg = item["required_gate"]
            if stype == "gate":
                errors.append(f"门禁步骤 {sid!r} 不支持声明 required_gate")
            elif not isinstance(raw_rg, Mapping):
                errors.append(f"步骤 {sid!r} 的 required_gate 必须为对象（包含 gate 与 choice/choices）")
            else:
                _check_unknown_keys(
                    raw_rg,
                    _ALLOWED_REQUIRED_GATE_KEYS,
                    f"步骤 {sid!r} 的 required_gate ",
                    errors,
                )
                rg_gate = raw_rg.get("gate")
                if not isinstance(rg_gate, str) or not rg_gate.strip():
                    errors.append(f"步骤 {sid!r} 的 required_gate.gate 必须为非空步骤 ID 字符串")
                    rg_gate_clean = ""
                else:
                    rg_gate_clean = rg_gate.strip()
                has_choice = "choice" in raw_rg and raw_rg["choice"] is not None
                has_choices = "choices" in raw_rg and raw_rg["choices"] is not None
                rg_choices: List[str] = []
                if has_choice and has_choices:
                    errors.append(f"步骤 {sid!r} 的 required_gate 不能同时声明 choice 和 choices")
                elif has_choice:
                    if not isinstance(raw_rg["choice"], str) or not raw_rg["choice"].strip():
                        errors.append(f"步骤 {sid!r} 的 required_gate.choice 必须为非空字符串")
                    else:
                        rg_choices.append(raw_rg["choice"].strip())
                elif has_choices:
                    raw_list = raw_rg["choices"]
                    if (
                        not isinstance(raw_list, list)
                        or not raw_list
                        or any(not isinstance(c, str) or not c.strip() for c in raw_list)
                    ):
                        errors.append(f"步骤 {sid!r} 的 required_gate.choices 必须为非空字符串列表")
                    else:
                        for c in raw_list:
                            cs = c.strip()
                            if cs not in rg_choices:
                                rg_choices.append(cs)
                else:
                    errors.append(f"步骤 {sid!r} 的 required_gate 必须声明 choice 或 choices")
                if rg_gate_clean and rg_choices:
                    required_gate_spec = RequiredGateSpec(gate=rg_gate_clean, choices=tuple(rg_choices))

        is_agent = is_agent_step_type(stype)
        worker_kind = str(item.get("worker_kind") or wf_worker_kind or "claude").strip()
        if is_agent and not is_valid_worker_kind(
            worker_kind, allow_unregistered=allow_unregistered_worker_kind
        ):
            valid_kinds = get_valid_worker_kinds()
            errors.append(
                f"步骤 {sid!r} 的 worker_kind 非法: {worker_kind!r}，当前已注册引擎: {', '.join(valid_kinds)}"
            )

        effort = str(item.get("effort") or wf_effort or "high").strip().lower()
        if effort not in VALID_EFFORTS:
            errors.append(
                f"步骤 {sid!r} 的 effort 非法: {effort!r}，可选: {', '.join(VALID_EFFORTS)}"
            )

        if is_agent:
            step_model = (
                _parse_optional_str(item["model"], f"步骤 {sid!r} 的 model", errors)
                if "model" in item
                else wf_model
            )
            step_cwd = (
                _parse_optional_str(item["cwd"], f"步骤 {sid!r} 的 cwd", errors)
                if "cwd" in item
                else wf_cwd
            )
            step_machine = (
                _parse_optional_str(item["machine"], f"步骤 {sid!r} 的 machine", errors)
                if "machine" in item
                else wf_machine
            )
        elif stype == "shell":
            step_model = _parse_optional_str(item.get("model"), f"步骤 {sid!r} 的 model", errors) if "model" in item else None
            step_cwd = (
                _parse_optional_str(item["cwd"], f"步骤 {sid!r} 的 cwd", errors)
                if "cwd" in item
                else wf_cwd
            )
            step_machine = _parse_optional_str(item.get("machine"), f"步骤 {sid!r} 的 machine", errors) if "machine" in item else None
        else:
            step_model = _parse_optional_str(item.get("model"), f"步骤 {sid!r} 的 model", errors) if "model" in item else None
            step_cwd = _parse_optional_str(item.get("cwd"), f"步骤 {sid!r} 的 cwd", errors) if "cwd" in item else None
            step_machine = _parse_optional_str(item.get("machine"), f"步骤 {sid!r} 的 machine", errors) if "machine" in item else None

        raw_skills = item.get("skills") or []
        skills: Tuple[str, ...] = ()
        if not isinstance(raw_skills, list) or any(not isinstance(sk, str) for sk in raw_skills):
            errors.append(f"步骤 {sid!r} 的 skills 必须为字符串列表")
        else:
            skills = tuple(sk.strip() for sk in raw_skills if sk.strip())

        # Gate steps have no timeout; shell defaults to 120s, http defaults to 30s (positive ints only);
        # agent/auto steps follow explicit step/defaults -> positive default_timeout_sec ->
        # unlimited (autonomous) or legacy 900s (router_managed).
        step_has_timeout = "timeout_sec" in item
        timeout_sec_explicit = is_agent and (step_has_timeout or defaults_has_timeout)
        step_timeout_sec_declared = is_agent and step_has_timeout
        step_timeout_sec_declared_zero = False
        if step_has_timeout:
            raw_timeout = item["timeout_sec"]
        elif stype == "gate":
            raw_timeout = None
        elif stype == "shell":
            raw_timeout = DEFAULT_SHELL_TIMEOUT_SEC
        elif stype == "http":
            raw_timeout = DEFAULT_HTTP_TIMEOUT_SEC
        else:
            raw_timeout = wf_timeout

        timeout_sec: Optional[int] = None
        if raw_timeout is not None:
            if stype in ("shell", "http"):
                if isinstance(raw_timeout, bool) or not isinstance(raw_timeout, int) or raw_timeout <= 0:
                    type_label = "Shell" if stype == "shell" else "HTTP"
                    default_cap = DEFAULT_SHELL_TIMEOUT_SEC if stype == "shell" else DEFAULT_HTTP_TIMEOUT_SEC
                    errors.append(
                        f"{type_label} 步骤 {sid!r} 的 timeout_sec 必须为正整数"
                        f"（仅 agent/auto 支持 0 表示不限；省略时默认 {default_cap}s）"
                    )
                else:
                    timeout_sec = raw_timeout
            else:
                if isinstance(raw_timeout, bool) or not isinstance(raw_timeout, int) or raw_timeout < 0:
                    errors.append(f"步骤 {sid!r} 的 timeout_sec 必须为非负整数（0 或 null 表示不限墙钟超时）")
                elif raw_timeout > 0:
                    timeout_sec = raw_timeout
                else:
                    timeout_sec = None
                    if step_timeout_sec_declared:
                        step_timeout_sec_declared_zero = True

        step_has_stall_timeout = "stall_timeout_sec" in item
        stall_timeout_sec_explicit = is_agent and (step_has_stall_timeout or defaults_has_stall_timeout)
        step_stall_timeout_sec_declared = is_agent and step_has_stall_timeout
        step_stall_timeout_sec_declared_zero = False
        if step_has_stall_timeout:
            raw_stall = item["stall_timeout_sec"]
        elif is_agent:
            raw_stall = wf_stall_timeout
        else:
            raw_stall = None

        stall_timeout_sec: Optional[int] = None
        if raw_stall is not None:
            if isinstance(raw_stall, bool) or not isinstance(raw_stall, int) or raw_stall < 0:
                errors.append(f"步骤 {sid!r} 的 stall_timeout_sec 必须为非负整数（0 或 null 表示关闭卡死监测）")
            elif raw_stall > 0 and is_agent:
                stall_timeout_sec = raw_stall
            else:
                stall_timeout_sec = None
                if step_stall_timeout_sec_declared and raw_stall == 0:
                    step_stall_timeout_sec_declared_zero = True

        raw_retries = item.get("max_retries", wf_max_retries)
        max_retries = 0
        if isinstance(raw_retries, bool) or not isinstance(raw_retries, int) or raw_retries < 0:
            errors.append(f"步骤 {sid!r} 的 max_retries 必须为非负整数")
        else:
            max_retries = raw_retries

        prompt = str(item.get("prompt") or item.get("gate_prompt") or "").strip()
        if is_agent and not prompt:
            errors.append(f"自动步骤 {sid!r} 缺少必填字段 `prompt`")
        step_tpl_refs: List[List[Any]] = []
        if prompt:
            try:
                step_tpl_refs.extend(extract_template_refs(prompt))
            except ExpressionError as exc:
                errors.append(f"步骤 {sid!r} 的 prompt 模板语法无效: {exc}")
        for field_name, field_val in (("cwd", step_cwd), ("model", step_model), ("machine", step_machine)):
            if field_val:
                try:
                    step_tpl_refs.extend(extract_template_refs(field_val))
                except ExpressionError as exc:
                    errors.append(f"步骤 {sid!r} 的 {field_name} 模板语法无效: {exc}")

        # Shell step fields
        step_argv: Optional[Tuple[str, ...]] = None
        step_command: Optional[str] = None
        step_parse_json: Optional[bool] = None
        step_allow_exit_codes: Tuple[int, ...] = (0,)
        if stype == "shell":
            raw_argv = item.get("argv")
            if raw_argv is not None:
                if not isinstance(raw_argv, list) or not raw_argv or any(not isinstance(a, str) for a in raw_argv):
                    errors.append(f"Shell 步骤 {sid!r} 的 argv 必须为非空字符串列表")
                else:
                    step_argv = tuple(raw_argv)
                    for arg in step_argv:
                        try:
                            step_tpl_refs.extend(extract_template_refs(arg))
                        except ExpressionError as exc:
                            errors.append(f"步骤 {sid!r} 的 argv 模板语法无效: {exc}")
            raw_cmd = item.get("command")
            if raw_cmd is not None:
                if not isinstance(raw_cmd, str) or not raw_cmd.strip():
                    errors.append(f"Shell 步骤 {sid!r} 的 command 必须为非空字符串")
                else:
                    step_command = raw_cmd.strip()
                    try:
                        step_tpl_refs.extend(extract_template_refs(step_command))
                    except ExpressionError as exc:
                        errors.append(f"步骤 {sid!r} 的 command 模板语法无效: {exc}")
            if step_argv is None and step_command is None:
                errors.append(f"Shell 步骤 {sid!r} 必须提供 `argv` 或 `command` 之一")
            elif step_argv is not None and step_command is not None:
                errors.append(f"Shell 步骤 {sid!r} 不能同时指定 `argv` 和 `command`")

            raw_pj = item.get("parse_json", False)
            if not isinstance(raw_pj, bool):
                errors.append(f"步骤 {sid!r} 的 parse_json 必须为布尔值")
                step_parse_json = False
            else:
                step_parse_json = raw_pj

            raw_codes = item.get("allow_exit_codes")
            if raw_codes is not None:
                if (
                    not isinstance(raw_codes, list)
                    or not raw_codes
                    or any(isinstance(c, bool) or not isinstance(c, int) for c in raw_codes)
                ):
                    errors.append(f"Shell 步骤 {sid!r} 的 allow_exit_codes 必须为非空整数列表")
                else:
                    step_allow_exit_codes = tuple(dict.fromkeys(raw_codes))

        # HTTP step fields
        step_method: Optional[str] = None
        step_url: Optional[str] = None
        step_headers: Optional[Dict[str, str]] = None
        step_body: Any = None
        step_expect_status: Tuple[int, ...] = (200,)
        if stype == "http":
            raw_method = item.get("method")
            if not isinstance(raw_method, str) or not raw_method.strip():
                errors.append(f"HTTP 步骤 {sid!r} 缺少必填字段 `method`")
            else:
                norm_method = raw_method.strip().upper()
                if norm_method not in VALID_HTTP_METHODS:
                    errors.append(
                        f"HTTP 步骤 {sid!r} 的 method 非法: {raw_method!r}，可选: {', '.join(VALID_HTTP_METHODS)}"
                    )
                else:
                    step_method = norm_method

            raw_url = item.get("url")
            if not isinstance(raw_url, str) or not raw_url.strip():
                errors.append(f"HTTP 步骤 {sid!r} 缺少必填字段 `url`")
            else:
                step_url = raw_url.strip()
                try:
                    step_tpl_refs.extend(extract_template_refs(step_url))
                except ExpressionError as exc:
                    errors.append(f"步骤 {sid!r} 的 url 模板语法无效: {exc}")

            raw_headers = item.get("headers")
            if raw_headers is not None:
                if not isinstance(raw_headers, Mapping):
                    errors.append(f"HTTP 步骤 {sid!r} 的 headers 必须为对象")
                else:
                    parsed_hdrs: Dict[str, str] = {}
                    for hk, hv in raw_headers.items():
                        if not isinstance(hk, str) or not hk.strip():
                            errors.append(f"HTTP 步骤 {sid!r} 包含非法 header 名: {hk!r}")
                            continue
                        if not isinstance(hv, (str, int, float, bool)):
                            errors.append(f"HTTP 步骤 {sid!r} 的 header {hk!r} 值必须为标量")
                            continue
                        hv_str = str(hv)
                        parsed_hdrs[hk.strip()] = hv_str
                        try:
                            step_tpl_refs.extend(extract_template_refs(hv_str))
                        except ExpressionError as exc:
                            errors.append(f"步骤 {sid!r} 的 header {hk!r} 模板语法无效: {exc}")
                    step_headers = parsed_hdrs

            if "body" in item and item["body"] is not None:
                step_body = item["body"]
                try:
                    json.dumps(step_body, allow_nan=False)
                except (TypeError, ValueError) as exc:
                    errors.append(f"HTTP 步骤 {sid!r} 的 body 含不可 JSON 序列化的值: {exc}")
                try:
                    _collect_value_template_refs(step_body, step_tpl_refs)
                except ExpressionError as exc:
                    errors.append(f"步骤 {sid!r} 的 body 模板语法无效: {exc}")

            raw_pj = item.get("parse_json", True)
            if not isinstance(raw_pj, bool):
                errors.append(f"步骤 {sid!r} 的 parse_json 必须为布尔值")
                step_parse_json = True
            else:
                step_parse_json = raw_pj

            raw_expect = item.get("expect_status")
            if raw_expect is not None:
                if (
                    not isinstance(raw_expect, list)
                    or not raw_expect
                    or any(
                        isinstance(c, bool) or not isinstance(c, int) or not (100 <= c <= 599)
                        for c in raw_expect
                    )
                ):
                    errors.append(f"HTTP 步骤 {sid!r} 的 expect_status 必须为非空 HTTP 状态码列表 (100-599)")
                else:
                    step_expect_status = tuple(dict.fromkeys(raw_expect))

            if step_method in MUTATING_HTTP_METHODS and safety != "external_send":
                errors.append(
                    f"HTTP 步骤 {sid!r} 使用非幂等写方法 {step_method}，必须声明 safety: external_send（并配置前置人工门禁或 allow_auto_write: true）"
                )
            elif step_url:
                static_loopback = _is_static_loopback_http_url(step_url)
                if static_loopback is False and safety != "external_send":
                    errors.append(
                        f"HTTP 步骤 {sid!r} 指向非回环目标 ({step_url!r})，必须声明 safety: external_send（并在 config.json 的 http_allowlist 中显式放行）"
                    )

        if step_tpl_refs:
            prompt_refs_by_step[sid] = step_tpl_refs

        # Bounded self-healing loop: reopen_on
        reopen_on_spec: Optional[ReopenOnSpec] = None
        raw_reopen = item.get("reopen_on")
        if raw_reopen is not None:
            if stype == "gate":
                errors.append(f"人工门禁步骤 {sid!r} 不支持声明 reopen_on")
            elif not isinstance(raw_reopen, Mapping):
                errors.append(f"步骤 {sid!r} 的 reopen_on 必须为对象")
            else:
                _check_unknown_keys(raw_reopen, _ALLOWED_REOPEN_ON_KEYS, f"步骤 {sid!r} 的 reopen_on ", errors)
                ro_when = str(raw_reopen.get("when") or "").strip()
                ro_target = str(raw_reopen.get("target") or "").strip()
                ro_loops = raw_reopen.get("max_loops", 1)
                ro_ok = True
                if not ro_when:
                    errors.append(f"步骤 {sid!r} 的 reopen_on 缺少必填字段 `when`")
                    ro_ok = False
                else:
                    try:
                        ro_refs, _ = extract_when_info(ro_when, allow_output=True)
                        reopen_refs_by_step[sid] = ro_refs
                    except ExpressionError as exc:
                        errors.append(f"步骤 {sid!r} 的 reopen_on.when 表达式无效: {exc}")
                        ro_ok = False
                if not ro_target:
                    errors.append(f"步骤 {sid!r} 的 reopen_on 缺少必填字段 `target`")
                    ro_ok = False
                if isinstance(ro_loops, bool) or not isinstance(ro_loops, int) or not (1 <= ro_loops <= MAX_REOPEN_LOOPS):
                    errors.append(
                        f"步骤 {sid!r} 的 reopen_on.max_loops 必须为 1 到 {MAX_REOPEN_LOOPS} 之间的整数"
                    )
                    ro_ok = False
                if ro_ok:
                    reopen_on_spec = ReopenOnSpec(when=ro_when, target=ro_target, max_loops=ro_loops)

        options: Tuple[GateOption, ...] = ()
        if stype == "gate":
            raw_opts = item.get("options")
            if not isinstance(raw_opts, list) or len(raw_opts) < 2:
                errors.append(f"人工门禁步骤 {sid!r} 必须提供至少 2 个 `options`")
            else:
                parsed_opts: List[GateOption] = []
                seen_labels: Set[str] = set()
                seen_values: Set[str] = set()
                for opt in raw_opts:
                    opt_val: Optional[str] = None
                    if isinstance(opt, str):
                        label = opt.strip()
                        odesc = ""
                    elif isinstance(opt, Mapping):
                        _check_unknown_keys(opt, _ALLOWED_GATE_OPTION_KEYS, f"门禁步骤 {sid!r} 的选项", errors)
                        label = str(opt.get("label") or "").strip()
                        odesc = str(opt.get("description") or "").strip()
                        opt_val = _parse_optional_str(opt.get("value"), f"门禁步骤 {sid!r} 选项的 value", errors)
                    else:
                        errors.append(f"门禁步骤 {sid!r} 的 option 格式非法: {opt!r}")
                        continue
                    if not label:
                        errors.append(f"门禁步骤 {sid!r} 含空选项标签")
                        continue
                    if label in seen_labels:
                        errors.append(f"门禁步骤 {sid!r} 含重复选项标签: {label!r}")
                        continue
                    if opt_val and opt_val in seen_values:
                        errors.append(f"门禁步骤 {sid!r} 含重复选项值 value: {opt_val!r}")
                        continue
                    seen_labels.add(label)
                    if opt_val:
                        seen_values.add(opt_val)
                    parsed_opts.append(GateOption(label=label, description=odesc, value=opt_val))
                for po in parsed_opts:
                    if po.value and po.value != po.label and po.value in seen_labels:
                        errors.append(
                            f"门禁步骤 {sid!r} 选项 {po.label!r} 的 value ({po.value!r}) 与另一选项标签冲突，无法唯一解析"
                        )
                options = tuple(parsed_opts)

        output_schema = item.get("output_schema")
        output_schema_dict: Optional[Dict[str, Any]] = None
        if output_schema is not None:
            if not isinstance(output_schema, Mapping):
                errors.append(f"步骤 {sid!r} 的 output_schema 必须为对象")
            else:
                output_schema_dict = dict(output_schema)
                try:
                    json.dumps(output_schema_dict, allow_nan=False)
                except (TypeError, ValueError) as exc:
                    errors.append(f"步骤 {sid!r} 的 output_schema 含不可 JSON 序列化的值: {exc}")

        has_x = "x" in item and item["x"] is not None
        has_y = "y" in item and item["y"] is not None
        step_x = _parse_step_coord(item.get("x"), "x", sid, errors) if has_x else None
        step_y = _parse_step_coord(item.get("y"), "y", sid, errors) if has_y else None
        if has_x != has_y:
            errors.append(f"步骤 {sid!r} 的坐标 x 与 y 必须同时提供")

        steps.append(
            StepSpec(
                id=sid,
                title=title,
                type=stype,
                needs=needs,
                when=when_expr,
                safety=safety,
                worker_kind=worker_kind,
                effort=effort,
                model=step_model,
                cwd=step_cwd,
                machine=step_machine,
                skills=skills,
                timeout_sec=timeout_sec,
                stall_timeout_sec=stall_timeout_sec,
                max_retries=max_retries,
                prompt=prompt,
                options=options,
                output_schema=output_schema_dict,
                x=step_x,
                y=step_y,
                argv=step_argv,
                command=step_command,
                parse_json=step_parse_json,
                allow_exit_codes=step_allow_exit_codes,
                method=step_method,
                url=step_url,
                headers=step_headers,
                body=step_body,
                expect_status=step_expect_status,
                reopen_on=reopen_on_spec,
                allow_auto_write=allow_auto_write,
                required_gate=required_gate_spec,
                timeout_sec_explicit=timeout_sec_explicit,
                stall_timeout_sec_explicit=stall_timeout_sec_explicit,
                step_timeout_sec_declared=step_timeout_sec_declared,
                step_timeout_sec_declared_zero=step_timeout_sec_declared_zero,
                step_stall_timeout_sec_declared=step_stall_timeout_sec_declared,
                step_stall_timeout_sec_declared_zero=step_stall_timeout_sec_declared_zero,
            )
        )

    topo_order = _topological_sort(steps, errors) if steps else None
    if topo_order is not None:
        _validate_static_refs(
            steps,
            topo_order,
            inputs,
            when_refs_by_step,
            prompt_refs_by_step,
            when_choice_checks_by_step,
            reopen_refs_by_step,
            errors,
        )

    if errors:
        raise WorkflowValidationError(errors)

    assert topo_order is not None
    return WorkflowSpec(
        id=wf_id,
        name=name,
        version=version,
        description=description,
        inputs=inputs,
        steps=tuple(steps),
        topo_order=topo_order,
        tags=tags,
        source_path=source_path,
        status=wf_status,
        execution_mode=execution_mode,
        defaults=declared_defaults or None,
    )


def parse_workflow_yaml(
    raw_text: str,
    *,
    source_path: Optional[str] = None,
    default_worker_kind: str = "claude",
    default_effort: str = "high",
    default_timeout_sec: Optional[int] = None,
    default_stall_timeout_sec: Optional[int] = DEFAULT_AGENT_STALL_TIMEOUT_SEC,
) -> WorkflowSpec:
    if not isinstance(raw_text, str) or not raw_text.strip():
        raise WorkflowValidationError("工作流 YAML 内容不能为空")
    try:
        data = _strict_yaml_load(raw_text)
    except yaml.YAMLError as exc:
        raise WorkflowValidationError(_format_yaml_error(exc, source=source_path)) from exc
    return parse_workflow_dict(
        data,
        source_path=source_path,
        default_worker_kind=default_worker_kind,
        default_effort=default_effort,
        default_timeout_sec=default_timeout_sec,
        default_stall_timeout_sec=default_stall_timeout_sec,
        _from_yaml=True,
    )


class _BlockDumper(yaml.SafeDumper):
    """SafeDumper that formats multi-line strings with literal `|` blocks."""


def _str_representer(dumper: yaml.SafeDumper, data: str) -> yaml.ScalarNode:
    if "\n" in data:
        return dumper.represent_scalar("tag:yaml.org,2002:str", data, style="|")
    return dumper.represent_scalar("tag:yaml.org,2002:str", data)


_BlockDumper.add_representer(str, _str_representer)


def spec_to_yaml_dict(spec: WorkflowSpec) -> Dict[str, Any]:
    """Convert a validated WorkflowSpec into a clean authoring dictionary."""
    doc: Dict[str, Any] = {
        "id": spec.id,
        "name": spec.name,
        "version": spec.version,
    }
    if spec.status != "active":
        doc["status"] = spec.status
    if spec.execution_mode != "autonomous":
        doc["execution_mode"] = spec.execution_mode
    if spec.description:
        doc["description"] = spec.description
    if spec.tags:
        doc["tags"] = list(spec.tags)
    if spec.inputs:
        inputs_obj: Dict[str, Any] = {}
        for name, ispec in spec.inputs.items():
            entry: Dict[str, Any] = {"type": ispec.type}
            if ispec.required:
                entry["required"] = True
            if ispec.has_default:
                entry["default"] = ispec.default
            if ispec.enum is not None:
                entry["enum"] = list(ispec.enum)
            if ispec.description:
                entry["description"] = ispec.description
            inputs_obj[name] = entry
        doc["inputs"] = inputs_obj
    if spec.defaults:
        doc["defaults"] = dict(spec.defaults)

    defs = spec.defaults if isinstance(spec.defaults, Mapping) else {}
    def_max_retries = defs.get("max_retries")
    has_nonzero_default_retries = (
        isinstance(def_max_retries, int)
        and not isinstance(def_max_retries, bool)
        and def_max_retries > 0
    )

    steps_list: List[Dict[str, Any]] = []
    for st in spec.steps:
        sdoc: Dict[str, Any] = {
            "id": st.id,
            "title": st.title,
            "type": st.type,
            "needs": list(st.needs),
        }
        if st.when:
            sdoc["when"] = st.when
        sdoc["safety"] = st.safety
        if st.allow_auto_write:
            sdoc["allow_auto_write"] = True
        if st.required_gate is not None:
            sdoc["required_gate"] = st.required_gate.to_dict()
        if is_agent_step_type(st.type):
            sdoc["worker_kind"] = st.worker_kind
            sdoc["effort"] = st.effort
            if st.model:
                sdoc["model"] = st.model
            elif defs.get("model") is not None:
                sdoc["model"] = None
            if st.cwd:
                sdoc["cwd"] = st.cwd
            elif defs.get("cwd") is not None:
                sdoc["cwd"] = None
            if st.machine:
                sdoc["machine"] = st.machine
            elif defs.get("machine") is not None:
                sdoc["machine"] = None
            if st.skills:
                sdoc["skills"] = list(st.skills)
            # Only emit step-level timeout_sec / stall_timeout_sec when explicitly declared on this step
            # so inherited workflow `defaults` and plugin defaults are never baked into YAML on round-trip.
            if st.step_timeout_sec_declared:
                sdoc["timeout_sec"] = (
                    0 if (st.timeout_sec is None and st.step_timeout_sec_declared_zero) else st.timeout_sec
                )
            if st.step_stall_timeout_sec_declared:
                sdoc["stall_timeout_sec"] = (
                    0
                    if (st.stall_timeout_sec is None and st.step_stall_timeout_sec_declared_zero)
                    else st.stall_timeout_sec
                )
            if st.max_retries or has_nonzero_default_retries:
                sdoc["max_retries"] = st.max_retries
            if st.output_schema is not None:
                sdoc["output_schema"] = dict(st.output_schema)
        elif st.type == "shell":
            if st.argv is not None:
                sdoc["argv"] = list(st.argv)
            if st.command is not None:
                sdoc["command"] = st.command
            if st.cwd:
                sdoc["cwd"] = st.cwd
            elif defs.get("cwd") is not None:
                sdoc["cwd"] = None
            sdoc["timeout_sec"] = st.timeout_sec
            if st.max_retries or has_nonzero_default_retries:
                sdoc["max_retries"] = st.max_retries
            if st.parse_json:
                sdoc["parse_json"] = True
            if st.allow_exit_codes != (0,):
                sdoc["allow_exit_codes"] = list(st.allow_exit_codes)
            if st.output_schema is not None:
                sdoc["output_schema"] = dict(st.output_schema)
        elif st.type == "http":
            if st.method is not None:
                sdoc["method"] = st.method
            if st.url is not None:
                sdoc["url"] = st.url
            if st.headers is not None:
                sdoc["headers"] = dict(st.headers)
            if st.body is not None:
                sdoc["body"] = st.body
            sdoc["timeout_sec"] = st.timeout_sec
            if st.max_retries or has_nonzero_default_retries:
                sdoc["max_retries"] = st.max_retries
            if st.expect_status != (200,):
                sdoc["expect_status"] = list(st.expect_status)
            if st.parse_json is False:
                sdoc["parse_json"] = False
            if st.output_schema is not None:
                sdoc["output_schema"] = dict(st.output_schema)
        if st.reopen_on is not None:
            sdoc["reopen_on"] = st.reopen_on.to_dict()
        if st.prompt:
            sdoc["prompt"] = st.prompt
        if st.type == "gate" and st.options:
            sdoc["options"] = [
                {
                    "label": o.label,
                    **({"description": o.description} if o.description else {}),
                    **({"value": o.value} if o.value is not None else {}),
                }
                for o in st.options
            ]
        if st.x is not None and st.y is not None:
            sdoc["x"] = st.x
            sdoc["y"] = st.y
        steps_list.append(sdoc)
    doc["steps"] = steps_list
    return doc


def serialize_workflow_yaml(spec: WorkflowSpec) -> str:
    """Render a WorkflowSpec into clean canonical YAML."""
    doc = spec_to_yaml_dict(spec)
    return yaml.dump(
        doc,
        Dumper=_BlockDumper,
        allow_unicode=True,
        sort_keys=False,
        width=100,
        default_flow_style=False,
    )


def _clean_draft_step(raw_step: Any) -> Any:
    if not isinstance(raw_step, Mapping):
        return raw_step
    sdoc: Dict[str, Any] = {}
    st_type = str(raw_step.get("type") or "auto")
    for key in ("id", "title", "type", "needs", "when", "safety", "allow_auto_write", "required_gate"):
        if key in raw_step and raw_step[key] is not None:
            if key == "when" and not str(raw_step[key]).strip():
                continue
            if key == "allow_auto_write" and not raw_step[key]:
                continue
            sdoc[key] = raw_step[key]
    if is_agent_step_type(st_type):
        for key in ("worker_kind", "effort", "model", "cwd", "machine", "skills", "timeout_sec", "stall_timeout_sec", "max_retries", "output_schema"):
            if key not in raw_step:
                continue
            val = raw_step[key]
            if key in ("model", "cwd", "machine") and (val is None or (isinstance(val, str) and not val.strip())):
                continue
            if key == "skills" and not val:
                continue
            if key == "max_retries" and not val:
                continue
            if key == "output_schema" and val is None:
                continue
            sdoc[key] = val
    elif st_type == "shell":
        for key in ("argv", "command", "cwd", "timeout_sec", "max_retries", "parse_json", "allow_exit_codes", "output_schema"):
            if key in raw_step and raw_step[key] is not None:
                sdoc[key] = raw_step[key]
    elif st_type == "http":
        for key in ("method", "url", "headers", "body", "timeout_sec", "max_retries", "expect_status", "parse_json", "output_schema"):
            if key in raw_step and raw_step[key] is not None:
                sdoc[key] = raw_step[key]
    if raw_step.get("reopen_on") is not None:
        sdoc["reopen_on"] = raw_step["reopen_on"]
    if raw_step.get("prompt") is not None and raw_step.get("prompt") != "":
        sdoc["prompt"] = raw_step["prompt"]
    if st_type == "gate" and isinstance(raw_step.get("options"), list):
        opts = []
        for o in raw_step["options"]:
            if isinstance(o, Mapping):
                entry: Dict[str, Any] = {"label": o.get("label", "")}
                if o.get("description"):
                    entry["description"] = o["description"]
                if o.get("value") is not None and str(o.get("value")).strip():
                    entry["value"] = o["value"]
                opts.append(entry)
            else:
                opts.append(o)
        sdoc["options"] = opts
    if raw_step.get("x") is not None:
        sdoc["x"] = raw_step["x"]
    if raw_step.get("y") is not None:
        sdoc["y"] = raw_step["y"]
    # Preserve any unrecognized authoring keys so user data is never silently dropped
    for k, v in raw_step.items():
        if k not in sdoc and k not in ("when", "model", "cwd", "machine", "skills", "max_retries", "output_schema", "options", "prompt", "worker_kind", "effort", "timeout_sec", "x", "y"):
            sdoc[k] = v
    return sdoc


def serialize_workflow_draft_yaml(raw: Any) -> Optional[str]:
    """Best-effort YAML serialization for an unvalidated/in-progress workflow dict.

    Used when the visual DAG editor switches to YAML view while validation errors exist,
    so the user never sees stale pre-edit YAML or accidentally overwrites DAG edits.
    """
    if not isinstance(raw, Mapping):
        return None
    doc: Dict[str, Any] = {}
    for key in ("id", "name", "version", "status", "execution_mode", "description", "tags"):
        if key in raw and raw[key] is not None and raw[key] != "":
            if key == "tags" and not raw[key]:
                continue
            if key == "status" and raw[key] == "active":
                continue
            if key == "execution_mode" and raw[key] == "autonomous":
                continue
            doc[key] = raw[key]
    if isinstance(raw.get("inputs"), Mapping) and raw["inputs"]:
        inputs_obj: Dict[str, Any] = {}
        for iname, icfg in raw["inputs"].items():
            if isinstance(icfg, Mapping):
                entry: Dict[str, Any] = {}
                for k in ("type", "required", "default", "enum", "description"):
                    if k not in icfg or icfg[k] is None:
                        continue
                    if k == "required" and not icfg[k]:
                        continue
                    if k == "description" and icfg[k] == "":
                        continue
                    entry[k] = icfg[k]
                inputs_obj[str(iname)] = entry
            else:
                inputs_obj[str(iname)] = icfg
        doc["inputs"] = inputs_obj
    if isinstance(raw.get("defaults"), Mapping) and raw["defaults"]:
        doc["defaults"] = dict(raw["defaults"])
    if isinstance(raw.get("steps"), list):
        doc["steps"] = [_clean_draft_step(st) for st in raw["steps"]]
    for k, v in raw.items():
        if k not in doc and k not in ("source_path", "topo_order", "inputs", "defaults", "steps", "tags", "description"):
            doc[k] = v
    try:
        return yaml.dump(
            doc,
            Dumper=_BlockDumper,
            allow_unicode=True,
            sort_keys=False,
            width=100,
            default_flow_style=False,
        )
    except Exception:
        return None


def compute_dag_layout(spec: WorkflowSpec) -> Dict[str, Any]:
    """Compute topological layering, parallel metrics, and edge descriptors for DAG rendering."""
    spec_map = spec.step_map()
    layer_of: Dict[str, int] = {}
    for sid in spec.topo_order:
        st = spec_map[sid]
        if not st.needs:
            layer_of[sid] = 0
        else:
            layer_of[sid] = max(layer_of[dep] for dep in st.needs) + 1

    max_layer = max(layer_of.values(), default=0)
    layers: List[List[str]] = [[] for _ in range(max_layer + 1)]
    # Preserve authored step order within each layer for stable visual layout.
    for st in spec.steps:
        layers[layer_of[st.id]].append(st.id)

    edges: List[Dict[str, Any]] = []
    for st in spec.steps:
        for dep in st.needs:
            edges.append(
                {
                    "from": dep,
                    "to": st.id,
                    "when": st.when,
                    "conditional": bool(st.when),
                }
            )

    parallel_layers = sum(1 for row in layers if len(row) > 1)
    max_layer_width = max((len(row) for row in layers), default=0)
    gate_count = sum(1 for st in spec.steps if st.type == "gate")
    auto_count = len(spec.steps) - gate_count
    shell_count = sum(1 for st in spec.steps if st.type == "shell")
    http_count = sum(1 for st in spec.steps if st.type == "http")
    agent_count = sum(1 for st in spec.steps if is_agent_step_type(st.type))
    conditional_edges = sum(1 for e in edges if e["conditional"])
    reopen_edges = [
        {
            "from": st.id,
            "to": st.reopen_on.target,
            "when": st.reopen_on.when,
            "max_loops": st.reopen_on.max_loops,
        }
        for st in spec.steps
        if st.reopen_on is not None
    ]

    return {
        "layers": layers,
        "layer_of": layer_of,
        "edges": edges,
        "reopen_edges": reopen_edges,
        "stats": {
            "total_steps": len(spec.steps),
            "auto_steps": auto_count,
            "agent_steps": agent_count,
            "shell_steps": shell_count,
            "http_steps": http_count,
            "gate_steps": gate_count,
            "layer_count": len(layers),
            "parallel_layers": parallel_layers,
            "max_parallelism": max_layer_width,
            "max_layer_width": max_layer_width,
            "conditional_edges": conditional_edges,
        },
    }


def load_workflow_file(
    path: Path,
    *,
    default_worker_kind: str = "claude",
    default_effort: str = "high",
    default_timeout_sec: Optional[int] = None,
    default_stall_timeout_sec: Optional[int] = DEFAULT_AGENT_STALL_TIMEOUT_SEC,
    allow_symlink: bool = False,
) -> WorkflowSpec:
    expanded = path.expanduser()
    if not allow_symlink and expanded.is_symlink():
        raise WorkflowValidationError(f"拒绝读取符号链接工作流文件: {expanded}")
    resolved = expanded.resolve()
    if not resolved.is_file():
        raise WorkflowValidationError(f"工作流文件不存在: {resolved}")
    try:
        raw_text = resolved.read_text(encoding="utf-8")
        data = _strict_yaml_load(raw_text)
    except yaml.YAMLError as exc:
        raise WorkflowValidationError(_format_yaml_error(exc, source=str(resolved))) from exc
    except (OSError, UnicodeDecodeError) as exc:
        raise WorkflowValidationError(f"解析 YAML 失败 ({resolved}): {exc}") from exc
    return parse_workflow_dict(
        data,
        source_path=str(resolved),
        default_worker_kind=default_worker_kind,
        default_effort=default_effort,
        default_timeout_sec=default_timeout_sec,
        default_stall_timeout_sec=default_stall_timeout_sec,
        _from_yaml=True,
    )


def discover_workflows(
    workflows_dir: Path,
    *,
    default_worker_kind: str = "claude",
    default_effort: str = "high",
    default_timeout_sec: Optional[int] = None,
    default_stall_timeout_sec: Optional[int] = DEFAULT_AGENT_STALL_TIMEOUT_SEC,
    include_archived: bool = True,
) -> Tuple[List[WorkflowSpec], List[Dict[str, str]]]:
    """Scan workflows_dir for non-symlink *.yaml/*.yml files, returning (valid_specs, errors)."""
    valid: List[WorkflowSpec] = []
    errors: List[Dict[str, str]] = []
    if not workflows_dir.is_dir():
        return valid, errors

    files = sorted(
        p
        for p in workflows_dir.iterdir()
        if p.suffix.lower() in (".yaml", ".yml") and not p.name.startswith(".")
    )
    seen_ids: Dict[str, str] = {}
    for fpath in files:
        if fpath.is_symlink():
            errors.append({"path": str(fpath), "error": "拒绝加载符号链接工作流文件"})
            continue
        if not fpath.is_file():
            continue
        try:
            spec = load_workflow_file(
                fpath,
                default_worker_kind=default_worker_kind,
                default_effort=default_effort,
                default_timeout_sec=default_timeout_sec,
                default_stall_timeout_sec=default_stall_timeout_sec,
                allow_symlink=False,
            )
            if spec.id in seen_ids:
                errors.append(
                    {
                        "path": str(fpath),
                        "error": f"工作流 id {spec.id!r} 与 {seen_ids[spec.id]} 重复",
                    }
                )
                continue
            seen_ids[spec.id] = str(fpath)
            if include_archived or spec.status != "archived":
                valid.append(spec)
        except WorkflowValidationError as exc:
            errors.append({"path": str(fpath), "error": str(exc)})
    return valid, errors


def find_workflow(
    workflows_dir: Path,
    wf_ref: str,
    *,
    default_worker_kind: str = "claude",
    default_effort: str = "high",
    default_timeout_sec: Optional[int] = None,
    default_stall_timeout_sec: Optional[int] = DEFAULT_AGENT_STALL_TIMEOUT_SEC,
    allow_file_path: bool = True,
) -> WorkflowSpec:
    """Resolve a workflow by internal content id (or direct YAML file path for CLI)."""
    if allow_file_path:
        cand = Path(wf_ref).expanduser()
        if cand.is_file() and not cand.is_symlink():
            return load_workflow_file(
                cand,
                default_worker_kind=default_worker_kind,
                default_effort=default_effort,
                default_timeout_sec=default_timeout_sec,
                default_stall_timeout_sec=default_stall_timeout_sec,
            )

    # Always resolve managed workflows strictly by internal parsed `id:` (never filename mismatch).
    valid, _ = discover_workflows(
        workflows_dir,
        default_worker_kind=default_worker_kind,
        default_effort=default_effort,
        default_timeout_sec=default_timeout_sec,
        default_stall_timeout_sec=default_stall_timeout_sec,
    )
    for spec in valid:
        if spec.id == wf_ref:
            return spec
    raise WorkflowValidationError(f"未找到工作流 {wf_ref!r}（目录: {workflows_dir}）")

#!/usr/bin/env python3
"""Collie Workflow Runner CLI (`collie-wf`)."""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Any, Dict, List, Mapping, Optional, Sequence

sys.dont_write_bytecode = True

_ROOT = Path(__file__).resolve().parent
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

# Ensure user site-packages remain discoverable under isolated Collie profiles where HOME is overridden.
try:
    import yaml as _yaml  # noqa: F401
except ModuleNotFoundError:
    import pwd
    _pw_home = Path(pwd.getpwuid(os.getuid()).pw_dir)
    _py_ver = f"{sys.version_info.major}.{sys.version_info.minor}"
    for _user_site in (
        _pw_home / ".local" / "lib" / f"python{_py_ver}" / "site-packages",
        _pw_home / "Library" / "Python" / _py_ver / "lib" / "python" / "site-packages",
    ):
        if _user_site.is_dir() and str(_user_site) not in sys.path:
            sys.path.append(str(_user_site))

from workflow_runner import __version__
from workflow_runner.config import ConfigError, load_config
from workflow_runner.drafts import (
    DraftError,
    DraftValidationError,
    approve_draft,
    archive_workflow,
    build_run_url,
    collect_from_topic,
    create_draft,
    diff_draft,
    discard_draft,
    list_drafts,
    patch_draft,
    reject_draft,
)
from workflow_runner.engine import EngineConflictError, EngineError, WorkflowEngine
from workflow_runner.engines import discover_engines
from workflow_runner.executor import reconcile_cancelled_worker_stops, stop_cancelled_workers, stop_workers
from workflow_runner.expressions import ExpressionError
from workflow_runner.hook import notify_router
from workflow_runner.paths import RuntimePaths, resolve_paths
from workflow_runner.render import (
    format_run_status,
    format_workflow_inspect,
    render_collie_steps,
)
from workflow_runner.schema import (
    VALID_RUN_STATUSES,
    InputValidationError,
    WorkflowValidationError,
    collect_workflow_warnings,
    discover_workflows,
    find_workflow,
    load_workflow_file,
)


def _emit_json(obj: Any) -> None:
    print(json.dumps(obj, ensure_ascii=False, indent=2))


def _resolve_cli_paths(args: argparse.Namespace) -> RuntimePaths:
    raw_state = getattr(args, "state_dir", None)
    state_path = Path(raw_state).expanduser() if raw_state else None
    return resolve_paths(state_dir=state_path)


def _build_cli_engine(args: argparse.Namespace) -> WorkflowEngine:
    paths = _resolve_cli_paths(args)
    cfg = load_config(paths)
    return WorkflowEngine(paths=paths, config=cfg)


def _is_daemon_dispatcher_active(paths: RuntimePaths) -> bool:
    """Detect whether a verified live daemon for `paths.state_dir` confirms an active dispatcher."""
    try:
        import service as _service

        return bool(_service.is_dispatcher_active(paths))
    except Exception:
        return False


def _maybe_notify_router(
    engine: WorkflowEngine,
    *,
    action: str,
    run_id: str,
    action_result: Mapping[str, Any],
    no_notify: bool = False,
    idempotency_key: Optional[str] = None,
) -> Dict[str, Any]:
    if no_notify:
        return {
            "dispatched": False,
            "skipped": True,
            "action": action,
            "reason": "disabled_by_cli",
        }
    try:
        detail = engine.get_status(
            run_id, include_events=False, _skip_advance=True, readonly=True
        )
    except Exception as exc:
        return {
            "dispatched": False,
            "action": action,
            "error": str(exc),
        }
    dispatcher_active = _is_daemon_dispatcher_active(engine.paths)
    return notify_router(
        engine.paths.collie_dir,
        action=action,
        run_detail=detail,
        action_result=action_result,
        idempotency_key=idempotency_key,
        dispatcher_active=dispatcher_active,
    )


def _format_hook_status(hook: Mapping[str, Any]) -> str:
    if hook.get("dispatched"):
        trig = f" (trigger={hook['trigger']})" if hook.get("trigger") is not None else ""
        return f"Router Hook: dispatched{trig}"
    if hook.get("skipped"):
        return f"Router Hook: skipped ({hook.get('reason') or 'skipped'})"
    detail = hook.get("error") or hook.get("reason") or "unavailable"
    return f"Router Hook: not dispatched ({detail})"


_EVENT_PRIORITY_KEYS = (
    "choice",
    "note",
    "error",
    "reason",
    "worker",
    "worker_name",
    "attempt",
    "max_retries",
    "timeout_sec",
    "elapsed_sec",
    "summary",
    "reset_steps",
    "previous_status",
    "draining_steps",
    "when",
    "forced",
    "refreshed_spec",
    "drained_while_paused",
    "output_validation_skipped",
)


def _format_event_payload(payload: Any) -> str:
    if not isinstance(payload, Mapping) or not payload:
        return ""
    parts: List[str] = []
    seen = set()

    def _append_kv(k: str, v: Any) -> None:
        if v is None or v == "" or v == []:
            return
        if isinstance(v, bool):
            val_str = "true" if v else "false"
        elif isinstance(v, (int, float)):
            val_str = str(v)
        elif isinstance(v, str):
            trimmed = " ".join(v.split())
            if len(trimmed) > 120:
                trimmed = trimmed[:117] + "..."
            val_str = repr(trimmed)
        else:
            raw = json.dumps(v, ensure_ascii=False)
            if len(raw) > 140:
                raw = raw[:137] + "..."
            val_str = raw
        parts.append(f"{k}={val_str}")

    for k in _EVENT_PRIORITY_KEYS:
        if k in payload:
            seen.add(k)
            _append_kv(k, payload[k])
    for k, v in payload.items():
        if k in seen or k in ("claim_id", "provided_claim_id", "request_id", "inputs", "spec_drift"):
            continue
        _append_kv(str(k), v)
    return " ".join(parts)


def _format_step_exec_attrs(step: Mapping[str, Any]) -> str:
    attrs = [
        f"safety={step['safety']}",
        f"worker={step['worker_kind']}",
        f"effort={step['effort']}",
    ]
    if step.get("model"):
        attrs.append(f"model={step['model']}")
    if step.get("cwd"):
        attrs.append(f"cwd={step['cwd']}")
    if step.get("machine"):
        attrs.append(f"machine={step['machine']}")
    if step.get("skills"):
        attrs.append(f"skills=[{', '.join(step['skills'])}]")
    return " ".join(attrs)


def _parse_kv_pairs(pairs: Sequence[str], input_json: Optional[str]) -> Dict[str, Any]:
    inputs: Dict[str, Any] = {}
    if input_json:
        raw_str = input_json.strip()
        if raw_str.startswith("@"):
            fpath = Path(raw_str[1:]).expanduser()
            raw_str = fpath.read_text(encoding="utf-8")
        try:
            loaded = json.loads(raw_str)
        except ValueError as exc:
            raise InputValidationError(f"--input-json 解析失败: {exc}") from exc
        if not isinstance(loaded, dict):
            raise InputValidationError("--input-json 顶层必须为 JSON 对象")
        inputs.update(loaded)

    for item in pairs:
        if "=" not in item:
            raise InputValidationError(f"入参格式必须为 key=value，收到: {item!r}")
        k, v = item.split("=", 1)
        k = k.strip()
        if not k:
            raise InputValidationError(f"入参键不能为空: {item!r}")
        inputs[k] = v
    return inputs


def _parse_output_json(raw: Optional[str], output_file: Optional[str]) -> Optional[Any]:
    if raw and output_file:
        raise EngineError("不能同时指定 --output-json 与 --output-file")
    if output_file:
        fpath = Path(output_file).expanduser()
        try:
            return json.loads(fpath.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise EngineError(f"读取 --output-file 失败 ({fpath}): {exc}") from exc
    if raw:
        s = raw.strip()
        if s.startswith("@"):
            fpath = Path(s[1:]).expanduser()
            try:
                return json.loads(fpath.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                raise EngineError(f"读取 --output-json 文件失败 ({fpath}): {exc}") from exc
        try:
            return json.loads(s)
        except ValueError as exc:
            raise EngineError(f"--output-json 不是合法 JSON: {exc}") from exc
    return None


def _cmd_ls(args: argparse.Namespace) -> int:
    paths = _resolve_cli_paths(args)
    cfg = load_config(paths)
    specs, errors = discover_workflows(
        cfg.workflows_dir,
        default_worker_kind=cfg.default_worker_kind,
        default_effort=cfg.default_effort,
        default_timeout_sec=cfg.default_timeout_sec,
        default_stall_timeout_sec=cfg.default_stall_timeout_sec,
    )
    if args.json:
        _emit_json(
            {
                "workflows_dir": str(cfg.workflows_dir),
                "workflows": [
                    {
                        "id": s.id,
                        "name": s.name,
                        "version": s.version,
                        "description": s.description,
                        "steps": len(s.steps),
                        "gates": sum(1 for st in s.steps if st.type == "gate"),
                        "tags": list(s.tags),
                        "source_path": s.source_path,
                    }
                    for s in specs
                ],
                "errors": errors,
            }
        )
        return 0

    if not specs and not errors:
        print(f"No workflows found in {cfg.workflows_dir}")
        return 0

    if specs:
        print(f"{'ID':<26} {'VERSION':<9} {'STEPS':<7} {'NAME'}")
        for s in specs:
            gates = sum(1 for st in s.steps if st.type == "gate")
            step_lbl = f"{len(s.steps)}({gates}g)" if gates else str(len(s.steps))
            print(f"{s.id:<26} {s.version:<9} {step_lbl:<7} {s.name}")
    if errors:
        print(f"\nInvalid workflow files ({len(errors)}):", file=sys.stderr)
        for err in errors:
            print(f"  - {err['path']}: {err['error']}", file=sys.stderr)
    return 0


def _cmd_inspect(args: argparse.Namespace) -> int:
    paths = _resolve_cli_paths(args)
    cfg = load_config(paths)
    spec = find_workflow(
        cfg.workflows_dir,
        args.wf_id,
        default_worker_kind=cfg.default_worker_kind,
        default_effort=cfg.default_effort,
        default_timeout_sec=cfg.default_timeout_sec,
        default_stall_timeout_sec=cfg.default_stall_timeout_sec,
    )
    if args.json:
        _emit_json(spec.to_dict())
    else:
        print(format_workflow_inspect(spec))
    return 0


def _cmd_validate(args: argparse.Namespace) -> int:
    paths = _resolve_cli_paths(args)
    cfg = load_config(paths)
    if args.path:
        target = Path(args.path).expanduser().resolve()
        if target.is_dir():
            specs, errors = discover_workflows(
                target,
                default_worker_kind=cfg.default_worker_kind,
                default_effort=cfg.default_effort,
                default_timeout_sec=cfg.default_timeout_sec,
        default_stall_timeout_sec=cfg.default_stall_timeout_sec,
            )
            ok = len(errors) == 0
        else:
            specs = []
            errors = []
            try:
                specs.append(
                    load_workflow_file(
                        target,
                        default_worker_kind=cfg.default_worker_kind,
                        default_effort=cfg.default_effort,
                        default_timeout_sec=cfg.default_timeout_sec,
                        default_stall_timeout_sec=cfg.default_stall_timeout_sec,
                    )
                )
                ok = True
            except WorkflowValidationError as exc:
                errors.append({"path": str(target), "error": str(exc), "errors": list(exc.errors)})
                ok = False
    else:
        specs, errors = discover_workflows(
            cfg.workflows_dir,
            default_worker_kind=cfg.default_worker_kind,
            default_effort=cfg.default_effort,
            default_timeout_sec=cfg.default_timeout_sec,
        default_stall_timeout_sec=cfg.default_stall_timeout_sec,
        )
        ok = len(errors) == 0

    all_warnings: List[Dict[str, Any]] = []
    valid_entries: List[Dict[str, Any]] = []
    for s in specs:
        wlist = collect_workflow_warnings(s)
        valid_entries.append(
            {
                "id": s.id,
                "version": s.version,
                "steps": len(s.steps),
                "path": s.source_path,
                "warnings": wlist,
            }
        )
        for wmsg in wlist:
            all_warnings.append({"id": s.id, "path": s.source_path, "warning": wmsg})

    payload = {
        "ok": ok,
        "valid_count": len(specs),
        "error_count": len(errors),
        "warning_count": len(all_warnings),
        "valid": valid_entries,
        "warnings": all_warnings,
        "errors": errors,
    }
    if args.json:
        _emit_json(payload)
    else:
        for s in specs:
            print(f"OK   {s.id} (v{s.version}, {len(s.steps)} steps) — {s.source_path}")
        for w in all_warnings:
            print(f"WARN {w['id']}: {w['warning']}", file=sys.stderr)
        for err in errors:
            print(f"FAIL {err['path']}: {err['error']}", file=sys.stderr)
        if not specs and not errors:
            print(f"No workflow files found in {cfg.workflows_dir}")
    return 0 if ok else 1


def _print_dry_run_plan(plan: Mapping[str, Any]) -> None:
    print(f"[DRY-RUN] Workflow: {plan['workflow_id']} ({plan['workflow_name']}) v{plan['workflow_version']}")
    if plan.get("rerun_of"):
        print(f"Rerun Of: {plan['rerun_of']}")
    if plan.get("inputs"):
        kv = ", ".join(f"{k}={v!r}" for k, v in plan["inputs"].items())
        print(f"Inputs:   {kv}")
    print(f"Steps:    {' -> '.join(plan['topo_order'])}")
    if plan.get("skipped_steps"):
        print("\nSkipped Steps:")
        for s in plan["skipped_steps"]:
            print(f"  - {s['step_id']} ({s['title']}): {s['reason']}")
    if plan.get("ready_steps"):
        print(f"\nFirst-Layer Ready Steps ({len(plan['ready_steps'])}):")
        for s in plan["ready_steps"]:
            print(
                f"\n=== STEP {s['step_id']} ({s['title']}) ===\n"
                f"{_format_step_exec_attrs(s)}\n"
                f"timeout={s['timeout_sec']}s max_retries={s['max_retries']}\n"
                f"--- PROMPT ---\n{s['rendered_prompt']}\n--- END PROMPT ---"
            )
    if plan.get("waiting_gates"):
        print(f"\nFirst-Layer Waiting Gates ({len(plan['waiting_gates'])}):")
        for g in plan["waiting_gates"]:
            opts = " | ".join(o["label"] for o in g["options"])
            print(f"\n=== GATE {g['step_id']} ({g['title']}) ===\noptions: {opts}\n{g['prompt']}")
    print("\n(Dry-run complete: no database or filesystem changes were made.)")


def _load_json_arg(raw: str, label: str) -> Any:
    """Read JSON from '-', '@path', an existing file path, or an inline JSON string."""
    s = (raw or "").strip()
    if s == "-":
        text = sys.stdin.read()
    elif s.startswith("@"):
        fpath = Path(s[1:]).expanduser()
        try:
            text = fpath.read_text(encoding="utf-8")
        except OSError as exc:
            raise DraftError(f"读取 {label} 文件失败 ({fpath}): {exc}", code="io_error") from exc
    else:
        # Check if raw looks like inline JSON first, else check existing file path
        if s.startswith("{") or s.startswith("["):
            text = s
        else:
            cand = Path(s).expanduser()
            if cand.is_file():
                try:
                    text = cand.read_text(encoding="utf-8")
                except OSError as exc:
                    raise DraftError(f"读取 {label} 文件失败 ({cand}): {exc}", code="io_error") from exc
            else:
                text = s
    try:
        return json.loads(text)
    except ValueError as exc:
        raise DraftError(f"{label} 不是合法 JSON: {exc}", code="invalid_json") from exc


def _cmd_start(args: argparse.Namespace) -> int:
    engine = _build_cli_engine(args)
    raw_inputs = _parse_kv_pairs(args.inputs, args.input_json)
    if args.dry_run:
        plan = engine.dry_run_start(args.wf_id, raw_inputs, run_id=args.run_id)
        if args.json:
            _emit_json(plan)
        else:
            _print_dry_run_plan(plan)
        return 0

    clean_topic: Optional[str] = None
    topic = getattr(args, "topic", None)
    if isinstance(topic, str) and topic.strip():
        clean_topic = topic.strip()

    result = engine.start(args.wf_id, raw_inputs, run_id=args.run_id, topic=clean_topic)
    result["run_url"] = build_run_url(engine.paths.collie_dir, result["run_id"])
    hook = _maybe_notify_router(
        engine,
        action="start",
        run_id=result["run_id"],
        action_result=result,
        no_notify=args.no_notify,
    )
    result["hook"] = hook
    if args.json:
        _emit_json(result)
        return 0

    print(f"Started Run: {result['run_id']}")
    print(f"Workflow:    {result['workflow_id']} ({result['workflow_name']}) v{result['workflow_version']}")
    print(f"Status:      {result['status']}")
    print(f"RunDir:      {result['run_dir']}")
    print(f"RunURL:      {result['run_url']}")
    if result["ready_steps"]:
        ids = ", ".join(s["step_id"] for s in result["ready_steps"])
        print(f"Ready Steps: {ids}")
    if result["waiting_gates"]:
        ids = ", ".join(g["step_id"] for g in result["waiting_gates"])
        print(f"Waiting Gates: {ids}")
    print(_format_hook_status(hook))
    return 0


def _cmd_rerun(args: argparse.Namespace) -> int:
    engine = _build_cli_engine(args)
    if args.dry_run:
        plan = engine.rerun(args.run_id, run_id=args.new_run_id, dry_run=True)
        if args.json:
            _emit_json(plan)
        else:
            _print_dry_run_plan(plan)
        return 0

    result = engine.rerun(args.run_id, run_id=args.new_run_id)
    hook = _maybe_notify_router(
        engine,
        action="start",
        run_id=result["run_id"],
        action_result=result,
        no_notify=args.no_notify,
    )
    result["hook"] = hook
    if args.json:
        _emit_json(result)
        return 0

    print(f"Reran Run:   {result['run_id']} (from {result['rerun_of']})")
    print(f"Workflow:    {result['workflow_id']} ({result['workflow_name']}) v{result['workflow_version']}")
    print(f"Status:      {result['status']}")
    print(f"RunDir:      {result['run_dir']}")
    if result["ready_steps"]:
        ids = ", ".join(s["step_id"] for s in result["ready_steps"])
        print(f"Ready Steps: {ids}")
    if result["waiting_gates"]:
        ids = ", ".join(g["step_id"] for g in result["waiting_gates"])
        print(f"Waiting Gates: {ids}")
    print(_format_hook_status(hook))
    return 0


def _cmd_next(args: argparse.Namespace) -> int:
    engine = _build_cli_engine(args)
    result = engine.next(args.run_id)
    if args.json:
        _emit_json(result)
        return 0

    print(f"Run: {result['run_id']} ({result['workflow_id']})  Status: {result['status']}")
    if result["running_steps"]:
        print("\nRunning Steps:")
        for s in result["running_steps"]:
            to = " [TIMED_OUT]" if s["timed_out"] else ""
            print(
                f"  - {s['step_id']} ({s['title']}) worker={s['worker_name'] or '-'} "
                f"attempt={s['attempt']} elapsed={s['elapsed_sec']}s{to}"
            )
    if result["ready_steps"]:
        print(f"\nReady Steps ({len(result['ready_steps'])}):")
        for s in result["ready_steps"]:
            print(
                f"\n=== STEP {s['step_id']} ({s['title']}) ===\n"
                f"{_format_step_exec_attrs(s)}\n"
                f"attempt={s['next_attempt']}/{s['max_retries'] + 1} timeout={s['timeout_sec']}s\n"
                f"artifact_path={s['artifact_path']}\n"
                f"--- PROMPT ---\n{s['rendered_prompt']}\n--- END PROMPT ---"
            )
    if result["waiting_gates"]:
        print(f"\nWaiting Gates ({len(result['waiting_gates'])}):")
        for g in result["waiting_gates"]:
            opts = " | ".join(o["label"] for o in g["options"])
            print(
                f"\n=== GATE {g['step_id']} ({g['title']}) ===\n"
                f"options: {opts}\n"
                f"{g['prompt']}"
            )
    if not result["ready_steps"] and not result["waiting_gates"] and not result["running_steps"]:
        print("No pending actionable steps.")
    return 0


def _cmd_step_start(args: argparse.Namespace) -> int:
    engine = _build_cli_engine(args)
    result = engine.step_start(args.run_id, args.step_id, worker=args.worker)
    if args.json:
        _emit_json(result)
    else:
        print(
            f"Step started: {result['run_id']}/{result['step_id']} "
            f"(attempt={result['attempt']}, worker={result['worker_name'] or '-'}, claim={result['claim_id']})"
        )
    return 0


def _cmd_step_done(args: argparse.Namespace) -> int:
    engine = _build_cli_engine(args)
    output_data = _parse_output_json(args.output_json, args.output_file)
    result = engine.step_done(
        args.run_id,
        args.step_id,
        summary=args.summary,
        output_data=output_data,
        claim_id=args.claim_id,
        force=args.force,
        validate_output=not args.no_validate_output,
    )
    if args.json:
        _emit_json(result)
    else:
        print(f"Step completed: {result['run_id']}/{result['step_id']} -> run_status={result['run_status']}")
        if result["ready_steps"]:
            print(f"Next ready: {', '.join(result['ready_steps'])}")
        if result["waiting_gates"]:
            print(f"Waiting gate: {', '.join(result['waiting_gates'])}")
    return 0


def _cmd_step_fail(args: argparse.Namespace) -> int:
    engine = _build_cli_engine(args)
    result = engine.step_fail(
        args.run_id,
        args.step_id,
        error=args.error,
        no_retry=args.no_retry,
        claim_id=args.claim_id,
        force=args.force,
    )
    if args.json:
        _emit_json(result)
    else:
        if result["retry_scheduled"]:
            print(
                f"Step failed & requeued for retry: {result['run_id']}/{result['step_id']} "
                f"(attempt {result['attempt']}/{result['max_retries'] + 1}, error={result['error']})"
            )
        else:
            print(
                f"Step failed permanently: {result['run_id']}/{result['step_id']} "
                f"(run_status={result['run_status']}, error={result['error']})"
            )
    return 0


def _cmd_gate_decide(args: argparse.Namespace) -> int:
    engine = _build_cli_engine(args)
    result = engine.gate_decide(
        args.run_id,
        args.step_id,
        choice=args.choice,
        note=args.note,
        request_id=args.request_id,
        expected_generation=args.expected_generation,
    )
    if result.get("idempotent_replay"):
        hook: Dict[str, Any] = {
            "dispatched": False,
            "skipped": True,
            "action": "gate_decide",
            "reason": "idempotent_replay",
        }
    else:
        idem = (
            f"workflow-runner:gate_decide:{args.run_id}:{args.step_id}:{args.request_id.strip()}"
            if args.request_id and args.request_id.strip()
            else None
        )
        hook = _maybe_notify_router(
            engine,
            action="gate_decide",
            run_id=args.run_id,
            action_result=result,
            no_notify=args.no_notify,
            idempotency_key=idem,
        )
    result["hook"] = hook
    if args.json:
        _emit_json(result)
    else:
        print(
            f"Gate decided: {result['run_id']}/{result['step_id']} "
            f"choice={result['choice']!r} -> run_status={result['run_status']}"
        )
        if result["ready_steps"]:
            print(f"Next ready: {', '.join(result['ready_steps'])}")
        print(_format_hook_status(hook))
    return 0


def _cmd_reopen(args: argparse.Namespace) -> int:
    engine = _build_cli_engine(args)
    result = engine.reopen(
        args.run_id,
        args.step_id,
        reason=args.reason,
        refresh_spec=args.refresh_spec,
    )
    hook_ctx = dict(result)
    if args.reason:
        hook_ctx["reason"] = args.reason.strip()
    hook = _maybe_notify_router(
        engine,
        action="reopen",
        run_id=args.run_id,
        action_result=hook_ctx,
        no_notify=args.no_notify,
    )
    result["hook"] = hook
    if args.json:
        _emit_json(result)
    else:
        print(
            f"Reopened: {result['run_id']}/{result['reopened_step']} "
            f"(reset: {', '.join(result['reset_steps'])}) -> run_status={result['run_status']}"
        )
        if result.get("spec_refreshed"):
            drift = result.get("spec_drift") or {}
            if drift.get("has_drift"):
                parts = []
                if drift.get("version"):
                    v = drift["version"]
                    parts.append(f"version {v['from']} -> {v['to']}")
                if drift.get("added_steps"):
                    parts.append(f"added={drift['added_steps']}")
                if drift.get("removed_steps"):
                    parts.append(f"removed={drift['removed_steps']}")
                if drift.get("modified_steps"):
                    mods = [f"{m['step_id']}({','.join(m['changed_fields'])})" for m in drift["modified_steps"]]
                    parts.append(f"modified=[{', '.join(mods)}]")
                print(f"Spec Refreshed (drift): {'; '.join(parts)}")
            else:
                print("Spec Refreshed: no drift detected")
        print(_format_hook_status(hook))
    return 0


def _cmd_pause(args: argparse.Namespace) -> int:
    engine = _build_cli_engine(args)
    result = engine.pause(args.run_id, reason=args.reason)
    if args.json:
        _emit_json(result)
    else:
        draining = result.get("draining_steps") or []
        suffix = f", draining={', '.join(draining)}" if draining else ""
        print(f"Run paused: {result['run_id']} (was {result['previous_status']}{suffix})")
    return 0


def _cmd_resume(args: argparse.Namespace) -> int:
    engine = _build_cli_engine(args)
    result = engine.resume(args.run_id)
    hook = _maybe_notify_router(
        engine,
        action="resume",
        run_id=args.run_id,
        action_result=result,
        no_notify=args.no_notify,
    )
    result["hook"] = hook
    if args.json:
        _emit_json(result)
    else:
        print(f"Run resumed: {result['run_id']} -> status={result['status']}")
        print(_format_hook_status(hook))
    return 0


def _cmd_cancel(args: argparse.Namespace) -> int:
    engine = _build_cli_engine(args)
    daemon_resp = None
    try:
        import service as _service

        daemon_resp = _service.request_daemon_cancel(
            engine.paths, args.run_id, reason=args.reason
        )
    except Exception:
        daemon_resp = None

    if daemon_resp is not None:
        status_code, data = daemon_resp
        if status_code == 200 and data.get("ok") and isinstance(data.get("result"), dict):
            result = dict(data["result"])
            workers_to_stop = list(result.get("stopped_workers") or [])
            if args.json:
                _emit_json(result)
            else:
                print(f"Run cancelled: {result['run_id']}")
                if workers_to_stop:
                    print(f"Stopped workers: {', '.join(workers_to_stop)}")
            return 0
        if data.get("outcome") == "unknown" or status_code >= 500:
            # Request was already transmitted to a live daemon, but receipt was lost/timed out.
            # Read-only inspect the Run status first before deciding whether local fallback is needed.
            try:
                cur_status = engine.get_status(args.run_id, readonly=True)
            except EngineError:
                cur_status = None
            if cur_status is not None:
                st_val = str(cur_status.get("status") or "")
                if st_val == "cancelled":
                    reconciled = {
                        "run_id": args.run_id,
                        "status": "cancelled",
                        "stopped_workers": [],
                        "reconciled_after_lost_receipt": True,
                        "daemon_notice": str(data.get("error") or ""),
                    }
                    if args.json:
                        _emit_json(reconciled)
                    else:
                        print(f"Run cancelled: {args.run_id} (reconciled after daemon receipt loss)")
                    return 0
                if st_val in ("completed", "failed"):
                    raise EngineConflictError(
                        f"Run {args.run_id} 已处于终态 {st_val}，无法取消"
                    )
        else:
            err_msg = str(data.get("error") or f"daemon cancel failed (HTTP {status_code})")
            if status_code == 409:
                raise EngineConflictError(err_msg)
            if 400 <= status_code < 500:
                raise EngineError(err_msg)

    result = engine.cancel(args.run_id, reason=args.reason)
    workers_to_stop = list(result.get("stopped_workers") or [])
    pending_reap = list(result.get("pending_reap_workers") or [])
    stop_results: List[Dict[str, Any]] = []
    if workers_to_stop:
        stop_results = stop_cancelled_workers(
            workers_to_stop,
            pending_reap_workers=pending_reap,
            paths=engine.paths,
            stop_fn=stop_workers,
        )
        result["worker_stop_results"] = stop_results
    if pending_reap:
        result["worker_stop_reconciliation"] = reconcile_cancelled_worker_stops(
            engine, args.run_id, result, stop_results
        )
    if args.json:
        _emit_json(result)
    else:
        print(f"Run cancelled: {result['run_id']}")
        if workers_to_stop:
            print(f"Stopped workers: {', '.join(workers_to_stop)}")
    return 0


def _cmd_status(args: argparse.Namespace) -> int:
    engine = _build_cli_engine(args)
    result = engine.get_status(args.run_id, include_events=args.events, readonly=True)
    if args.json:
        _emit_json(result)
    else:
        print(format_run_status(result))
        if args.events and result.get("events"):
            print("\nEvents:")
            for ev in result["events"]:
                sid = f" [{ev['step_id']}]" if ev.get("step_id") else ""
                detail = _format_event_payload(ev.get("payload"))
                tail = f"  {detail}" if detail else ""
                print(f"  #{ev['event_id']} {ev['created_at']} {ev['event_type']}{sid}{tail}")
    return 0


def _cmd_artifacts(args: argparse.Namespace) -> int:
    engine = _build_cli_engine(args)
    result = engine.list_artifacts(args.run_id, step_id=args.step_id)
    if args.json:
        _emit_json(result)
        return 0

    print(f"Run: {result['run_id']}  RunDir: {result['run_dir']}")
    for s in result["steps"]:
        print(f"\n[{s['step_id']}] {s['title']} ({s['status']})")
        print(f"  dir: {s['artifact_path']}")
        if not s["files"]:
            print("  (no artifacts)")
        else:
            for f in s["files"]:
                print(f"  - {f['name']} ({f['size']} bytes)  {f['path']}")
    return 0


def _cmd_runs(args: argparse.Namespace) -> int:
    if args.status and args.status not in VALID_RUN_STATUSES:
        raise InputValidationError(
            f"无效的 --status 值: {args.status!r}，可选: {', '.join(VALID_RUN_STATUSES)}"
        )
    engine = _build_cli_engine(args)
    rows = engine.list_runs(status=args.status, workflow_id=args.workflow, limit=args.limit, readonly=True)
    if args.json:
        _emit_json({"runs": rows, "count": len(rows)})
        return 0
    if not rows:
        print("No workflow runs found.")
        return 0
    print(f"{'RUN_ID':<26} {'WORKFLOW':<24} {'STATUS':<13} {'PROG':<6} {'CREATED'}")
    for r in rows:
        print(
            f"{r['run_id']:<26} {r['workflow_id']:<24} {r['status']:<13} "
            f"{r['progress']:<6} {r['created_at']}"
        )
    return 0


def _cmd_render_steps(args: argparse.Namespace) -> int:
    engine = _build_cli_engine(args)
    status_info = engine.get_status(args.run_id, readonly=True)
    print(render_collie_steps(status_info, fenced=not args.raw))
    return 0


def _cmd_rm(args: argparse.Namespace) -> int:
    engine = _build_cli_engine(args)
    result = engine.delete_run(args.run_id, force=args.force)
    if args.json:
        _emit_json(result)
    else:
        print(f"Deleted run: {result['run_id']}")
    return 0


def _print_semantic_diff(sem: Mapping[str, Any]) -> None:
    print(f"Diff ({sem['kind']}): {sem['summary']}")
    if sem.get("inputs_changed"):
        print("Inputs:")
        for ic in sem["inputs_changed"]:
            print(f"  - [{ic['op']}] {ic['name']}")
    steps_diff = sem.get("steps") or {}
    for st in steps_diff.get("added") or []:
        print(f"  + step {st['id']} ({st['type']}, safety={st['safety']})")
    for st in steps_diff.get("removed") or []:
        print(f"  - step {st['id']} ({st['type']}, safety={st['safety']})")
    for st in steps_diff.get("modified") or []:
        fields = ", ".join(c["field"] for c in st.get("changes") or [])
        print(f"  ~ step {st['id']}: {fields}")
    for esc in sem.get("safety_escalations") or []:
        print(f"  ! safety [{esc['step_id']}]: {esc.get('from')} -> {esc.get('to')} ({esc.get('reason')})")


def _cmd_archive(args: argparse.Namespace) -> int:
    paths = _resolve_cli_paths(args)
    cfg = load_config(paths)
    res = archive_workflow(paths, cfg, args.wf_id, expected_etag=args.expected_etag)
    if args.json:
        _emit_json(res)
    else:
        print(f"Archived workflow: {res['id']} (v{res['version']}) -> {res['source_path']}")
        if res.get("revision_backup"):
            print(f"Revision backup:  {res['revision_backup']}")
    return 0


def _cmd_draft_ls(args: argparse.Namespace) -> int:
    paths = _resolve_cli_paths(args)
    cfg = load_config(paths)
    res = list_drafts(paths, cfg)
    if args.json:
        _emit_json(res)
        return 0
    drafts = res["drafts"]
    if not drafts:
        print(f"No drafts found in {res['drafts_dir']}")
        return 0
    print(f"{'ID':<26} {'KIND':<8} {'STEPS':<6} {'TOPIC':<18} {'SUMMARY'}")
    for d in drafts:
        topic = (d.get("origin_topic") or "-")[:16]
        print(f"{d['id']:<26} {d['kind']:<8} {d['step_count']:<6} {topic:<18} {d['diff_summary']}")
    return 0


def _cmd_draft_create(args: argparse.Namespace) -> int:
    paths = _resolve_cli_paths(args)
    cfg = load_config(paths)
    spec_dict: Optional[Mapping[str, Any]] = None
    if args.from_json:
        loaded = _load_json_arg(args.from_json, "--from-json")
        if not isinstance(loaded, Mapping):
            raise DraftError("--from-json 顶层必须为 JSON 对象", code="invalid_json")
        spec_dict = loaded
    res = create_draft(
        paths,
        cfg,
        args.wf_id,
        spec_dict=spec_dict,
        from_active=args.from_active,
        origin_topic=args.topic,
        change_note=args.note,
        overwrite=args.overwrite,
    )
    if args.json:
        _emit_json(res)
        return 0
    print(f"Draft created: {res['id']} (etag={res['etag']})")
    print(f"Review URL:    {res['review_url']}")
    _print_semantic_diff(res["semantic_diff"])
    return 0


def _cmd_draft_patch(args: argparse.Namespace) -> int:
    paths = _resolve_cli_paths(args)
    cfg = load_config(paths)
    loaded = _load_json_arg(args.ops, "--ops")
    if isinstance(loaded, Mapping) and isinstance(loaded.get("ops"), list):
        ops_list = loaded["ops"]
    elif isinstance(loaded, list):
        ops_list = loaded
    else:
        raise DraftError("--ops 必须为 JSON 操作数组（或含 `ops` 数组的对象）", code="invalid_op")
    res = patch_draft(
        paths,
        cfg,
        args.wf_id,
        ops=ops_list,
        change_note=args.note,
        expected_etag=args.expected_etag,
    )
    if args.json:
        _emit_json(res)
        return 0
    print(f"Draft patched: {res['id']} (etag={res['etag']})")
    print(f"Review URL:    {res['review_url']}")
    _print_semantic_diff(res["semantic_diff"])
    return 0


def _cmd_draft_from_topic(args: argparse.Namespace) -> int:
    paths = _resolve_cli_paths(args)
    cfg = load_config(paths)
    res = collect_from_topic(
        paths,
        cfg,
        args.topic,
        args.wf_id,
        limit=args.limit,
        name=args.name,
        note=args.note,
        overwrite=args.overwrite,
    )
    if args.json:
        _emit_json(res)
        return 0
    traj = res["trajectory"]
    print(
        f"Draft collected from topic {traj['topic']!r}: {res['id']} "
        f"({len(traj['workers'])} workers, {len(traj['decisions'])} decisions)"
    )
    print(f"Review URL: {res['review_url']}")
    _print_semantic_diff(res["semantic_diff"])
    return 0


def _cmd_draft_diff(args: argparse.Namespace) -> int:
    paths = _resolve_cli_paths(args)
    cfg = load_config(paths)
    res = diff_draft(paths, cfg, args.wf_id)
    if args.json:
        _emit_json(res)
        return 0
    print(f"Workflow:   {res['id']} (etag={res['etag']})")
    print(f"Review URL: {res['review_url']}")
    _print_semantic_diff(res["semantic_diff"])
    if res.get("unified_diff"):
        print("\n--- Unified Diff ---")
        print(res["unified_diff"], end="")
    return 0


def _cmd_draft_approve(args: argparse.Namespace) -> int:
    paths = _resolve_cli_paths(args)
    cfg = load_config(paths)
    res = approve_draft(
        paths,
        cfg,
        args.wf_id,
        bump=args.bump,
        expected_etag=args.expected_etag,
        force=args.force,
    )
    if args.run:
        engine = WorkflowEngine(paths=paths, config=cfg)
        raw_inputs = _parse_kv_pairs(args.inputs or [], args.input_json)
        clean_topic = args.topic.strip() if isinstance(args.topic, str) and args.topic.strip() else None
        started = engine.start(res["id"], raw_inputs, topic=clean_topic, allow_file_path=False)
        started["run_url"] = build_run_url(paths.collie_dir, started["run_id"])
        hook = _maybe_notify_router(
            engine,
            action="start",
            run_id=started["run_id"],
            action_result=started,
            no_notify=args.no_notify,
        )
        started["hook"] = hook
        res["run"] = started
        res["run_url"] = started["run_url"]

    if args.json:
        _emit_json(res)
        return 0
    print(f"Approved draft -> active: {res['id']} v{res['version']} ({res['source_path']})")
    if res.get("revision_backup"):
        print(f"Revision backup: {res['revision_backup']}")
    if res.get("run"):
        print(f"Started Run:     {res['run']['run_id']} ({res['run_url']})")
    return 0


def _cmd_draft_reject(args: argparse.Namespace) -> int:
    paths = _resolve_cli_paths(args)
    cfg = load_config(paths)
    res = reject_draft(
        paths,
        cfg,
        args.wf_id,
        comment=args.comment,
        step_id=args.step_id,
        notify=not args.no_notify,
    )
    if args.json:
        _emit_json(res)
        return 0
    print(f"Rejected draft: {res['id']} (comment={res['comment']!r})")
    print(f"Review URL:     {res['review_url']}")
    print(_format_hook_status(res["hook"]))
    return 0


def _cmd_draft_discard(args: argparse.Namespace) -> int:
    paths = _resolve_cli_paths(args)
    res = discard_draft(paths, args.wf_id, expected_etag=args.expected_etag)
    if args.json:
        _emit_json(res)
    else:
        print(f"Discarded draft: {res['id']}")
    return 0


def _cmd_doctor(args: argparse.Namespace) -> int:
    paths = _resolve_cli_paths(args)
    checks: List[Dict[str, Any]] = []
    ok = True

    cfg = None
    if not paths.config_file.is_file():
        ok = False
        checks.append(
            {
                "name": "config",
                "ok": False,
                "detail": f"missing config.json: {paths.config_file}",
            }
        )
    else:
        try:
            cfg = load_config(paths)
            checks.append({"name": "config", "ok": True, "detail": str(paths.config_file)})
        except ConfigError as exc:
            ok = False
            checks.append({"name": "config", "ok": False, "detail": str(exc)})

    default_kind = cfg.default_worker_kind if cfg is not None else "claude"
    eng_info = discover_engines(default_worker_kind=default_kind, force_refresh=True)
    eng_kinds = [e["kind"] for e in eng_info["engines"]]
    eng_ok = bool(eng_kinds) and (default_kind in eng_kinds)
    if not eng_ok:
        ok = False
    checks.append(
        {
            "name": "engines",
            "ok": eng_ok,
            "source": eng_info["source"],
            "current": eng_info["current"],
            "engines": eng_kinds,
            "detail": (
                f"{len(eng_kinds)} engines via {eng_info['source']} "
                f"(current={eng_info['current']}, default={default_kind}: {', '.join(eng_kinds)})"
            ),
        }
    )

    eff_cfg = cfg
    if eff_cfg is None:
        try:
            eff_cfg = load_config(paths)
        except ConfigError:
            eff_cfg = None

    if eff_cfg is not None:
        wf_exists = eff_cfg.workflows_dir.is_dir()
        specs, errors = discover_workflows(
            eff_cfg.workflows_dir,
            default_worker_kind=eff_cfg.default_worker_kind,
            default_effort=eff_cfg.default_effort,
            default_timeout_sec=eff_cfg.default_timeout_sec,
        )
        wf_ok = wf_exists and len(errors) == 0
        if not wf_ok:
            ok = False
        checks.append(
            {
                "name": "workflows",
                "ok": wf_ok,
                "detail": f"{len(specs)} valid, {len(errors)} invalid in {eff_cfg.workflows_dir}",
                "errors": errors,
            }
        )

    db_ok = True
    db_detail = f"not yet initialized ({paths.db_path})"
    if paths.db_path.exists():
        try:
            engine = WorkflowEngine(paths=paths, config=eff_cfg) if eff_cfg else WorkflowEngine(paths=paths)
            stats = engine.store.summary_stats_readonly()
            db_detail = (
                f"SQLite ready ({stats['total_runs']} runs, "
                f"{stats['active_runs']} active, {stats['waiting_gates']} waiting gates)"
            )
        except Exception as exc:
            db_ok = False
            ok = False
            db_detail = str(exc)
    checks.append({"name": "sqlite_store", "ok": db_ok, "detail": db_detail})

    cli_ok = paths.cli_bin.is_file() and os.access(str(paths.cli_bin), os.X_OK)
    checks.append(
        {
            "name": "cli_wrapper",
            "ok": cli_ok,
            "detail": str(paths.cli_bin) if cli_ok else f"missing executable {paths.cli_bin}",
        }
    )
    if not cli_ok:
        ok = False

    from workflow_runner.executor import probe_collie_spawn_capabilities, resolve_collie_bin

    collie_bin_path = resolve_collie_bin(paths)
    spawn_caps = probe_collie_spawn_capabilities(collie_bin_path)
    no_wake_supported = bool(spawn_caps.get("no_turn_end_wake"))
    silent_supported = bool(spawn_caps.get("oneshot") and no_wake_supported)
    probed_missing_no_wake = bool(spawn_caps.get("probed") and not no_wake_supported)
    checks.append(
        {
            "name": "collie_spawn_silent_flags",
            "ok": not probed_missing_no_wake,
            "supported": silent_supported,
            "probed": bool(spawn_caps.get("probed")),
            "detail": (
                f"silent autonomous dispatch supported (--oneshot --no-turn-end-wake via {collie_bin_path})"
                if silent_supported
                else (
                    f"silent autonomous agent dispatch requires --no-turn-end-wake (missing in {collie_bin_path}; "
                    "upgrade to Collie >= 0.5.1 or use execution_mode: router_managed)"
                )
            ),
        }
    )
    if probed_missing_no_wake:
        ok = False

    payload = {"ok": ok, "version": __version__, "checks": checks}
    if args.json:
        _emit_json(payload)
    else:
        print(f"collie-wf doctor (v{__version__}) — {'healthy' if ok else 'unhealthy'}")
        for c in checks:
            mark = "OK  " if c["ok"] else "FAIL"
            print(f"  {mark} {c['name']:<14} {c['detail']}")
    return 0 if ok else 1


def build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument(
        "--state-dir",
        default=argparse.SUPPRESS,
        help="覆盖状态库与产物目录（等价于 COLLIE_WF_STATE_DIR）",
    )

    parser = argparse.ArgumentParser(
        prog="collie-wf",
        description="Collie Workflow Runner CLI — declarative DAG orchestration with atomic SQLite state & gates.",
        epilog=(
            "环境变量: COLLIE_HOME / COLLIE_DIR (Collie 配置目录), "
            "COLLIE_WF_STATE_DIR (状态库与产物目录), COLLIE_WF_WORKFLOWS_DIR (工作流 YAML 目录)"
        ),
    )
    parser.add_argument("--version", action="version", version=f"collie-wf {__version__}")
    parser.add_argument(
        "--state-dir",
        default=None,
        help="覆盖状态库与产物目录（等价于 COLLIE_WF_STATE_DIR）",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_ls = sub.add_parser("ls", parents=[common], help="列出可用工作流")
    p_ls.add_argument("--json", action="store_true", help="输出 JSON")
    p_ls.set_defaults(func=_cmd_ls)

    p_inspect = sub.add_parser("inspect", parents=[common], help="查看工作流定义、入参与 DAG 拓扑")
    p_inspect.add_argument("wf_id", help="工作流 ID 或 YAML 路径")
    p_inspect.add_argument("--json", action="store_true", help="输出 JSON")
    p_inspect.set_defaults(func=_cmd_inspect)

    p_val = sub.add_parser("validate", parents=[common], help="校验单个工作流文件或全部工作流")
    p_val.add_argument("path", nargs="?", help="可选：YAML 文件或目录路径")
    p_val.add_argument("--json", action="store_true", help="输出 JSON")
    p_val.set_defaults(func=_cmd_validate)

    p_start = sub.add_parser("start", parents=[common], help="校验入参并创建工作流 Run")
    p_start.add_argument("wf_id", help="工作流 ID 或 YAML 路径")
    p_start.add_argument("inputs", nargs="*", help="入参 k=v 列表")
    p_start.add_argument("--input-json", help="JSON 对象入参（或 @path.json）")
    p_start.add_argument("--run-id", help="自定义 Run ID（默认自动生成）")
    p_start.add_argument("--topic", help="关联来源 Topic（用于 Router 唤醒路由）")
    p_start.add_argument("--dry-run", action="store_true", help="仅校验入参并预演首层步骤，不写库")
    p_start.add_argument("--no-notify", action="store_true", help="不唤醒 Collie Router（仅写本地状态库）")
    p_start.add_argument("--json", action="store_true", help="输出 JSON")
    p_start.set_defaults(func=_cmd_start)

    p_rerun = sub.add_parser("rerun", parents=[common], help="使用已有 Run 的工作流与入参重新发起运行")
    p_rerun.add_argument("run_id", help="源 Run ID")
    p_rerun.add_argument("--run-id", dest="new_run_id", help="自定义新 Run ID（默认自动生成）")
    p_rerun.add_argument("--dry-run", action="store_true", help="仅预演重跑计划，不写库")
    p_rerun.add_argument("--no-notify", action="store_true", help="不唤醒 Collie Router（仅写本地状态库）")
    p_rerun.add_argument("--json", action="store_true", help="输出 JSON")
    p_rerun.set_defaults(func=_cmd_rerun)

    p_next = sub.add_parser("next", parents=[common], help="获取当前就绪可执行步骤（含渲染后 Prompt）或等待中的 Gate")
    p_next.add_argument("run_id", help="Run ID")
    p_next.add_argument("--json", action="store_true", help="输出 JSON")
    p_next.set_defaults(func=_cmd_next)

    p_ss = sub.add_parser("step-start", parents=[common], help="标记某就绪步骤开始执行")
    p_ss.add_argument("run_id", help="Run ID")
    p_ss.add_argument("step_id", help="步骤 ID")
    p_ss.add_argument("--worker", help="执行该步骤的 worker 名称")
    p_ss.add_argument("--json", action="store_true", help="输出 JSON")
    p_ss.set_defaults(func=_cmd_step_start)

    p_sd = sub.add_parser("step-done", parents=[common], help="标记某步骤完成并提交摘要与结构化输出")
    p_sd.add_argument("run_id", help="Run ID")
    p_sd.add_argument("step_id", help="步骤 ID")
    p_sd.add_argument("--summary", help="步骤完成摘要")
    p_sd.add_argument("--output-json", help="结构化 JSON 输出（或 @path.json）")
    p_sd.add_argument("--output-file", help="结构化 JSON 输出文件路径")
    p_sd.add_argument("--claim-id", help="必填（除非使用 --force）：step-start 返回的 claim_id，防过期回执覆盖")
    p_sd.add_argument("--force", action="store_true", help="人工强行结算（绕过 claim_id 校验并记录审计事件）")
    p_sd.add_argument("--no-validate-output", action="store_true", help="跳过 output_schema 运行时校验")
    p_sd.add_argument("--json", action="store_true", help="输出 JSON")
    p_sd.set_defaults(func=_cmd_step_done)

    p_sf = sub.add_parser("step-fail", parents=[common], help="标记步骤失败（按 max_retries 自动回退可重试）")
    p_sf.add_argument("run_id", help="Run ID")
    p_sf.add_argument("step_id", help="步骤 ID")
    p_sf.add_argument("--error", required=True, help="失败原因")
    p_sf.add_argument("--no-retry", action="store_true", help="跳过自动重试，直接标为 failed")
    p_sf.add_argument("--claim-id", help="必填（除非使用 --force）：step-start 返回的 claim_id")
    p_sf.add_argument("--force", action="store_true", help="人工强行标记失败（绕过 claim_id 校验并记录审计事件）")
    p_sf.add_argument("--json", action="store_true", help="输出 JSON")
    p_sf.set_defaults(func=_cmd_step_fail)

    p_gd = sub.add_parser("gate-decide", parents=[common], help="对等待中的人工门禁（gate）做出拍板决策")
    p_gd.add_argument("run_id", help="Run ID")
    p_gd.add_argument("step_id", help="门禁步骤 ID")
    p_gd.add_argument("--choice", required=True, help="选中的门禁选项")
    p_gd.add_argument("--note", help="补充说明")
    p_gd.add_argument("--request-id", help="可选：幂等请求 ID")
    p_gd.add_argument(
        "--expected-generation",
        "--generation",
        dest="expected_generation",
        type=int,
        default=None,
        help="可选：期望门禁代际号（不匹配时返回冲突，防止旧上下文误批新证据）",
    )
    p_gd.add_argument("--no-notify", action="store_true", help="不唤醒 Collie Router（仅写本地状态库）")
    p_gd.add_argument("--json", action="store_true", help="输出 JSON")
    p_gd.set_defaults(func=_cmd_gate_decide)

    p_ro = sub.add_parser("reopen", parents=[common], help="从任意步骤返工并级联重置所有下游步骤")
    p_ro.add_argument("run_id", help="Run ID")
    p_ro.add_argument("step_id", help="返工起始步骤 ID")
    p_ro.add_argument("--reason", help="返工原因")
    p_ro.add_argument("--refresh-spec", action="store_true", help="从磁盘重新加载最新工作流 YAML 到 Run 快照并报告变更差异")
    p_ro.add_argument("--no-notify", action="store_true", help="不唤醒 Collie Router（仅写本地状态库）")
    p_ro.add_argument("--json", action="store_true", help="输出 JSON")
    p_ro.set_defaults(func=_cmd_reopen)

    p_pa = sub.add_parser("pause", parents=[common], help="暂停活跃 Run（允许在途步骤优雅排空）")
    p_pa.add_argument("run_id", help="Run ID")
    p_pa.add_argument("--reason", help="暂停原因")
    p_pa.add_argument("--json", action="store_true", help="输出 JSON")
    p_pa.set_defaults(func=_cmd_pause)

    p_rs = sub.add_parser("resume", parents=[common], help="恢复已暂停的 Run")
    p_rs.add_argument("run_id", help="Run ID")
    p_rs.add_argument("--no-notify", action="store_true", help="不唤醒 Collie Router（仅写本地状态库）")
    p_rs.add_argument("--json", action="store_true", help="输出 JSON")
    p_rs.set_defaults(func=_cmd_resume)

    p_ca = sub.add_parser("cancel", parents=[common], help="取消 Run")
    p_ca.add_argument("run_id", help="Run ID")
    p_ca.add_argument("--reason", help="取消原因")
    p_ca.add_argument("--json", action="store_true", help="输出 JSON")
    p_ca.set_defaults(func=_cmd_cancel)

    p_st = sub.add_parser("status", parents=[common], help="查看 Run 当前完整状态（只读）")
    p_st.add_argument("run_id", help="Run ID")
    p_st.add_argument("--events", action="store_true", help="附带事件审计日志")
    p_st.add_argument("--json", action="store_true", help="输出 JSON")
    p_st.set_defaults(func=_cmd_status)

    p_art = sub.add_parser("artifacts", parents=[common], help="列出 Run 或单个步骤的产物文件与路径（只读）")
    p_art.add_argument("run_id", help="Run ID")
    p_art.add_argument("step_id", nargs="?", help="可选：步骤 ID")
    p_art.add_argument("--json", action="store_true", help="输出 JSON")
    p_art.set_defaults(func=_cmd_artifacts)

    p_runs = sub.add_parser("runs", parents=[common], help="列出历史与活跃 Run（只读）")
    p_runs.add_argument("--status", help="按状态筛选 (running|waiting_gate|paused|completed|failed|cancelled)")
    p_runs.add_argument("--workflow", help="按工作流 ID 筛选")
    p_runs.add_argument("--limit", type=int, default=30, help="最多显示条数")
    p_runs.add_argument("--json", action="store_true", help="输出 JSON")
    p_runs.set_defaults(func=_cmd_runs)

    p_ren = sub.add_parser("render-steps", parents=[common], help="输出 Collie 原生 steps 进度块（只读）")
    p_ren.add_argument("run_id", help="Run ID")
    p_ren.add_argument("--raw", action="store_true", help="不包裹 ```steps 围栏")
    p_ren.set_defaults(func=_cmd_render_steps)

    p_rm = sub.add_parser("rm", parents=[common], help="删除 Run 记录及本地产物目录")
    p_rm.add_argument("run_id", help="Run ID")
    p_rm.add_argument("--force", action="store_true", help="强制删除活跃 Run")
    p_rm.add_argument("--json", action="store_true", help="输出 JSON")
    p_rm.set_defaults(func=_cmd_rm)

    p_arch = sub.add_parser("archive", parents=[common], help="归档正式工作流（标记 status: archived 并备份历史快照）")
    p_arch.add_argument("wf_id", help="工作流 ID")
    p_arch.add_argument("--expected-etag", help="可选：乐观锁 ETag")
    p_arch.add_argument("--json", action="store_true", help="输出 JSON")
    p_arch.set_defaults(func=_cmd_archive)

    p_draft = sub.add_parser("draft", parents=[common], help="Router-first 草案管理（create/patch/from-topic/diff/approve/reject/discard/ls）")
    draft_sub = p_draft.add_subparsers(dest="draft_command", required=True)

    p_d_ls = draft_sub.add_parser("ls", parents=[common], help="列出全部待审草案")
    p_d_ls.add_argument("--json", action="store_true", help="输出 JSON")
    p_d_ls.set_defaults(func=_cmd_draft_ls)

    p_d_create = draft_sub.add_parser("create", parents=[common], help="创建新草案或基于线上工作流克隆草案")
    p_d_create.add_argument("wf_id", help="目标工作流 ID")
    src_grp = p_d_create.add_mutually_exclusive_group(required=True)
    src_grp.add_argument("--from-json", help="工作流定义 JSON（文件路径、@path、JSON 字符串或 - 从 stdin 读取）")
    src_grp.add_argument("--from-active", action="store_true", help="基于现有线上 active 工作流克隆修订草案")
    p_d_create.add_argument("--topic", help="来源 Topic")
    p_d_create.add_argument("--note", help="变更说明")
    p_d_create.add_argument("--overwrite", action="store_true", help="覆盖已存在的同名草案")
    p_d_create.add_argument("--json", action="store_true", help="输出 JSON")
    p_d_create.set_defaults(func=_cmd_draft_create)

    p_d_patch = draft_sub.add_parser("patch", parents=[common], help="原子局部修补草案（8 种操作）")
    p_d_patch.add_argument("wf_id", help="草案 ID")
    p_d_patch.add_argument("--ops", required=True, help="操作数组 JSON（字符串、文件路径、@path 或 - 从 stdin 读取）")
    p_d_patch.add_argument("--note", help="更新变更说明")
    p_d_patch.add_argument("--expected-etag", help="可选：乐观锁 ETag")
    p_d_patch.add_argument("--json", action="store_true", help="输出 JSON")
    p_d_patch.set_defaults(func=_cmd_draft_patch)

    p_d_ft = draft_sub.add_parser("from-topic", parents=[common], help="从 Topic 历史轨迹确定性抽取初始工作流草案（零 LLM 调用）")
    p_d_ft.add_argument("topic", help="Topic 名称")
    p_d_ft.add_argument("--id", dest="wf_id", required=True, help="生成的目标工作流 ID")
    p_d_ft.add_argument("--limit", type=int, default=30, help="最多采集轨迹条数（1-50，默认 30）")
    p_d_ft.add_argument("--name", help="可选：自定义工作流显示名")
    p_d_ft.add_argument("--note", help="可选：变更说明")
    p_d_ft.add_argument("--overwrite", action="store_true", help="覆盖已存在的同名草案")
    p_d_ft.add_argument("--json", action="store_true", help="输出 JSON")
    p_d_ft.set_defaults(func=_cmd_draft_from_topic)

    p_d_diff = draft_sub.add_parser("diff", parents=[common], help="查看草案与线上工作流的结构化语义 Diff 与 unified diff")
    p_d_diff.add_argument("wf_id", help="草案 ID")
    p_d_diff.add_argument("--json", action="store_true", help="输出 JSON")
    p_d_diff.set_defaults(func=_cmd_draft_diff)

    p_d_app = draft_sub.add_parser("approve", parents=[common], help="校验并原子晋升草案为 active（保留旧版快照），可选立即试跑")
    p_d_app.add_argument("wf_id", help="草案 ID")
    p_d_app.add_argument("--bump", choices=["patch", "minor", "major"], help="晋升时自动递增版本号")
    p_d_app.add_argument("--force", action="store_true", help="忽略线上工作流 base_sha256 漂移检查")
    p_d_app.add_argument("--expected-etag", help="可选：乐观锁 ETag")
    p_d_app.add_argument("--run", action="store_true", help="批准后立即启动首轮试跑 Run")
    p_d_app.add_argument("--input", dest="inputs", action="append", default=[], help="配合 --run 使用：入参 k=v（可重复）")
    p_d_app.add_argument("--input-json", help="配合 --run 使用：JSON 对象入参（或 @path.json）")
    p_d_app.add_argument("--topic", help="配合 --run 使用：来源 Topic")
    p_d_app.add_argument("--no-notify", action="store_true", help="配合 --run 使用：不唤醒 Router")
    p_d_app.add_argument("--json", action="store_true", help="输出 JSON")
    p_d_app.set_defaults(func=_cmd_draft_approve)

    p_d_rej = draft_sub.add_parser("reject", parents=[common], help="退回草案并记录批注，默认经 Hook 唤醒 Router 修改")
    p_d_rej.add_argument("wf_id", help="草案 ID")
    p_d_rej.add_argument("--comment", required=True, help="审阅退回批注")
    p_d_rej.add_argument("--step-id", help="可选：定位到具体步骤 ID")
    p_d_rej.add_argument("--no-notify", action="store_true", help="仅记录批注，不触发 draft_feedback Hook")
    p_d_rej.add_argument("--json", action="store_true", help="输出 JSON")
    p_d_rej.set_defaults(func=_cmd_draft_reject)

    p_d_dis = draft_sub.add_parser("discard", parents=[common], help="丢弃未批准的草案")
    p_d_dis.add_argument("wf_id", help="草案 ID")
    p_d_dis.add_argument("--expected-etag", help="可选：乐观锁 ETag")
    p_d_dis.add_argument("--json", action="store_true", help="输出 JSON")
    p_d_dis.set_defaults(func=_cmd_draft_discard)

    p_doc = sub.add_parser("doctor", parents=[common], help="诊断配置、引擎发现、工作流目录、SQLite 状态库与 CLI 环境")
    p_doc.add_argument("--json", action="store_true", help="输出 JSON")
    p_doc.set_defaults(func=_cmd_doctor)

    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except DraftValidationError as exc:
        if getattr(args, "json", False):
            _emit_json({"ok": False, "error": str(exc), "code": exc.code, "errors": exc.errors})
        else:
            print(f"error: {exc}", file=sys.stderr)
        return 1
    except DraftError as exc:
        if getattr(args, "json", False):
            payload: Dict[str, Any] = {"ok": False, "error": str(exc)}
            if exc.code:
                payload["code"] = exc.code
            if exc.details is not None:
                payload["details"] = exc.details
            _emit_json(payload)
        else:
            print(f"error: {exc}", file=sys.stderr)
        return 1
    except (WorkflowValidationError, InputValidationError, ExpressionError, ConfigError, EngineError) as exc:
        if getattr(args, "json", False):
            _emit_json({"ok": False, "error": str(exc)})
        else:
            print(f"error: {exc}", file=sys.stderr)
        return 1
    except Exception as exc:
        if getattr(args, "json", False):
            _emit_json({"ok": False, "error": f"{exc.__class__.__name__}: {exc}"})
        else:
            print(f"fatal: {exc.__class__.__name__}: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())

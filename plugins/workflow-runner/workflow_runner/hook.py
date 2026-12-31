"""Loopback-only Collie Hub POST /hooks/workflow-runner delivery client.

Explicit user mutations (start Run, gate-decide, reopen, resume) invoke
`notify_router` after SQLite commits so Collie Router wakes up and dispatches
Workers for ready steps. Read-only GET endpoints and polling loops MUST NEVER
import or invoke this module.
"""

from __future__ import annotations

import json
import os
import re
import secrets
import stat
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable, Dict, List, Mapping, Optional, Tuple

PLUGIN_ID = "workflow-runner"
DEFAULT_HOOK_SOURCE = "workflow-runner"
DEFAULT_THREAD = "chat:main"
AUTONOMOUS_WAKE_EVENTS = frozenset({"draft_feedback", "waiting_gate", "step_failed", "run_completed"})
ROUTER_MANAGED_ACTIONS = frozenset({"start", "gate_decide", "reopen", "resume"})
ALL_WORKFLOW_HOOK_ACTIONS = ROUTER_MANAGED_ACTIONS | frozenset({"waiting_gate", "step_failed", "run_completed"})
_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
_HOOK_SOURCE_RE = re.compile(r"^[a-z][a-z0-9_-]{0,31}$")
_KEY_QS_RE = re.compile(r"([?&]key=)[^&\s]+", re.I)
_BEARER_RE = re.compile(r"(Bearer\s+)\S+", re.I)
_MAX_HOOK_RESPONSE_BYTES = 65536


class HookConfigError(ValueError):
    """Raised when Hub URL or hook parameters violate loopback safety invariants."""


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Strictly refuse all HTTP redirects so Bearer credentials never leave loopback."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        raise HookConfigError(f"拒绝 Collie Hub 重定向响应 (HTTP {code})，防止凭据跨源泄露")


# Strictly bypass any system HTTP_PROXY / ALL_PROXY env vars and forbid all redirects.
_LOOPBACK_OPENER = urllib.request.build_opener(
    urllib.request.ProxyHandler({}),
    _NoRedirectHandler(),
)


def _redact_error(msg: str, token: str = "") -> str:
    out = _KEY_QS_RE.sub(r"\1***", msg or "")
    out = _BEARER_RE.sub(r"\1***", out)
    if token and len(token) >= 6:
        out = out.replace(token, "***")
    return out[:300]


def _read_private_text(path: Path, *, max_bytes: int) -> Optional[str]:
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    try:
        with os.fdopen(fd, "r", encoding="utf-8") as fh:
            info = os.fstat(fh.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
                return None
            raw = fh.read(max_bytes + 1)
            if len(raw) > max_bytes:
                return None
            return raw.strip()
    except (OSError, UnicodeDecodeError):
        return None


def resolve_hub_url(collie_dir: Path) -> Optional[str]:
    """Resolve local Collie Hub loopback base URL from COLLIE_HUB_URL or <collie_dir>/addr.

    Returns None when neither is configured (so isolated unit tests never ping a live Hub).
    Raises HookConfigError if the configured address is not a clean loopback HTTP(S) origin.
    """
    raw = (os.environ.get("COLLIE_HUB_URL") or "").strip()
    if not raw:
        addr = _read_private_text(collie_dir / "addr", max_bytes=256)
        if not addr:
            return None
        raw = addr if "://" in addr else f"http://{addr}"

    raw = raw.rstrip("/")
    parsed = urllib.parse.urlparse(raw)
    if parsed.scheme not in ("http", "https"):
        raise HookConfigError(f"非法 Collie Hub 协议: {parsed.scheme!r}")
    if parsed.username is not None or parsed.password is not None:
        raise HookConfigError("Collie Hub 地址禁止包含凭据")
    if parsed.path not in ("", "/") or parsed.query or parsed.fragment:
        raise HookConfigError("Collie Hub 地址不能包含额外路径、查询参数或片段")
    host = (parsed.hostname or "").lower()
    if host not in _LOOPBACK_HOSTS:
        raise HookConfigError(f"Collie Hub 仅允许回环地址，拒绝 {host!r}")
    try:
        port = parsed.port
    except ValueError as exc:
        raise HookConfigError(f"Collie Hub 端口非法: {exc}") from exc
    if port is not None and not (1 <= port <= 65535):
        raise HookConfigError(f"Collie Hub 端口非法: {port}")
    return raw


def read_collie_token(collie_dir: Path) -> str:
    """Read local Collie Hub auth token from <collie_dir>/token safely."""
    return _read_private_text(collie_dir / "token", max_bytes=4096) or ""


def should_notify_router(
    action: str,
    *,
    execution_mode: str = "autonomous",
    dispatcher_active: bool = True,
) -> bool:
    """Return True if this action is permitted to wake Collie Router.

    In `autonomous` mode with an active dispatcher, ONLY the 4 high-value boundary
    events (`draft_feedback`, `waiting_gate`, `step_failed`, `run_completed`) wake Router.
    """
    if execution_mode == "autonomous" and dispatcher_active:
        return action in AUTONOMOUS_WAKE_EVENTS
    return action in ALL_WORKFLOW_HOOK_ACTIONS or action == "draft_feedback"


def find_suppress_router_wake_steps(run_detail: Mapping[str, Any]) -> List[str]:
    """Return completed step IDs whose committed output declares `suppress_router_wake: true`.

    Suppression only applies when the run itself cleanly reached `completed` and at least
    one actually executed (`status == 'completed'`) step committed boolean
    `output.suppress_router_wake is True`. Skipped, failed, running, pending, or gate steps
    never suppress Router wakeups, and non-boolean values are ignored.
    """
    if str(run_detail.get("status") or "") != "completed":
        return []
    steps = run_detail.get("steps")
    if not isinstance(steps, list):
        return []
    suppressed: List[str] = []
    for sr in steps:
        if not isinstance(sr, Mapping):
            continue
        if sr.get("status") != "completed":
            continue
        output = sr.get("output")
        if isinstance(output, Mapping) and output.get("suppress_router_wake") is True:
            sid = str(sr.get("step_id") or "").strip() or "<unknown>"
            suppressed.append(sid)
    return suppressed


def _extract_run_topic(run_detail: Mapping[str, Any], explicit_topic: Optional[str] = None) -> Optional[str]:
    if explicit_topic and str(explicit_topic).strip():
        return str(explicit_topic).strip()
    top = run_detail.get("topic")
    if isinstance(top, str) and top.strip():
        return top.strip()
    meta = run_detail.get("metadata")
    if isinstance(meta, Mapping):
        mtop = meta.get("topic")
        if isinstance(mtop, str) and mtop.strip():
            return mtop.strip()
    return None


def _summarize_ready_steps(run_detail: Mapping[str, Any]) -> List[Dict[str, Any]]:
    steps = run_detail.get("steps")
    if not isinstance(steps, list):
        return []
    snap = run_detail.get("workflow_snapshot")
    snap_steps = {}
    if isinstance(snap, Mapping) and isinstance(snap.get("steps"), list):
        for s in snap["steps"]:
            if isinstance(s, Mapping) and s.get("id"):
                snap_steps[str(s["id"])] = s

    ready: List[Dict[str, Any]] = []
    for sr in steps:
        if not isinstance(sr, Mapping):
            continue
        stype = str(sr.get("type") or "auto")
        if sr.get("status") == "pending" and sr.get("ready") and stype != "gate":
            sid = str(sr.get("step_id") or "")
            spec_s = snap_steps.get(sid, {})
            entry: Dict[str, Any] = {
                "step_id": sid,
                "title": str(sr.get("title") or sid),
                "type": stype,
                "safety": str(sr.get("safety") or spec_s.get("safety") or "read_only"),
                "worker_kind": str(spec_s.get("worker_kind") or "claude"),
                "effort": str(spec_s.get("effort") or "high"),
                "skills": list(spec_s.get("skills") or []),
            }
            if spec_s.get("model"):
                entry["model"] = str(spec_s["model"])
            if spec_s.get("cwd"):
                entry["cwd"] = str(spec_s["cwd"])
            if spec_s.get("machine"):
                entry["machine"] = str(spec_s["machine"])
            ready.append(entry)
    return ready


def _summarize_waiting_gates(run_detail: Mapping[str, Any]) -> List[Dict[str, Any]]:
    steps = run_detail.get("steps")
    if not isinstance(steps, list):
        return []
    gates: List[Dict[str, Any]] = []
    for sr in steps:
        if not isinstance(sr, Mapping):
            continue
        if sr.get("status") == "waiting_gate":
            gates.append(
                {
                    "step_id": str(sr.get("step_id") or ""),
                    "title": str(sr.get("title") or sr.get("step_id") or ""),
                    "generation": int(sr.get("generation") or 0),
                    "options": list(sr.get("options") or []),
                }
            )
    return gates


def _format_step_summary_lines(
    ready_steps: List[Dict[str, Any]],
    waiting_gates: List[Dict[str, Any]],
) -> List[str]:
    lines: List[str] = []
    if ready_steps:
        items: List[str] = []
        for s in ready_steps:
            attrs = [f"worker={s['worker_kind']}"]
            if s.get("model"):
                attrs.append(f"model={s['model']}")
            attrs.append(f"effort={s['effort']}")
            if s.get("cwd"):
                attrs.append(f"cwd={s['cwd']}")
            if s.get("machine"):
                attrs.append(f"machine={s['machine']}")
            attrs.append(f"safety={s['safety']}")
            items.append(f"{s['step_id']}({s['title']}, {', '.join(attrs)})")
        lines.append(f"- ready_steps ({len(ready_steps)}): {', '.join(items)}")
    else:
        lines.append("- ready_steps (0): 无")
    if waiting_gates:
        gdesc = ", ".join(
            f"{g['step_id']}({g['title']}, gen={int(g.get('generation') or 0)})"
            for g in waiting_gates
        )
        lines.append(f"- waiting_gates ({len(waiting_gates)}): {gdesc}")
    return lines


def build_draft_feedback_payload(
    wf_id: str,
    comment: str,
    *,
    step_id: Optional[str] = None,
    origin_topic: Optional[str] = None,
    review_url: Optional[str] = None,
    change_note: Optional[str] = None,
) -> Dict[str, Any]:
    """Build Collie Hub POST /hooks/workflow-runner payload for `draft_feedback`."""
    clean_wf_id = str(wf_id or "").strip()
    clean_comment = str(comment or "").strip()
    if not clean_wf_id:
        raise HookConfigError("draft_feedback 缺少 workflow_id")
    if not clean_comment:
        raise HookConfigError("draft_feedback 缺少审阅批注 comment")

    clean_step = str(step_id).strip() if step_id and str(step_id).strip() else None
    clean_topic = str(origin_topic).strip() if origin_topic and str(origin_topic).strip() else None
    clean_url = str(review_url).strip() if review_url and str(review_url).strip() else None
    clean_note = str(change_note).strip() if change_note and str(change_note).strip() else None

    nonce = secrets.token_hex(6)
    dedup_key = f"{DEFAULT_HOOK_SOURCE}:draft_feedback:{clean_wf_id}:{nonce}"

    meta: Dict[str, Any] = {
        "action": "draft_feedback",
        "workflow_id": clean_wf_id,
        "comment": clean_comment,
    }
    if clean_step:
        meta["step_id"] = clean_step
    if clean_topic:
        meta["topic"] = clean_topic
        meta["origin_topic"] = clean_topic
    if clean_url:
        meta["review_url"] = clean_url
    if clean_note:
        meta["change_note"] = clean_note

    lines: List[str] = [
        f"[Workflow Runner · 草案审阅退回] `{clean_wf_id}`",
        "- action: draft_feedback",
        f"- workflow_id: `{clean_wf_id}`",
    ]
    if clean_topic:
        lines.append(f"- topic: {clean_topic}")
    if clean_step:
        lines.append(f"- step_id: `{clean_step}`")
    if clean_note:
        lines.append(f"- change_note: {clean_note}")
    lines.append(f"- comment: {clean_comment}")
    if clean_url:
        lines.append(f"- review_url: {clean_url}")
    lines.extend(
        [
            "",
            "【定向修正指令】",
            f"1. 用户在审阅台退回了工作流草案 `{clean_wf_id}`，请根据上述批注调用 `collie-wf draft patch {clean_wf_id} --ops ...` 进行局部修正。",
            f"2. 修正后运行 `collie-wf draft diff {clean_wf_id} --json` 核验变更，并向用户回传更新后的审阅摘要与链接。",
        ]
    )

    payload: Dict[str, Any] = {
        "thread": DEFAULT_THREAD,
        "from": PLUGIN_ID,
        "id": dedup_key,
        "text": "\n".join(lines),
        "meta": meta,
    }
    if clean_topic:
        payload["topic"] = clean_topic
    return payload


def build_workflow_hook_payload(
    *,
    action: str,
    run_detail: Mapping[str, Any],
    action_result: Optional[Mapping[str, Any]] = None,
    thread: str = DEFAULT_THREAD,
    hook_source: str = DEFAULT_HOOK_SOURCE,
    idempotency_key: Optional[str] = None,
    topic: Optional[str] = None,
) -> Tuple[str, Dict[str, Any]]:
    """Build (dedup_key, JSON payload) for Collie Hub POST /hooks/workflow-runner."""
    if action not in ALL_WORKFLOW_HOOK_ACTIONS:
        raise HookConfigError(f"不支持的 workflow hook action: {action!r}")

    run_id = str(run_detail.get("run_id") or "")
    workflow_id = str(run_detail.get("workflow_id") or "")
    workflow_name = str(run_detail.get("workflow_name") or workflow_id)
    run_status = str(run_detail.get("status") or "")
    inputs = run_detail.get("inputs") if isinstance(run_detail.get("inputs"), Mapping) else {}
    ready_steps = _summarize_ready_steps(run_detail)
    waiting_gates = _summarize_waiting_gates(run_detail)
    res = action_result if isinstance(action_result, Mapping) else {}
    resolved_topic = _extract_run_topic(run_detail, topic)

    if idempotency_key and str(idempotency_key).strip():
        dedup_key = str(idempotency_key).strip()[:128]
    else:
        nonce = secrets.token_hex(6)
        dedup_key = f"{hook_source}:{action}:{run_id}:{nonce}"

    meta: Dict[str, Any] = {
        "action": action,
        "run_id": run_id,
        "workflow_id": workflow_id,
        "workflow_name": workflow_name,
        "run_status": run_status,
        "ready_steps": ready_steps,
        "waiting_gates": waiting_gates,
    }
    if resolved_topic:
        meta["topic"] = resolved_topic

    lines: List[str] = []
    if action == "start":
        inputs_preview = json.dumps(inputs, ensure_ascii=False)[:600]
        lines.extend(
            [
                f"[Workflow Runner · 界面启动 Run] {workflow_name} (`{workflow_id}`) · `{run_id}`",
                "- action: start",
                f"- run_id: `{run_id}`",
                f"- workflow_id: `{workflow_id}`",
                f"- run_status: `{run_status}`",
                f"- inputs: `{inputs_preview}`",
            ]
        )
        lines.extend(_format_step_summary_lines(ready_steps, waiting_gates))
        lines.extend(
            [
                "",
                "【自动推进指令】",
                f"1. 用户已在侧栏 Workflow Runner 显式点击「▶ 启动 Run」，Run `{run_id}` 已建库就绪（勿重复 `collie-wf start`）。",
                f"2. 请立即运行 `collie-wf next {run_id} --json` 获取完整渲染提示词与产物目录，按 DAG 并行派发可执行 `auto` 步骤的 Worker：派发前运行 `collie-wf step-start {run_id} <step_id> --worker <name> --json` 并记录返回的 `claim_id`，完成后必须携带 `--claim-id <claim_id>` 执行 `collie-wf step-done {run_id} <step_id> --claim-id <claim_id>`（失败则执行 `collie-wf step-fail {run_id} <step_id> --claim-id <claim_id> --error ...`）。",
                f"3. 遇到 `waiting_gate` 暂停并向用户发拍板确认卡（附 `collie-wf render-steps {run_id}` 进度块）；全流程结束后汇总交付结果。",
            ]
        )
    elif action == "gate_decide":
        gate_step = str(res.get("step_id") or "")
        choice = str(res.get("choice") or "")
        note = str(res.get("note") or "")
        meta.update({"step_id": gate_step, "choice": choice, "note": note})
        lines.extend(
            [
                f"[Workflow Runner · 人工门禁已拍板] {workflow_name} (`{workflow_id}`) · `{run_id}`",
                "- action: gate_decide",
                f"- run_id: `{run_id}`",
                f"- workflow_id: `{workflow_id}`",
                f"- gate_step: `{gate_step}`",
                f"- choice: `{choice}`" + (f"（备注：{note}）" if note else ""),
                f"- run_status: `{run_status}`",
            ]
        )
        lines.extend(_format_step_summary_lines(ready_steps, waiting_gates))
        lines.append("")
        lines.append("【自动推进指令】")
        if run_status == "completed":
            lines.append(
                f"1. 用户已在界面拍板 `{gate_step}`（`{choice}`），该 Run 已进入 `completed` 终态；请结合 `collie-wf render-steps {run_id}` 向用户汇报结案结论。"
            )
        else:
            lines.append(
                f"1. 用户已在界面完成门禁 `{gate_step}` 拍板（`{choice}`），请立即运行 `collie-wf next {run_id} --json` 并派发下游可执行步骤的 Worker（先 `step-start` 获取 `claim_id`，回执时务必携带 `--claim-id <claim_id>`），推进至下一个门禁或结案。"
            )
    elif action == "reopen":
        reopened_step = str(res.get("reopened_step") or "")
        reset_steps = list(res.get("reset_steps") or [])
        reason = str(res.get("reason") or "")
        meta.update(
            {
                "step_id": reopened_step,
                "reset_steps": reset_steps,
                "reason": reason,
            }
        )
        lines.extend(
            [
                f"[Workflow Runner · 步骤级联返工] {workflow_name} (`{workflow_id}`) · `{run_id}`",
                "- action: reopen",
                f"- run_id: `{run_id}`",
                f"- workflow_id: `{workflow_id}`",
                f"- reopened_step: `{reopened_step}`",
                f"- reset_steps: `{', '.join(reset_steps)}`",
                f"- run_status: `{run_status}`",
            ]
        )
        if reason:
            lines.append(f"- reason: {reason}")
        lines.extend(_format_step_summary_lines(ready_steps, waiting_gates))
        lines.extend(
            [
                "",
                "【自动推进指令】",
                f"1. 用户已在界面从步骤 `{reopened_step}` 触发级联返工并写库重置，请立即运行 `collie-wf next {run_id} --json` 重新派发可执行步骤的 Worker（先 `step-start` 获取新 `claim_id`，回执时务必携带 `--claim-id <claim_id>`；若进入 `waiting_gate` 则发拍板卡），持续推进至结案。",
            ]
        )
    elif action == "resume":
        lines.extend(
            [
                f"[Workflow Runner · 已恢复运行] {workflow_name} (`{workflow_id}`) · `{run_id}`",
                "- action: resume",
                f"- run_id: `{run_id}`",
                f"- workflow_id: `{workflow_id}`",
                f"- run_status: `{run_status}`",
            ]
        )
        lines.extend(_format_step_summary_lines(ready_steps, waiting_gates))
        lines.extend(
            [
                "",
                "【自动推进指令】",
                f"1. 用户已在界面恢复暂停中的 Run `{run_id}`，请立即运行 `collie-wf next {run_id} --json` 检查就绪步骤或等待中的门禁并继续派发推进。",
            ]
        )
    elif action == "waiting_gate":
        gate_step = str(res.get("step_id") or (waiting_gates[0]["step_id"] if waiting_gates else ""))
        gate_title = str(res.get("title") or (waiting_gates[0]["title"] if waiting_gates else gate_step))
        gate_options = list(res.get("options") or (waiting_gates[0]["options"] if waiting_gates else []))
        raw_gate_gen = res.get("generation")
        if raw_gate_gen is None:
            matched_wg = next((g for g in waiting_gates if g.get("step_id") == gate_step), None)
            if matched_wg is not None:
                raw_gate_gen = matched_wg.get("generation")
            elif waiting_gates:
                raw_gate_gen = waiting_gates[0].get("generation")
        gate_gen = int(raw_gate_gen or 0)
        gate_prompt = str(res.get("rendered_prompt") or res.get("prompt") or "").strip()
        meta.update(
            {
                "step_id": gate_step,
                "gate_title": gate_title,
                "generation": gate_gen,
                "options": gate_options,
            }
        )
        lines.extend(
            [
                f"[Workflow Runner · 等待人工门禁拍板] {workflow_name} (`{workflow_id}`) · `{run_id}`",
                "- action: waiting_gate",
                f"- run_id: `{run_id}`",
                f"- workflow_id: `{workflow_id}`",
                f"- gate_step: `{gate_step}` ({gate_title})",
                f"- generation: {gate_gen}",
                f"- options: {', '.join(str(o) for o in gate_options)}",
                f"- run_status: `{run_status}`",
            ]
        )
        if resolved_topic:
            lines.append(f"- topic: {resolved_topic}")
        if gate_prompt:
            lines.append(f"- gate_prompt: {gate_prompt[:600]}")
        lines.extend(
            [
                "",
                "【自治边界通知】",
                f"1. 前置步骤已由 Daemon 自治执行完毕，当前停在人工门禁 `{gate_step}`（gen={gate_gen}）。",
                f"2. 请结合 `collie-wf render-steps {run_id}` 向用户发送拍板确认卡；用户拍板后执行 `collie-wf gate-decide {run_id} {gate_step} --choice ... --expected-generation {gate_gen} --no-notify` 即可交回 Daemon 继续自治推进。",
            ]
        )
    elif action == "step_failed":
        fail_step = str(res.get("step_id") or "")
        fail_error = str(res.get("error") or run_detail.get("error") or "unknown error")
        meta.update(
            {
                "step_id": fail_step,
                "error": fail_error,
                "timed_out": bool(res.get("timed_out", False)),
            }
        )
        lines.extend(
            [
                f"[Workflow Runner · 步骤失败告警] {workflow_name} (`{workflow_id}`) · `{run_id}`",
                "- action: step_failed",
                f"- run_id: `{run_id}`",
                f"- workflow_id: `{workflow_id}`",
                f"- failed_step: `{fail_step}`",
                f"- error: {fail_error[:600]}",
                f"- run_status: `{run_status}`",
            ]
        )
        if resolved_topic:
            lines.append(f"- topic: {resolved_topic}")
        lines.extend(
            [
                "",
                "【自治边界通知】",
                f"1. 步骤 `{fail_step}` 已重试耗尽进入失败终态，请检查产物日志向用户汇报诊断结论并提供重试/返工选项。",
            ]
        )
    elif action == "run_completed":
        steps = run_detail.get("steps") if isinstance(run_detail.get("steps"), list) else []
        done_cnt = sum(1 for s in steps if isinstance(s, Mapping) and s.get("status") == "completed")
        skip_cnt = sum(1 for s in steps if isinstance(s, Mapping) and s.get("status") == "skipped")
        meta.update({"completed_steps": done_cnt, "skipped_steps": skip_cnt})
        lines.extend(
            [
                f"[Workflow Runner · 执行完成结案] {workflow_name} (`{workflow_id}`) · `{run_id}`",
                "- action: run_completed",
                f"- run_id: `{run_id}`",
                f"- workflow_id: `{workflow_id}`",
                f"- run_status: `{run_status}`",
                f"- summary: completed={done_cnt}, skipped={skip_cnt}",
            ]
        )
        if resolved_topic:
            lines.append(f"- topic: {resolved_topic}")
        lines.extend(
            [
                "",
                "【自治边界通知】",
                f"1. Run `{run_id}` 已全部自治执行完成，请结合 `collie-wf render-steps {run_id}` 与步骤产物向用户汇报最终交付结论。",
            ]
        )

    payload: Dict[str, Any] = {
        "thread": thread,
        "from": PLUGIN_ID,
        "id": dedup_key,
        "text": "\n".join(lines),
        "meta": meta,
    }
    if resolved_topic:
        payload["topic"] = resolved_topic
    return dedup_key, payload


def _deliver_hook_payload(
    collie_dir: Path,
    *,
    action: str,
    dedup_key: str,
    payload: Mapping[str, Any],
    thread: str = DEFAULT_THREAD,
    hook_source: str = DEFAULT_HOOK_SOURCE,
    topic: Optional[str] = None,
    timeout: float = 3.0,
    opener: Optional[Callable[..., Any]] = None,
) -> Dict[str, Any]:
    src = (hook_source or DEFAULT_HOOK_SOURCE).strip().lower()
    if not _HOOK_SOURCE_RE.fullmatch(src):
        return {
            "dispatched": False,
            "action": action,
            "error": f"非法 hook_source: {hook_source!r}",
        }

    hook_path = f"/hooks/{src}"
    try:
        base_url = resolve_hub_url(collie_dir)
    except HookConfigError as exc:
        return {
            "dispatched": False,
            "action": action,
            "hook_path": hook_path,
            "error": str(exc),
        }

    if not base_url:
        return {
            "dispatched": False,
            "skipped": True,
            "action": action,
            "hook_path": hook_path,
            "reason": "hub_not_configured",
        }

    token = read_collie_token(collie_dir)
    headers = {
        "Content-Type": "application/json; charset=utf-8",
        "Accept": "application/json",
        "X-Idempotency-Key": dedup_key,
        "X-Collie-Thread": thread,
    }
    if topic and str(topic).strip():
        clean_topic = str(topic).strip()
        try:
            clean_topic.encode("ascii")
            headers["X-Collie-Topic"] = clean_topic
        except UnicodeEncodeError:
            headers["X-Collie-Topic"] = urllib.parse.quote(clean_topic, safe="-_.~")
    if token:
        headers["Authorization"] = f"Bearer {token}"

    req = urllib.request.Request(
        f"{base_url}{hook_path}",
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    open_fn = opener or _LOOPBACK_OPENER.open
    try:
        with open_fn(req, timeout=timeout) as resp:
            raw = resp.read(_MAX_HOOK_RESPONSE_BYTES + 1)[:_MAX_HOOK_RESPONSE_BYTES].decode(
                "utf-8", "replace"
            )
            status = int(resp.status)
            body: Dict[str, Any] = {}
            if raw:
                try:
                    parsed = json.loads(raw)
                    if isinstance(parsed, dict):
                        body = parsed
                except ValueError:
                    pass
            ignored = body.get("action") == "ignored" or body.get("ignored") is True
            dispatched = (200 <= status < 300) and not ignored
            out: Dict[str, Any] = {
                "dispatched": dispatched,
                "status": status,
                "action": action,
                "hook_path": hook_path,
                "idempotency_key": dedup_key,
            }
            if ignored:
                out["ignored"] = True
                out["reason"] = str(body.get("reason") or "ignored_by_hub")
            if body.get("trigger") is not None:
                out["trigger"] = body.get("trigger")
            if body.get("duplicate"):
                out["duplicate"] = True
            if not dispatched and not ignored:
                out["error"] = _redact_error(str(body.get("error") or raw or f"HTTP {status}"), token)
            return out
    except HookConfigError as exc:
        return {
            "dispatched": False,
            "status": 502,
            "action": action,
            "hook_path": hook_path,
            "error": _redact_error(str(exc), token),
        }
    except urllib.error.HTTPError as exc:
        raw = ""
        try:
            raw = (
                exc.read(_MAX_HOOK_RESPONSE_BYTES).decode("utf-8", "replace")
                if exc.fp
                else str(exc)
            )
        except Exception:
            raw = str(exc)
        return {
            "dispatched": False,
            "status": int(exc.code),
            "action": action,
            "hook_path": hook_path,
            "error": _redact_error(raw, token),
        }
    except Exception as exc:
        return {
            "dispatched": False,
            "status": 502,
            "action": action,
            "hook_path": hook_path,
            "error": _redact_error(str(exc), token),
        }


def notify_draft_feedback(
    collie_dir: Path,
    wf_id: str,
    comment: str,
    *,
    step_id: Optional[str] = None,
    origin_topic: Optional[str] = None,
    review_url: Optional[str] = None,
    change_note: Optional[str] = None,
    timeout_sec: float = 10.0,
) -> Dict[str, Any]:
    """Deliver a `draft_feedback` hook to local Collie Hub when a human rejects a workflow draft."""
    try:
        payload = build_draft_feedback_payload(
            wf_id,
            comment,
            step_id=step_id,
            origin_topic=origin_topic,
            review_url=review_url,
            change_note=change_note,
        )
    except HookConfigError as exc:
        return {
            "dispatched": False,
            "action": "draft_feedback",
            "hook_path": f"/hooks/{DEFAULT_HOOK_SOURCE}",
            "error": str(exc),
        }
    dedup_key = str(payload.get("id") or "")
    return _deliver_hook_payload(
        collie_dir,
        action="draft_feedback",
        dedup_key=dedup_key,
        payload=payload,
        thread=str(payload.get("thread") or DEFAULT_THREAD),
        hook_source=DEFAULT_HOOK_SOURCE,
        topic=origin_topic,
        timeout=timeout_sec,
    )


def notify_router(
    collie_dir: Path,
    *,
    action: str,
    run_detail: Mapping[str, Any],
    action_result: Optional[Mapping[str, Any]] = None,
    thread: str = DEFAULT_THREAD,
    hook_source: str = DEFAULT_HOOK_SOURCE,
    idempotency_key: Optional[str] = None,
    topic: Optional[str] = None,
    execution_mode: Optional[str] = None,
    dispatcher_active: bool = False,
    timeout: float = 3.0,
    opener: Optional[Callable[..., Any]] = None,
) -> Dict[str, Any]:
    """Deliver a workflow action hook to local Collie Hub POST /hooks/<hook_source>.

    Strictly loopback-only, forbids HTTP redirects, bounds response reads, and never
    raises on delivery failure so DB commits remain durable even when Hub is unavailable.
    """
    eff_mode = (
        str(execution_mode).strip().lower()
        if execution_mode
        else str(run_detail.get("execution_mode") or "autonomous").strip().lower()
    )
    if not should_notify_router(action, execution_mode=eff_mode, dispatcher_active=dispatcher_active):
        return {
            "dispatched": False,
            "skipped": True,
            "action": action,
            "reason": "autonomous_suppressed",
        }
    if action == "run_completed":
        suppress_steps = find_suppress_router_wake_steps(run_detail)
        if suppress_steps:
            return {
                "dispatched": False,
                "skipped": True,
                "action": action,
                "reason": "suppress_router_wake",
                "suppressed_by_steps": suppress_steps,
            }

    src = (hook_source or DEFAULT_HOOK_SOURCE).strip().lower()
    if not _HOOK_SOURCE_RE.fullmatch(src):
        return {
            "dispatched": False,
            "action": action,
            "error": f"非法 hook_source: {hook_source!r}",
        }

    resolved_topic = _extract_run_topic(run_detail, topic)
    try:
        dedup_key, payload = build_workflow_hook_payload(
            action=action,
            run_detail=run_detail,
            action_result=action_result,
            thread=thread,
            hook_source=src,
            idempotency_key=idempotency_key,
            topic=resolved_topic,
        )
    except HookConfigError as exc:
        return {
            "dispatched": False,
            "action": action,
            "hook_path": f"/hooks/{src}",
            "error": str(exc),
        }

    return _deliver_hook_payload(
        collie_dir,
        action=action,
        dedup_key=dedup_key,
        payload=payload,
        thread=thread,
        hook_source=src,
        topic=resolved_topic,
        timeout=timeout,
        opener=opener,
    )

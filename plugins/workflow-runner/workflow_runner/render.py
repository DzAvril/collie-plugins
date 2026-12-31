"""Collie-native `steps` progress card renderer and CLI formatters."""

from __future__ import annotations

import re
from typing import Any, Dict, List, Mapping

from .schema import WorkflowSpec

_SKIP_EXPR_SUFFIX_RE = re.compile(r"\s*\(\{\{.*?\}\}\)\s*$")


def _clean_cell(text: str, max_len: int = 120) -> str:
    single = " ".join(str(text or "").replace("|", "/").split())
    if len(single) > max_len:
        return single[: max_len - 1] + "…"
    return single


def render_collie_steps(run_status: Mapping[str, Any], *, fenced: bool = True) -> str:
    """Render a Run status payload into Collie's native `steps` block (`[x]/[~]/[!]/[ ] Title|Note`)."""
    steps: List[Dict[str, Any]] = list(run_status.get("steps") or [])
    title_by_id = {s["step_id"]: s["title"] for s in steps}

    lines: List[str] = []
    for s in steps:
        st = s["status"]
        title = _clean_cell(s["title"], max_len=48)
        note = ""

        if st == "completed":
            marker = "[x]"
            if s.get("type") == "gate" and s.get("choice"):
                note = f"已拍板：{s['choice']}"
                if s.get("decision_note"):
                    note += f"（{s['decision_note']}）"
            else:
                note = s.get("summary") or "已完成"
        elif st == "skipped":
            marker = "[x]"
            raw_sum = str(s.get("summary") or "条件未满足，已跳过")
            note = _SKIP_EXPR_SUFFIX_RE.sub("", raw_sum).strip() or "条件未满足，已跳过"
        elif st == "running":
            if s.get("timed_out"):
                marker = "[!]"
                elapsed = s.get("elapsed_sec")
                tsec = s.get("timeout_sec")
                note = f"执行超时 ({elapsed}s > {tsec}s)"
            else:
                marker = "[~]"
                parts = ["执行中"]
                if s.get("worker_name"):
                    parts.append(f"worker={s['worker_name']}")
                if s.get("attempt", 1) > 1:
                    parts.append(f"第 {s['attempt']} 次尝试")
                note = " · ".join(parts)
        elif st == "waiting_gate":
            marker = "[!]"
            opts_list = list(s.get("options") or [])
            sep = " · " if any("/" in str(o) for o in opts_list) else " / "
            opts = sep.join(opts_list)
            gen = int(s.get("generation") or 0)
            gen_tag = f" [gen={gen}]" if gen > 0 else ""
            note = f"等待人工拍板{gen_tag}（{opts}）" if opts else f"等待人工拍板{gen_tag}"
        elif st == "failed":
            marker = "[!]"
            err_text = str(s.get("error") or "未知错误")
            if s.get("timed_out") and "超时" not in err_text:
                note = f"执行超时：{err_text}"
            else:
                note = err_text if err_text.startswith("执行超时") else f"失败：{err_text}"
        elif st == "cancelled":
            marker = "[!]"
            note = "已取消"
        else:  # pending
            if s.get("timed_out") and s.get("attempt", 0) > 0:
                marker = "[!]"
                note = f"执行超时，待重试 ({s['attempt']}/{s['max_retries'] + 1})：{s.get('error') or '已超时'}"
            else:
                marker = "[ ]"
                if s.get("attempt", 0) > 0 and s.get("error"):
                    note = f"待重试 ({s['attempt']}/{s['max_retries'] + 1})：{s['error']}"
                elif s.get("ready"):
                    note = "就绪待派发"
                elif s.get("needs"):
                    dep_names = "、".join(title_by_id.get(d, d) for d in s["needs"])
                    note = f"等待前置：{dep_names}"
                else:
                    note = "待执行"

        lines.append(f"{marker} {title}|{_clean_cell(note)}")

    body = "\n".join(lines)
    if fenced:
        return f"```steps\n{body}\n```"
    return body


def format_workflow_inspect(spec: WorkflowSpec) -> str:
    lines = [
        f"Workflow: {spec.id} ({spec.name}) v{spec.version}",
    ]
    if spec.description:
        lines.append(f"Description: {spec.description}")
    if spec.tags:
        lines.append(f"Tags: {', '.join(spec.tags)}")
    if spec.source_path:
        lines.append(f"Source: {spec.source_path}")

    lines.append("")
    lines.append("Inputs:")
    if not spec.inputs:
        lines.append("  (none)")
    else:
        for name, ispec in spec.inputs.items():
            flags = [ispec.type]
            if ispec.required:
                flags.append("required")
            if ispec.has_default:
                flags.append(f"default={ispec.default!r}")
            if ispec.enum is not None:
                flags.append(f"enum={ispec.enum}")
            desc = f" — {ispec.description}" if ispec.description else ""
            lines.append(f"  - {name} ({', '.join(flags)}){desc}")

    lines.append("")
    lines.append("DAG Steps (topological order):")
    smap = spec.step_map()
    for idx, sid in enumerate(spec.topo_order, start=1):
        s = smap[sid]
        needs_str = f"needs=[{', '.join(s.needs)}]" if s.needs else "root"
        meta = [s.type, s.safety, needs_str]
        if s.type == "auto":
            meta.append(f"{s.worker_kind}/{s.effort}")
            if s.model:
                meta.append(f"model={s.model}")
            if s.cwd:
                meta.append(f"cwd={s.cwd}")
            if s.machine:
                meta.append(f"machine={s.machine}")
            if s.skills:
                meta.append(f"skills={','.join(s.skills)}")
            if s.max_retries:
                meta.append(f"retries={s.max_retries}")
            if s.timeout_sec:
                meta.append(f"timeout={s.timeout_sec}s")
            if s.stall_timeout_sec:
                meta.append(f"stall={s.stall_timeout_sec}s")
        else:
            meta.append(f"options={len(s.options)}")
        if s.when:
            meta.append(f"when={s.when}")
        lines.append(f"  {idx}. {s.id} ({s.title}) — {' · '.join(meta)}")
    return "\n".join(lines)


def format_run_status(run_status: Mapping[str, Any]) -> str:
    lines = [
        f"Run: {run_status['run_id']}  Workflow: {run_status['workflow_id']} ({run_status['workflow_name']})",
        f"Status: {run_status['status']}  Created: {run_status['created_at']}",
        f"RunDir: {run_status['run_dir']}",
    ]
    if run_status.get("inputs"):
        kv = ", ".join(f"{k}={v!r}" for k, v in run_status["inputs"].items())
        lines.append(f"Inputs: {kv}")
    if run_status.get("error"):
        lines.append(f"Error: {run_status['error']}")
    lines.append("")
    lines.append(render_collie_steps(run_status, fenced=False))
    return "\n".join(lines)

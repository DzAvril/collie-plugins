"""Comprehensive tests for M2 autonomous low-Token execution engine, executors, dispatcher, and Router wake filtering."""

from __future__ import annotations

import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from unittest import mock

import update as plugin_update
from workflow_runner.config import load_config
from workflow_runner.engine import EngineConflictError, EngineError, WorkflowEngine
from workflow_runner.executor import (
    CommandResult,
    WorkflowDispatcher,
    build_agent_settlement_prompt,
    build_collie_spawn_argv,
    build_shell_env,
    build_worker_name,
    execute_http_step,
    execute_shell_step,
    inspect_worker_liveness,
    is_worker_dead_output,
    normalize_screen_for_fingerprint,
    parse_last_active_ago_sec,
    parse_stdout_json,
    redact_headers,
)
from workflow_runner.expressions import eval_when, render_template, validate_template_syntax
from workflow_runner.hook import (
    AUTONOMOUS_WAKE_EVENTS,
    build_draft_feedback_payload,
    build_workflow_hook_payload,
    find_suppress_router_wake_steps,
    notify_draft_feedback,
    notify_router,
    should_notify_router,
)
from workflow_runner.paths import resolve_paths
from workflow_runner.schema import (
    WorkflowValidationError,
    parse_workflow_yaml,
    serialize_workflow_yaml,
)
from workflow_runner.server import WorkflowApp

REPO_ROOT = Path(__file__).resolve().parent.parent


class _MockLocalHttpHandler(http.server.BaseHTTPRequestHandler):
    requests_seen: List[Dict[str, Any]] = []

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        return

    def _handle_req(self) -> None:
        size = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(size) if size > 0 else b""
        hdrs = {k.lower(): v for k, v in self.headers.items()}
        self.__class__.requests_seen.append(
            {
                "method": self.command,
                "path": self.path,
                "headers": hdrs,
                "body": raw.decode("utf-8", "replace"),
            }
        )
        if self.path == "/redirect":
            self.send_response(302)
            self.send_header("Location", "http://127.0.0.1/elsewhere")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if self.path == "/created":
            payload = json.dumps({"created": True, "echo": raw.decode("utf-8", "replace")}).encode("utf-8")
            self.send_response(201)
            self.send_header("Content-Type", "application/json")
            self.send_header("Set-Cookie", "session=super-secret-cookie")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        if self.path == "/plain":
            payload = b"hello plain text"
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        if self.path == "/err500":
            payload = json.dumps({"error": "boom"}).encode("utf-8")
            self.send_response(500)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return

        payload = json.dumps({"ok": True, "method": self.command, "path": self.path}).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    do_GET = _handle_req
    do_POST = _handle_req
    do_PUT = _handle_req


class TestM2SchemaAndExpressions(unittest.TestCase):
    def test_shell_quote_filter_and_run_generation(self) -> None:
        tpl = "git diff {{ inputs.ref | shell_quote }} {{ inputs.empty | shell_quote }}"
        validate_template_syntax(tpl)
        rendered = render_template(
            tpl,
            {"inputs": {"ref": "main; echo PWNED", "empty": ""}},
        )
        self.assertEqual(rendered, "git diff 'main; echo PWNED' ''")

        self.assertTrue(
            eval_when(
                "{{ output.p0_count > 0 and run.generation < 3 }}",
                {"output": {"p0_count": 2}, "run": {"generation": 1}},
                allow_output=True,
            )
        )

    def test_dogfood_workflow_yaml_parses_and_roundtrips(self) -> None:
        yaml_text = """
id: code-change-review-loop
name: 代码改动独立 Review 与自愈闭环
version: "1.0.0"
status: active
execution_mode: autonomous
inputs:
  repo_path: { type: string, required: true }
  base_ref:  { type: string, default: "main" }
  test_cmd:  { type: string, default: "pytest -q" }
steps:
  - id: collect_and_test
    title: 采集 Diff 与本地单测
    type: shell
    safety: read_only
    cwd: "{{ inputs.repo_path }}"
    timeout_sec: 120
    parse_json: true
    command: "echo {{ inputs.base_ref | shell_quote }}"
  - id: auto_fix
    title: 修复问题
    type: agent
    needs: [collect_and_test]
    when: "{{ not steps.collect_and_test.output.test_ok or run.generation > 0 }}"
    safety: local_write
    worker_kind: claude
    model: claude-sonnet-4-5
    cwd: "{{ inputs.repo_path }}"
    prompt: "修复 {{ inputs.repo_path }}"
  - id: independent_review
    title: 独立 Code Review
    type: agent
    needs: [collect_and_test, auto_fix]
    when: "{{ steps.collect_and_test.output.has_diff }}"
    safety: read_only
    worker_kind: claude
    cwd: "{{ inputs.repo_path }}"
    output_schema:
      p0_count: "integer"
      verdict: "string"
    reopen_on:
      when: "{{ output.p0_count > 0 }}"
      target: auto_fix
      max_loops: 2
    prompt: "审查 {{ inputs.repo_path }}"
  - id: deliver_gate
    title: 交付拍板
    type: gate
    needs: [independent_review]
    gate_prompt: "Verdict: {{ steps.independent_review.output.verdict }}"
    options:
      - { label: "通过" }
      - { label: "暂缓" }
"""
        spec = parse_workflow_yaml(yaml_text)
        self.assertEqual(spec.status, "active")
        self.assertEqual(spec.execution_mode, "autonomous")
        self.assertEqual(spec.step_map()["independent_review"].reopen_on.target, "auto_fix")
        self.assertEqual(spec.step_map()["independent_review"].reopen_on.max_loops, 2)
        roundtrip = parse_workflow_yaml(serialize_workflow_yaml(spec))
        self.assertEqual(roundtrip.id, spec.id)
        self.assertEqual(roundtrip.step_map()["independent_review"].reopen_on, spec.step_map()["independent_review"].reopen_on)

    def test_reopen_on_static_validation_rejects_non_ancestor_and_invalid_max_loops(self) -> None:
        # 1. Target is self
        bad_self = """
id: bad-reopen-self
name: Bad Self
steps:
  - id: a
    type: shell
    command: "echo ok"
    reopen_on:
      when: "{{ output.retry == true }}"
      target: a
      max_loops: 2
"""
        with self.assertRaises(WorkflowValidationError) as ctx:
            parse_workflow_yaml(bad_self)
        self.assertTrue(any("严格上游祖先" in e for e in ctx.exception.errors))

        # 2. Target is unrelated sibling branch
        bad_sibling = """
id: bad-reopen-sibling
name: Bad Sibling
steps:
  - id: a
    type: shell
    command: "echo a"
  - id: b
    type: shell
    command: "echo b"
    reopen_on:
      when: "{{ output.retry == true }}"
      target: a
      max_loops: 2
"""
        with self.assertRaises(WorkflowValidationError) as ctx:
            parse_workflow_yaml(bad_sibling)
        self.assertTrue(any("严格上游祖先" in e for e in ctx.exception.errors))

        # 3. max_loops > 5
        bad_loops = """
id: bad-reopen-loops
name: Bad Loops
steps:
  - id: a
    type: shell
    command: "echo a"
  - id: b
    type: shell
    needs: [a]
    command: "echo b"
    reopen_on:
      when: "{{ output.retry == true }}"
      target: a
      max_loops: 6
"""
        with self.assertRaises(WorkflowValidationError) as ctx:
            parse_workflow_yaml(bad_loops)
        self.assertTrue(any("max_loops" in e for e in ctx.exception.errors))

    def test_hard_safety_gate_static_validation(self) -> None:
        # prod_write without upstream gate rejected
        unsafe_prod = """
id: unsafe-prod
name: Unsafe Prod
steps:
  - id: deploy
    type: shell
    safety: prod_write
    command: "echo deploy"
"""
        with self.assertRaises(WorkflowValidationError) as ctx:
            parse_workflow_yaml(unsafe_prod)
        self.assertTrue(any("前置人工门禁" in e for e in ctx.exception.errors))

        # external_send without upstream gate rejected
        unsafe_ext = """
id: unsafe-ext
name: Unsafe Ext
steps:
  - id: notify
    type: http
    safety: external_send
    method: POST
    url: "http://127.0.0.1:9999/hook"
"""
        with self.assertRaises(WorkflowValidationError) as ctx:
            parse_workflow_yaml(unsafe_ext)
        self.assertTrue(any("前置人工门禁" in e for e in ctx.exception.errors))

        # prod_write with upstream gate but WITHOUT explicit required_gate/when choice MUST be rejected
        ambiguous_gate = """
id: ambiguous-gate
name: Ambiguous Gate
steps:
  - id: approve
    type: gate
    options: ["批准", "拒绝"]
  - id: deploy
    type: shell
    needs: [approve]
    safety: prod_write
    command: "echo deploy"
"""
        with self.assertRaises(WorkflowValidationError) as ctx_amb:
            parse_workflow_yaml(ambiguous_gate)
        self.assertTrue(any("required_gate" in e for e in ctx_amb.exception.errors))

        # Allowed with upstream gate + explicit required_gate authorization
        safe_with_gate = """
id: safe-gate
name: Safe Gate
steps:
  - id: approve
    type: gate
    options: ["批准", "拒绝"]
  - id: deploy
    type: shell
    needs: [approve]
    safety: prod_write
    required_gate:
      gate: approve
      choice: "批准"
    command: "echo deploy"
"""
        spec = parse_workflow_yaml(safe_with_gate)
        self.assertEqual(spec.step_map()["deploy"].safety, "prod_write")
        self.assertEqual(spec.step_map()["deploy"].required_gate.gate, "approve")
        self.assertEqual(spec.step_map()["deploy"].required_gate.choices, ("批准",))

        # Allowed with explicit allow_auto_write: true
        safe_override = """
id: safe-override
name: Safe Override
steps:
  - id: notify
    type: http
    safety: external_send
    allow_auto_write: true
    method: POST
    url: "http://127.0.0.1:9999/hook"
"""
        spec2 = parse_workflow_yaml(safe_override)
        self.assertTrue(spec2.step_map()["notify"].allow_auto_write)


class TestExecutorsAndDispatcher(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="wf-m2-test-"))
        self.home = self.tmp / "home"
        self.home.mkdir(parents=True, exist_ok=True)
        self.collie_dir = self.home / ".collie"
        self.env_patch = mock.patch.dict(
            os.environ,
            {
                "HOME": str(self.home),
                "COLLIE_HOME": str(self.collie_dir),
                "COLLIE_DIR": str(self.collie_dir),
                "COLLIE_WF_STATE_DIR": str(self.collie_dir / "workflow-runner"),
                "COLLIE_WF_WORKFLOWS_DIR": str(self.collie_dir / "workflows"),
                "COLLIE_HUB_URL": "",
            },
            clear=False,
        )
        self.env_patch.start()
        plugin_update.install_or_update(plugin_dir=REPO_ROOT)
        self.paths = resolve_paths()

    def tearDown(self) -> None:
        self.env_patch.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _write_workflow(self, name: str, content: str) -> Path:
        p = self.paths.workflows_dir / f"{name}.yaml"
        p.write_text(content, encoding="utf-8")
        return p

    # ---- Shell executor tests ----

    def test_shell_executor_argv_command_parse_json_exit_codes_and_timeout_kill(self) -> None:
        art = self.tmp / "shell-art"

        # 1. argv (shell=False) prevents shell injection
        res = execute_shell_step(
            argv=[sys.executable, "-c", "import json,sys; print(json.dumps({'arg': sys.argv[1]}))", "safe; echo INJECTED"],
            parse_json=True,
            artifact_dir=art / "argv",
        )
        self.assertTrue(res.ok, res.error)
        self.assertEqual(res.output, {"arg": "safe; echo INJECTED"})
        self.assertTrue((art / "argv" / "stdout.log").is_file())
        self.assertTrue((art / "argv" / "stderr.log").is_file())

        # 2. command with shell_quote prevents injection
        cmd = render_template(
            f"{sys.executable} -c 'import sys; print(sys.argv[1])' {{{{ inputs.arg | shell_quote }}}}",
            {"inputs": {"arg": "a; echo PWNED"}},
        )
        res_cmd = execute_shell_step(
            command=cmd,
            parse_json=False,
            artifact_dir=art / "cmd",
        )
        self.assertTrue(res_cmd.ok, res_cmd.error)
        self.assertEqual(res_cmd.output["exit_code"], 0)
        self.assertEqual(res_cmd.output["stdout"].strip(), "a; echo PWNED")

        # 3. parse_json extracts last JSON line even with preceding log noise
        res_json = execute_shell_step(
            argv=[sys.executable, "-c", "print('log line 1'); print('{\"p0_count\": 0, \"ok\": true}')"],
            parse_json=True,
            artifact_dir=art / "json-last",
        )
        self.assertTrue(res_json.ok, res_json.error)
        self.assertEqual(res_json.output, {"p0_count": 0, "ok": True})

        # 4. allow_exit_codes allows non-zero code in list and rejects others
        res_rc2 = execute_shell_step(
            argv=[sys.executable, "-c", "import sys; sys.exit(2)"],
            allow_exit_codes=(0, 2),
            artifact_dir=art / "rc2",
        )
        self.assertTrue(res_rc2.ok, res_rc2.error)
        self.assertEqual(res_rc2.output["exit_code"], 2)

        res_rc3 = execute_shell_step(
            argv=[sys.executable, "-c", "import sys; sys.exit(3)"],
            allow_exit_codes=(0, 2),
            artifact_dir=art / "rc3",
        )
        self.assertFalse(res_rc3.ok)
        self.assertIn("3", res_rc3.error)

        # 5. timeout kills process group cleanly
        t0 = time.monotonic()
        res_to = execute_shell_step(
            command=f"{sys.executable} -c 'import time; time.sleep(30)'",
            timeout_sec=1,
            artifact_dir=art / "timeout",
        )
        elapsed = time.monotonic() - t0
        self.assertFalse(res_to.ok)
        self.assertTrue(res_to.timed_out)
        self.assertLess(elapsed, 5.0)

    # ---- HTTP executor tests ----

    def test_http_executor_status_json_header_redaction_and_no_redirect(self) -> None:
        _MockLocalHttpHandler.requests_seen = []
        srv = http.server.HTTPServer(("127.0.0.1", 0), _MockLocalHttpHandler)
        port = int(srv.server_address[1])
        t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        t.start()
        self.addCleanup(lambda: (srv.shutdown(), srv.server_close(), t.join(timeout=2)))

        art = self.tmp / "http-art"

        # 1. POST with JSON body, expect_status=[201], secret header redaction
        res = execute_http_step(
            method="POST",
            url=f"http://127.0.0.1:{port}/created",
            headers={
                "Authorization": "Bearer top-secret-token",
                "X-Api-Key": "secret-api-key-999",
                "Cookie": "sid=secret-cookie",
                "X-Custom-Trace": "trace-123",
            },
            body={"hello": "world"},
            expect_status=(201,),
            parse_json=True,
            timeout_sec=5,
            artifact_dir=art / "post",
        )
        self.assertTrue(res.ok, res.error)
        self.assertTrue(res.output["created"])
        self.assertIn("world", res.output["echo"])

        log_text = (art / "post" / "http.log").read_text(encoding="utf-8")
        self.assertNotIn("top-secret-token", log_text)
        self.assertNotIn("secret-api-key-999", log_text)
        self.assertNotIn("secret-cookie", log_text)
        self.assertNotIn("super-secret-cookie", log_text)
        self.assertIn("***REDACTED***", log_text)
        self.assertIn("trace-123", log_text)

        # 2. parse_json=False returns structured status/headers/body
        res_plain = execute_http_step(
            method="GET",
            url=f"http://127.0.0.1:{port}/plain",
            parse_json=False,
            artifact_dir=art / "plain",
        )
        self.assertTrue(res_plain.ok, res_plain.error)
        self.assertEqual(res_plain.output["status"], 200)
        self.assertEqual(res_plain.output["body"], "hello plain text")

        # 3. Unexpected status fails cleanly
        res_err = execute_http_step(
            method="GET",
            url=f"http://127.0.0.1:{port}/err500",
            expect_status=(200,),
            artifact_dir=art / "err500",
        )
        self.assertFalse(res_err.ok)
        self.assertIn("500", res_err.error)

        # 4. Redirect strictly refused
        res_redir = execute_http_step(
            method="GET",
            url=f"http://127.0.0.1:{port}/redirect",
            headers={"Authorization": "Bearer never-leak"},
            artifact_dir=art / "redir",
        )
        self.assertFalse(res_redir.ok)
        self.assertIn("重定向", res_redir.error)

    # ---- Runtime hard safety gate test ----

    def test_runtime_hard_safety_gate_blocks_skipped_gate_and_allows_completed_gate(self) -> None:
        self._write_workflow(
            "runtime-safety",
            """
id: runtime-safety
name: Runtime Safety Gate
inputs:
  skip_gate: { type: boolean, default: true }
steps:
  - id: prep
    type: shell
    command: "echo prep"
  - id: unrelated_gate
    type: gate
    needs: [prep]
    options: ["批准", "拒绝"]
  - id: approval
    type: gate
    needs: [prep]
    when: "{{ not inputs.skip_gate }}"
    options:
      - label: 批准
        value: approve
      - label: 拒绝
        value: reject
  - id: prod_push
    type: shell
    needs: [unrelated_gate, approval]
    when: "{{ steps.prep.status == 'completed' }}"
    safety: prod_write
    required_gate:
      gate: approval
      choice: approve
    command: "echo push"
""",
        )
        eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        # Case 1: Required gate is skipped even though unrelated_gate was approved -> prod_push skipped & run completes
        r1 = eng.start("runtime-safety", {"skip_gate": True})
        rid1 = r1["run_id"]
        c1 = eng.step_start(rid1, "prep")["claim_id"]
        eng.step_done(rid1, "prep", claim_id=c1)
        eng.gate_decide(rid1, "unrelated_gate", choice="批准")
        st1 = eng.get_status(rid1, include_events=True)
        self.assertEqual(next(s for s in st1["steps"] if s["step_id"] == "approval")["status"], "skipped")
        self.assertEqual(next(s for s in st1["steps"] if s["step_id"] == "prod_push")["status"], "skipped")
        self.assertEqual(st1["status"], "completed")
        self.assertTrue(
            any(
                ev["event_type"] == "step_skipped"
                and ev["step_id"] == "prod_push"
                and ev["payload"].get("reason") == "required_gate_not_approved"
                for ev in st1["events"]
            )
        )
        with self.assertRaises(EngineError):
            eng.step_start(rid1, "prod_push")

        # Case 2: Required gate is completed with REJECT ("拒绝") while unrelated_gate is approved -> prod_push skipped & run completes
        r_rej = eng.start("runtime-safety", {"skip_gate": False})
        rid_rej = r_rej["run_id"]
        c_rej = eng.step_start(rid_rej, "prep")["claim_id"]
        eng.step_done(rid_rej, "prep", claim_id=c_rej)
        eng.gate_decide(rid_rej, "unrelated_gate", choice="批准")
        eng.gate_decide(rid_rej, "approval", choice="拒绝")
        st_rej = eng.get_status(rid_rej)
        self.assertEqual(next(s for s in st_rej["steps"] if s["step_id"] == "prod_push")["status"], "skipped")
        self.assertEqual(st_rej["status"], "completed")
        with self.assertRaises(EngineError):
            eng.step_start(rid_rej, "prod_push")

        # Case 3: Required gate is explicitly APPROVED -> step_start on prod_push succeeds
        r2 = eng.start("runtime-safety", {"skip_gate": False})
        rid2 = r2["run_id"]
        c2 = eng.step_start(rid2, "prep")["claim_id"]
        eng.step_done(rid2, "prep", claim_id=c2)
        eng.gate_decide(rid2, "unrelated_gate", choice="拒绝")
        eng.gate_decide(rid2, "approval", choice="批准")
        started = eng.step_start(rid2, "prod_push")
        self.assertEqual(started["status"], "running")

    # ---- Bounded reopen_on self-healing loop test ----

    def test_reopen_on_bounded_loop_and_max_loops_cap(self) -> None:
        self._write_workflow(
            "loop-flow",
            """
id: loop-flow
name: Bounded Loop Flow
steps:
  - id: scan
    type: shell
    command: "echo ok"
  - id: fix
    type: agent
    needs: [scan]
    when: "{{ run.generation > 0 }}"
    prompt: "fix issues round {{ run.generation }}"
  - id: review
    type: agent
    needs: [scan, fix]
    when: "{{ steps.scan.status == 'completed' }}"
    output_schema:
      p0_count: "integer"
    reopen_on:
      when: "{{ output.p0_count > 0 }}"
      target: fix
      max_loops: 2
    prompt: "review code"
  - id: final_gate
    type: gate
    needs: [review]
    options: ["通过", "打回"]
""",
        )
        eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        rid = eng.start("loop-flow", {})["run_id"]

        # scan completes -> fix skipped on gen 0 -> review ready
        c_scan = eng.step_start(rid, "scan")["claim_id"]
        eng.step_done(rid, "scan", claim_id=c_scan)
        st = eng.get_status(rid)
        self.assertEqual(next(s for s in st["steps"] if s["step_id"] == "fix")["status"], "skipped")
        self.assertEqual([s["step_id"] for s in eng.next(rid)["ready_steps"]], ["review"])

        # Round 0 review finds p0_count=2 -> triggers reopen_on(fix), loop_count=1, generation=1
        c_rev0 = eng.step_start(rid, "review", worker="w-rev0")["claim_id"]
        d0 = eng.step_done(rid, "review", output_data={"p0_count": 2}, claim_id=c_rev0)
        self.assertTrue(d0["reopen_triggered"])
        self.assertEqual(d0["reopen_target"], "fix")
        self.assertEqual(d0["loop_count"], 1)
        self.assertEqual(d0["ready_steps"], ["fix"])

        # Round 1: fix runs (run.generation == 1 > 0), then review finds p0_count=1 -> loop_count=2
        c_fix1 = eng.step_start(rid, "fix", worker="w-fix1")["claim_id"]
        eng.step_done(rid, "fix", claim_id=c_fix1)
        c_rev1 = eng.step_start(rid, "review", worker="w-rev1")["claim_id"]
        d1 = eng.step_done(rid, "review", output_data={"p0_count": 1}, claim_id=c_rev1)
        self.assertTrue(d1["reopen_triggered"])
        self.assertEqual(d1["loop_count"], 2)
        self.assertEqual(d1["ready_steps"], ["fix"])

        # Round 2: fix runs, review STILL finds p0_count=1 -> hits max_loops=2 cap -> proceeds to final_gate!
        c_fix2 = eng.step_start(rid, "fix", worker="w-fix2")["claim_id"]
        eng.step_done(rid, "fix", claim_id=c_fix2)
        c_rev2 = eng.step_start(rid, "review", worker="w-rev2")["claim_id"]
        d2 = eng.step_done(rid, "review", output_data={"p0_count": 1}, claim_id=c_rev2)
        self.assertFalse(d2["reopen_triggered"])
        self.assertEqual(d2["loop_count"], 2)
        self.assertEqual(d2["run_status"], "waiting_gate")
        self.assertEqual(d2["waiting_gates"], ["final_gate"])

    # ---- Autonomous E2E: shell -> agent -> reopen_on -> agent -> gate -> shell with ZERO intermediate Router wakeups ----

    def test_autonomous_dispatcher_e2e_and_zero_intermediate_router_wakeups(self) -> None:
        self._write_workflow(
            "auto-e2e",
            f"""
id: auto-e2e
name: Autonomous E2E
execution_mode: autonomous
inputs:
  tag: {{ type: string, default: "v1" }}
steps:
  - id: s1_shell
    title: Shell Step 1
    type: shell
    parse_json: true
    argv: ["{sys.executable}", "-c", "import json,sys; print(json.dumps({{'tag': sys.argv[1], 'ok': True}}))", "{{{{ inputs.tag }}}}"]
  - id: s2_shell
    title: Shell Step 2
    type: shell
    needs: [s1_shell]
    parse_json: true
    command: "{sys.executable} -c 'import json; print(json.dumps(dict(chained=True)))'"
  - id: a1_fix
    title: Agent Fix
    type: agent
    needs: [s2_shell]
    worker_kind: claude
    model: claude-sonnet-4-5
    effort: high
    cwd: "{self.tmp}"
    prompt: "Fix based on {{{{ steps.s1_shell.output.tag }}}}"
  - id: a2_review
    title: Agent Review
    type: agent
    needs: [a1_fix]
    worker_kind: claude
    effort: medium
    output_schema:
      p0_count: "integer"
    reopen_on:
      when: "{{{{ output.p0_count > 0 }}}}"
      target: a1_fix
      max_loops: 1
    prompt: "Review fix"
  - id: g1
    title: Final Gate
    type: gate
    needs: [a2_review]
    gate_prompt: "Review p0={{{{ steps.a2_review.output.p0_count }}}}"
    options: ["批准发布", "暂缓"]
  - id: s3_done
    title: Final Shell
    type: shell
    needs: [g1]
    when: "{{{{ steps.g1.choice == '批准发布' }}}}"
    argv: ["{sys.executable}", "-c", "print('delivered')"]
""",
        )

        spawn_calls: List[Tuple[List[str], Optional[str]]] = []
        hook_calls: List[Dict[str, Any]] = []

        def fake_cli(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
            spawn_calls.append((list(argv), stdin_text))
            return CommandResult(returncode=0, stdout="spawned ok\n")

        def fake_hook(collie_dir: Path, **kwargs: Any) -> Dict[str, Any]:
            hook_calls.append(dict(kwargs))
            return {"dispatched": True, "status": 202, "action": kwargs.get("action")}

        dispatcher = WorkflowDispatcher(
            paths=self.paths,
            tick_interval_sec=0.1,
            reap_interval_sec=300.0,
            cli_runner=fake_cli,
            hook_notifier=fake_hook,
            collie_bin="/mock/collie",
            collie_wf_bin="/mock/collie-wf",
        )
        self.addCleanup(dispatcher.stop)
        app = WorkflowApp(paths=self.paths, hook_notifier=fake_hook, dispatcher=dispatcher)

        # Start run via HTTP facade with a topic -> MUST produce 0 Router wakeups!
        started = app.start_run({"workflow_id": "auto-e2e", "inputs": {"tag": "rel-42"}, "topic": "自动发版验证"})
        rid = started["started"]["run_id"]
        self.assertFalse(started["hook"]["dispatched"])
        self.assertEqual(started["hook"]["reason"], "autonomous_suppressed")
        self.assertEqual(len(hook_calls), 0)

        # Tick 1 -> runs s1_shell -> 0 Router wakeups
        dispatcher.tick()
        self.assertTrue(dispatcher.wait_idle(timeout=5.0))
        self.assertEqual(len(hook_calls), 0)

        # Tick 2 -> runs s2_shell -> 0 Router wakeups
        dispatcher.tick()
        self.assertTrue(dispatcher.wait_idle(timeout=5.0))
        self.assertEqual(len(hook_calls), 0)

        # Tick 3 -> dispatches a1_fix via collie spawn -> verify exact CLI flags & stdin prompt, 0 Router wakeups!
        dispatcher.tick()
        self.assertTrue(dispatcher.wait_idle(timeout=5.0))
        self.assertEqual(len(spawn_calls), 1)
        self.assertEqual(len(hook_calls), 0)

        argv0, prompt0 = spawn_calls[0]
        self.assertEqual(argv0[0:2], ["/mock/collie", "spawn"])
        self.assertIn("--name", argv0)
        self.assertIn("--kind", argv0)
        self.assertEqual(argv0[argv0.index("--kind") + 1], "claude")
        self.assertIn("--model", argv0)
        self.assertEqual(argv0[argv0.index("--model") + 1], "claude-sonnet-4-5")
        self.assertIn("--effort", argv0)
        self.assertIn("--cwd", argv0)
        self.assertIn("--topic", argv0)
        self.assertEqual(argv0[argv0.index("--topic") + 1], "自动发版验证")
        self.assertNotIn("--machine", argv0)  # unset optional flag omitted
        self.assertIn("--oneshot", argv0)
        self.assertIn("--no-turn-end-wake", argv0)
        assert prompt0 is not None
        self.assertIn("Fix based on rel-42", prompt0)
        self.assertIn("step-done", prompt0)
        self.assertIn("--claim-id", prompt0)
        self.assertIn("output.json", prompt0)

        # Agent settles a1_fix -> Tick 4 dispatches a2_review -> 0 Router wakeups!
        eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        st = eng.get_status(rid)
        a1_claim = next(s for s in st["steps"] if s["step_id"] == "a1_fix")["claim_id"]
        eng.step_done(rid, "a1_fix", summary="fixed", claim_id=a1_claim)

        dispatcher.tick()
        self.assertTrue(dispatcher.wait_idle(timeout=5.0))
        self.assertEqual(len(spawn_calls), 2)
        self.assertEqual(len(hook_calls), 0)
        _, prompt1 = spawn_calls[1]
        assert prompt1 is not None
        self.assertIn("p0_count", prompt1)  # output_schema included in self-settlement prompt

        # a2_review returns p0_count=1 -> triggers reopen_on -> Tick 5 dispatches a1_fix (gen 1) -> STILL 0 Router wakeups!
        st = eng.get_status(rid)
        a2_claim = next(s for s in st["steps"] if s["step_id"] == "a2_review")["claim_id"]
        eng.step_done(rid, "a2_review", output_data={"p0_count": 1}, claim_id=a2_claim)

        dispatcher.tick()
        self.assertTrue(dispatcher.wait_idle(timeout=5.0))
        self.assertEqual(len(spawn_calls), 3)
        self.assertEqual(len(hook_calls), 0)
        self.assertIn("-g1a1", spawn_calls[2][0][spawn_calls[2][0].index("--name") + 1])

        # Second round: a1_fix done -> a2_review returns p0_count=0 -> enters g1 waiting_gate -> EXACTLY 1 Router wakeup!
        st = eng.get_status(rid)
        a1_claim2 = next(s for s in st["steps"] if s["step_id"] == "a1_fix")["claim_id"]
        eng.step_done(rid, "a1_fix", summary="fixed round 2", claim_id=a1_claim2)
        dispatcher.tick()
        self.assertTrue(dispatcher.wait_idle(timeout=5.0))
        self.assertEqual(len(hook_calls), 0)

        st = eng.get_status(rid)
        a2_claim2 = next(s for s in st["steps"] if s["step_id"] == "a2_review")["claim_id"]
        eng.step_done(rid, "a2_review", output_data={"p0_count": 0}, claim_id=a2_claim2)

        dispatcher.tick()
        self.assertEqual(len(hook_calls), 1)
        self.assertEqual(hook_calls[0]["action"], "waiting_gate")
        self.assertEqual(hook_calls[0]["topic"], "自动发版验证")

        # Repeated tick MUST NOT duplicate waiting_gate notification
        dispatcher.tick()
        self.assertEqual(len(hook_calls), 1)

        # Human decides gate via HTTP facade (with pinned generation=1 after reopen_on) -> dispatcher runs s3_done -> emits run_completed!
        dec = app.gate_decide(rid, "g1", {"choice": "批准发布", "expected_generation": 1})
        self.assertFalse(dec["hook"]["dispatched"])
        self.assertEqual(len(hook_calls), 1)

        dispatcher.tick()
        self.assertTrue(dispatcher.wait_idle(timeout=5.0))
        dispatcher.tick()
        self.assertEqual(len(hook_calls), 2)
        self.assertEqual(hook_calls[1]["action"], "run_completed")
        self.assertEqual(hook_calls[1]["topic"], "自动发版验证")
        self.assertEqual(eng.get_status(rid)["status"], "completed")

    # ---- True timeout & true cancel calling `collie stop` ----

    def test_true_timeout_and_true_cancel_call_collie_stop_and_kill_shell(self) -> None:
        self._write_workflow(
            "stop-test",
            f"""
id: stop-test
name: Stop & Timeout Test
steps:
  - id: agent_a
    type: agent
    timeout_sec: 10
    max_retries: 0
    prompt: "slow agent"
""",
        )

        cli_calls: List[List[str]] = []
        hook_calls: List[Dict[str, Any]] = []

        def fake_cli(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
            cli_calls.append(list(argv))
            return CommandResult(returncode=0, stdout="ok")

        def fake_hook(collie_dir: Path, **kwargs: Any) -> Dict[str, Any]:
            hook_calls.append(dict(kwargs))
            return {"dispatched": True, "status": 202, "action": kwargs.get("action")}

        # 1. True timeout calls `collie stop <worker_name>` and emits `step_failed`
        past = datetime.now(timezone.utc) - timedelta(seconds=60)
        past_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths), now_fn=lambda: past)
        rid1 = past_eng.start("stop-test", {}, topic="超时止损测试")["run_id"]
        past_eng.step_start(rid1, "agent_a", worker="wf-to1-agent_a-g0a1")

        dispatcher = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=300.0,
            cli_runner=fake_cli,
            hook_notifier=fake_hook,
            collie_bin="/mock/collie",
        )
        self.addCleanup(dispatcher.stop)

        tick_res = dispatcher.tick()
        self.assertEqual(tick_res["stopped_on_timeout"], ["wf-to1-agent_a-g0a1"])
        self.assertIn(["/mock/collie", "stop", "wf-to1-agent_a-g0a1"], cli_calls)
        self.assertEqual(len(hook_calls), 1)
        self.assertEqual(hook_calls[0]["action"], "step_failed")
        self.assertEqual(hook_calls[0]["topic"], "超时止损测试")

        # 2. True cancel via WorkflowApp calls `collie stop <worker_name>` and kills running shell
        self._write_workflow(
            "cancel-mix",
            f"""
id: cancel-mix
name: Cancel Mix
steps:
  - id: slow_shell
    type: shell
    timeout_sec: 60
    command: "{sys.executable} -c 'import time; time.sleep(30)'"
  - id: agent_b
    type: agent
    prompt: "parallel agent"
""",
        )
        cli_calls.clear()
        app = WorkflowApp(paths=self.paths, hook_notifier=fake_hook, dispatcher=dispatcher)
        rid2 = app.start_run({"workflow_id": "cancel-mix", "inputs": {}})["started"]["run_id"]
        dispatcher.tick()
        time.sleep(0.25)  # let shell Popen register in _active_procs and agent spawn finish

        st_before = WorkflowEngine(paths=self.paths, config=load_config(self.paths)).get_status(rid2)
        agent_wname = next(s for s in st_before["steps"] if s["step_id"] == "agent_b")["worker_name"]
        self.assertTrue(agent_wname)

        cancel_resp = app.cancel_run(rid2, {"reason": "user abort"})
        self.assertEqual(cancel_resp["run"]["status"], "cancelled")
        self.assertIn(["/mock/collie", "stop", agent_wname], cli_calls)
        self.assertTrue(dispatcher.wait_idle(timeout=3.0))

    # ---- 10s Crash Reaper recovering dead worker ----

    def test_crash_reaper_recovers_dead_worker_and_triggers_retry_or_fail_hook(self) -> None:
        self._write_workflow(
            "reap-test",
            """
id: reap-test
name: Crash Reaper Test
steps:
  - id: work
    type: agent
    max_retries: 1
    prompt: "do work"
""",
        )

        worker_states: Dict[str, CommandResult] = {}
        hook_calls: List[Dict[str, Any]] = []

        def fake_cli(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
            if len(argv) >= 3 and argv[1] == "show":
                return worker_states.get(argv[2], CommandResult(returncode=1, stderr="not found"))
            return CommandResult(returncode=0, stdout="ok")

        def fake_hook(collie_dir: Path, **kwargs: Any) -> Dict[str, Any]:
            hook_calls.append(dict(kwargs))
            return {"dispatched": True, "status": 202, "action": kwargs.get("action")}

        old_time = datetime.now(timezone.utc) - timedelta(seconds=30)
        old_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths), now_fn=lambda: old_time)
        rid = old_eng.start("reap-test", {}, topic="崩溃回收测试")["run_id"]
        old_eng.step_start(rid, "work", worker="wf-reap-work-g0a1")

        dispatcher = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=0.0,
            reap_min_age_sec=15.0,
            cli_runner=fake_cli,
            hook_notifier=fake_hook,
            collie_bin="/mock/collie",
        )
        self.addCleanup(dispatcher.stop)

        # 1. Worker alive -> NOT reaped
        worker_states["wf-reap-work-g0a1"] = CommandResult(returncode=0, stdout="worker: wf-reap-work-g0a1\nstate: running\n")
        self.assertEqual(dispatcher.reap_crashed_workers(), [])
        self.assertEqual(len(hook_calls), 0)

        # 2. Worker exited without settlement -> reaped, retry scheduled (attempt 1 of max_retries=1), 0 Router wakeups!
        worker_states["wf-reap-work-g0a1"] = CommandResult(returncode=0, stdout="worker: wf-reap-work-g0a1\nstate: exited\n")
        reaped1 = dispatcher.reap_crashed_workers()
        self.assertEqual(len(reaped1), 1)
        self.assertTrue(reaped1[0]["retry_scheduled"])
        cur = WorkflowEngine(paths=self.paths, config=load_config(self.paths)).get_status(rid)
        self.assertEqual(cur["steps"][0]["status"], "pending")
        self.assertEqual(len(hook_calls), 0)

        # 3. Retry attempt also dies -> retries exhausted -> terminal failed + Router `step_failed` wakeup!
        old_eng.step_start(rid, "work", worker="wf-reap-work-g0a2")
        worker_states["wf-reap-work-g0a2"] = CommandResult(returncode=1, stderr="worker not found")
        tick_res = dispatcher.tick(force_reap=True)
        self.assertEqual(len(tick_res["reaped"]), 1)
        self.assertFalse(tick_res["reaped"][0]["retry_scheduled"])
        self.assertEqual(len(hook_calls), 1)
        self.assertEqual(hook_calls[0]["action"], "step_failed")
        self.assertEqual(hook_calls[0]["topic"], "崩溃回收测试")

    def test_agent_liveness_unlimited_wall_clock_and_stall_blocked_reaping(self) -> None:
        # 1. Parser unit checks: ago durations, volatile last-active stripping, dead/blocked/working
        self.assertEqual(parse_last_active_ago_sec("last active: 12-30 17:43 (0s ago)"), 0)
        self.assertEqual(parse_last_active_ago_sec("last active: 12-30 17:43 (15m ago)"), 900)
        self.assertEqual(parse_last_active_ago_sec("last active: 12-30 17:43 (1h5m3s ago)"), 3903)
        self.assertEqual(parse_last_active_ago_sec("last active: 12-30 17:43 (2d3h ago)"), 2 * 86400 + 3 * 3600)

        l1 = inspect_worker_liveness(
            0, "status: working\nlast active: 12-30 17:43 (1m ago)\nscreen:\nfrozen output\n", ""
        )
        l2 = inspect_worker_liveness(
            0, "status: working\nlast active: 12-30 17:49 (7m ago)\nscreen:\nfrozen output\n", ""
        )
        self.assertFalse(l1["dead"])
        self.assertTrue(l1["working"])
        self.assertFalse(l1["blocked"])
        # Ticking `(Xm ago)` on identical screen MUST keep identical fingerprint!
        self.assertEqual(l1["fingerprint"], l2["fingerprint"])
        self.assertEqual(l2["last_active_ago_sec"], 420)

        lb = inspect_worker_liveness(0, "status: blocked\nlast active: 12-30 17:43 (2m ago)\n", "")
        self.assertFalse(lb["dead"])
        self.assertTrue(lb["blocked"])
        self.assertFalse(lb["working"])

        lg = inspect_worker_liveness(0, "status: gone\n", "")
        self.assertTrue(lg["dead"])

        # 2. Schema semantics:
        #    - Under default config (default_timeout_sec=0): shell=120s, autonomous agent=unlimited + 900s stall
        #    - Under explicit positive default_timeout_sec=900: omitted agent inherits 900s; explicit 0 stays unlimited
        liveness_yaml = """
id: liveness-schema
name: Liveness Schema
steps:
  - id: sh
    type: shell
    command: "echo ok"
  - id: ag_default
    type: agent
    needs: [sh]
    prompt: "work"
  - id: ag_zero_wall
    type: agent
    needs: [ag_default]
    timeout_sec: 0
    stall_timeout_sec: 300
    prompt: "work long"
  - id: ag_explicit_wall
    type: agent
    needs: [ag_zero_wall]
    timeout_sec: 60
    stall_timeout_sec: 0
    prompt: "legacy wall cap"
"""
        spec_zero_cfg = parse_workflow_yaml(liveness_yaml, default_timeout_sec=0)
        smap0 = spec_zero_cfg.step_map()
        self.assertEqual(smap0["sh"].timeout_sec, 120)
        self.assertIsNone(smap0["sh"].stall_timeout_sec)
        self.assertIsNone(smap0["ag_default"].timeout_sec)
        self.assertEqual(smap0["ag_default"].stall_timeout_sec, 900)
        self.assertIsNone(smap0["ag_zero_wall"].timeout_sec)
        self.assertEqual(smap0["ag_zero_wall"].stall_timeout_sec, 300)
        self.assertEqual(smap0["ag_explicit_wall"].timeout_sec, 60)
        self.assertIsNone(smap0["ag_explicit_wall"].stall_timeout_sec)

        spec_pos_cfg = parse_workflow_yaml(liveness_yaml, default_timeout_sec=900)
        smap_pos = spec_pos_cfg.step_map()
        self.assertEqual(smap_pos["ag_default"].timeout_sec, 900)
        self.assertIsNone(smap_pos["ag_zero_wall"].timeout_sec)
        self.assertEqual(smap_pos["ag_explicit_wall"].timeout_sec, 60)

        # Round-trip preserves explicit timeout_sec=0 as None even under positive default_timeout_sec=900,
        # while an omitted step serialized under default_timeout_sec=0 still inherits 900 when re-parsed with 900.
        rt = parse_workflow_yaml(serialize_workflow_yaml(spec_zero_cfg), default_timeout_sec=900)
        self.assertEqual(rt.step_map()["ag_default"].timeout_sec, 900)
        self.assertIsNone(rt.step_map()["ag_zero_wall"].timeout_sec)
        self.assertEqual(rt.step_map()["ag_zero_wall"].stall_timeout_sec, 300)
        self.assertEqual(rt.step_map()["ag_explicit_wall"].timeout_sec, 60)
        self.assertIsNone(rt.step_map()["ag_explicit_wall"].stall_timeout_sec)

        # 3. Runtime behavior: active agent running 3600s is NEVER killed; frozen stall & BLOCKED ARE reaped + stopped
        self._write_workflow(
            "liveness-demo",
            """
id: liveness-demo
name: Liveness Demo
execution_mode: autonomous
steps:
  - id: work
    type: agent
    timeout_sec: 0
    stall_timeout_sec: 300
    prompt: "long active task"
""",
        )

        mono_now = [1000.0]
        stop_calls: List[str] = []
        worker_outputs: Dict[str, CommandResult] = {}
        hook_calls: List[Dict[str, Any]] = []

        def fake_cli(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
            if len(argv) >= 3 and argv[1] == "show":
                return worker_outputs.get(argv[2], CommandResult(returncode=1, stderr="not found"))
            if len(argv) >= 3 and argv[1] == "stop":
                stop_calls.append(argv[2])
                return CommandResult(returncode=0, stdout="stopped")
            return CommandResult(returncode=0, stdout="ok")

        def fake_hook(collie_dir: Path, **kwargs: Any) -> Dict[str, Any]:
            hook_calls.append(dict(kwargs))
            return {"dispatched": True, "status": 202, "action": kwargs.get("action")}

        # Started 1 hour ago (3600s >> old 480s/900s wall clock)
        hour_ago = datetime.now(timezone.utc) - timedelta(seconds=3600)
        old_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths), now_fn=lambda: hour_ago)
        rid = old_eng.start("liveness-demo", {}, topic="长任务活度")["run_id"]
        old_eng.step_start(rid, "work", worker="wf-live-work-g0a1")

        dispatcher = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=0.0,
            reap_min_age_sec=15.0,
            cli_runner=fake_cli,
            hook_notifier=fake_hook,
            collie_bin="/mock/collie",
            monotonic_fn=lambda: mono_now[0],
        )
        self.addCleanup(dispatcher.stop)

        # 3a. Wall-clock sweep_timeouts MUST NOT kill an unlimited agent even after 3600s!
        self.assertEqual(WorkflowEngine(paths=self.paths, config=load_config(self.paths)).sweep_timeouts(), [])

        # 3b. Worker keeps advancing screen output across 800s (> stall_timeout_sec=300) -> NEVER killed!
        for step_idx, t_val in enumerate((1000.0, 1200.0, 1400.0, 1600.0, 1800.0)):
            mono_now[0] = t_val
            worker_outputs["wf-live-work-g0a1"] = CommandResult(
                returncode=0,
                stdout=f"status: working\nlast active: 12-30 17:43 (10s ago)\nscreen:\ntool step {step_idx} running...\n",
            )
            self.assertEqual(dispatcher.reap_crashed_workers(), [])
        self.assertEqual(stop_calls, [])

        # 3c. Worker freezes on same screen while `(Xm ago)` ticks and 310s elapse -> STOPPED & REAPED!
        worker_outputs["wf-live-work-g0a1"] = CommandResult(
            returncode=0,
            stdout="status: working\nlast active: 12-30 17:49 (2m ago)\nscreen:\ntool step 4 running...\n",
        )
        mono_now[0] = 1950.0
        self.assertEqual(dispatcher.reap_crashed_workers(), [])  # 150s < 300s

        worker_outputs["wf-live-work-g0a1"] = CommandResult(
            returncode=0,
            stdout="status: working\nlast active: 12-30 17:52 (5m ago)\nscreen:\ntool step 4 running...\n",
        )
        mono_now[0] = 2110.0  # 310s >= 300s since last progress at 1800.0
        tick_res = dispatcher.tick(force_reap=True)
        self.assertEqual(len(tick_res["reaped"]), 1)
        self.assertEqual(tick_res["reaped"][0]["reason"], "stall")
        self.assertEqual(stop_calls, ["wf-live-work-g0a1"])
        st = WorkflowEngine(paths=self.paths, config=load_config(self.paths)).get_status(rid)
        self.assertEqual(st["status"], "failed")
        self.assertIn("Liveness Stall", st["steps"][0]["error"])
        self.assertEqual(len(hook_calls), 1)
        self.assertEqual(hook_calls[0]["action"], "step_failed")

        # 3d. Worker stuck in BLOCKED >= stall_timeout_sec -> STOPPED & REAPED!
        rid_blk = old_eng.start("liveness-demo", {}, topic="阻塞回收")["run_id"]
        old_eng.step_start(rid_blk, "work", worker="wf-blk-work-g0a1")
        stop_calls.clear()
        mono_now[0] = 3000.0
        worker_outputs["wf-blk-work-g0a1"] = CommandResult(
            returncode=0,
            stdout="status: blocked\nlast active: 12-30 17:55 (5s ago)\nscreen:\nwaiting approval...\n",
        )
        self.assertEqual(dispatcher.reap_crashed_workers(), [])
        mono_now[0] = 3305.0
        reaped_blk = dispatcher.reap_crashed_workers()
        self.assertEqual(len(reaped_blk), 1)
        self.assertEqual(reaped_blk[0]["reason"], "stall")
        self.assertEqual(stop_calls, ["wf-blk-work-g0a1"])
        st_blk = WorkflowEngine(paths=self.paths, config=load_config(self.paths)).get_status(rid_blk)
        self.assertEqual(st_blk["status"], "failed")
        self.assertIn("BLOCKED", st_blk["steps"][0]["error"])

    # ---- Router-managed escape hatch & draft_feedback hook ----

    def test_router_managed_mode_and_draft_feedback_hook(self) -> None:
        self._write_workflow(
            "legacy-router-managed",
            """
id: legacy-router-managed
name: Router Managed Flow
execution_mode: router_managed
steps:
  - id: s1
    type: shell
    command: "echo hi"
""",
        )

        # Autonomous vs router_managed hook filtering rules
        self.assertFalse(should_notify_router("start", execution_mode="autonomous", dispatcher_active=True))
        self.assertFalse(should_notify_router("gate_decide", execution_mode="autonomous", dispatcher_active=True))
        for ev in AUTONOMOUS_WAKE_EVENTS:
            self.assertTrue(should_notify_router(ev, execution_mode="autonomous", dispatcher_active=True))
        self.assertTrue(should_notify_router("start", execution_mode="router_managed", dispatcher_active=True))
        self.assertTrue(should_notify_router("start", execution_mode="autonomous", dispatcher_active=False))

        # Dispatcher skips router_managed runs
        hook_calls: List[Dict[str, Any]] = []
        dispatcher = WorkflowDispatcher(
            paths=self.paths,
            hook_notifier=lambda cd, **kw: hook_calls.append(kw) or {"dispatched": True},
        )
        self.addCleanup(dispatcher.stop)
        app = WorkflowApp(
            paths=self.paths,
            hook_notifier=lambda cd, **kw: hook_calls.append(kw) or {"dispatched": True},
            dispatcher=dispatcher,
        )
        res = app.start_run({"workflow_id": "legacy-router-managed", "inputs": {}})
        self.assertTrue(res["hook"]["dispatched"])
        self.assertEqual(len(hook_calls), 1)
        self.assertEqual(hook_calls[0]["action"], "start")

        tick_out = dispatcher.tick()
        self.assertEqual(tick_out["dispatched"], [])

        # draft_feedback payload & loopback delivery
        payload = build_draft_feedback_payload(
            "code-change-review-loop",
            "把 independent_review 超时调到 600s",
            step_id="independent_review",
            origin_topic="代码审查流",
            review_url="http://127.0.0.1:7788/plugins/workflow-runner/?wf=code-change-review-loop&mode=review",
            change_note="初始草案",
        )
        self.assertEqual(payload["meta"]["action"], "draft_feedback")
        self.assertEqual(payload["meta"]["workflow_id"], "code-change-review-loop")
        self.assertEqual(payload["meta"]["step_id"], "independent_review")
        self.assertEqual(payload["meta"]["topic"], "代码审查流")
        self.assertEqual(payload["topic"], "代码审查流")
        self.assertIn("600s", payload["text"])

        # Deliver draft_feedback to loopback mock Hub and verify X-Collie-Topic header
        received: List[Tuple[str, Dict[str, str], Dict[str, Any]]] = []

        class _HubMock(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def do_POST(self) -> None:
                size = int(self.headers.get("Content-Length") or "0")
                raw = self.rfile.read(size) if size > 0 else b"{}"
                hdrs = {k.lower(): v for k, v in self.headers.items()}
                received.append((self.path, hdrs, json.loads(raw.decode("utf-8"))))
                resp = json.dumps({"ok": True, "trigger": "t99"}).encode("utf-8")
                self.send_response(202)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(resp)))
                self.end_headers()
                self.wfile.write(resp)

        hub = http.server.HTTPServer(("127.0.0.1", 0), _HubMock)
        hub_port = int(hub.server_address[1])
        ht = threading.Thread(target=hub.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        ht.start()
        self.addCleanup(lambda: (hub.shutdown(), hub.server_close(), ht.join(timeout=2)))
        (self.paths.collie_dir / "addr").write_text(f"127.0.0.1:{hub_port}\n", encoding="utf-8")

        fb = notify_draft_feedback(
            self.paths.collie_dir,
            "code-change-review-loop",
            "需要增加测试步骤",
            origin_topic="代码审查流",
        )
        self.assertTrue(fb["dispatched"], fb)
        self.assertEqual(len(received), 1)
        self.assertEqual(received[0][0], "/hooks/workflow-runner")
        self.assertTrue(received[0][1].get("x-collie-topic"))
        self.assertEqual(received[0][2]["topic"], "代码审查流")
        self.assertEqual(received[0][2]["meta"]["action"], "draft_feedback")
        self.assertEqual(received[0][2]["meta"]["topic"], "代码审查流")

        # Verify notify_router with topic passes topic in JSON & ASCII-safe X-Collie-Topic header, and suppresses start in autonomous mode
        suppressed = notify_router(
            self.paths.collie_dir,
            action="start",
            run_detail={"run_id": "r-1", "workflow_id": "w-1", "execution_mode": "autonomous"},
            dispatcher_active=True,
        )
        self.assertFalse(suppressed["dispatched"])
        self.assertEqual(len(received), 1)

        sent = notify_router(
            self.paths.collie_dir,
            action="run_completed",
            run_detail={"run_id": "r-1", "workflow_id": "w-1", "status": "completed", "topic": "review-topic", "steps": []},
            execution_mode="autonomous",
            dispatcher_active=True,
        )
        self.assertTrue(sent["dispatched"], sent)
        self.assertEqual(len(received), 2)
        self.assertEqual(received[1][1].get("x-collie-topic"), "review-topic")
        self.assertEqual(received[1][2]["topic"], "review-topic")
        self.assertEqual(received[1][2]["meta"]["action"], "run_completed")

    # ---- Helper unit tests ----

    def test_executor_helpers(self) -> None:
        self.assertEqual(build_worker_name("wf-20261229-124025-a1b2c3", "independent_review", 2, 1), "wf-a1b2c3-independent_review-g2a1")
        self.assertEqual(
            redact_headers({"Authorization": "Bearer abc", "X-Api-Key": "k", "Accept": "application/json"}),
            {"Authorization": "***REDACTED***", "X-Api-Key": "***REDACTED***", "Accept": "application/json"},
        )
        self.assertEqual(parse_stdout_json("noise\n```json\n{\"a\": 1}\n```"), {"a": 1})
        self.assertTrue(is_worker_dead_output(1, "", "not found"))
        self.assertTrue(is_worker_dead_output(0, "state: stopped", ""))
        self.assertFalse(is_worker_dead_output(0, "state: running", ""))

        argv = build_collie_spawn_argv(
            collie_bin="collie",
            worker_name="wf-1-s-g0a1",
            worker_kind="custom-codex-bridge",
            model="o3",
            effort="high",
            cwd="/tmp/repo",
            topic="review-loop",
        )
        self.assertEqual(
            argv,
            [
                "collie",
                "spawn",
                "--name",
                "wf-1-s-g0a1",
                "--kind",
                "custom-codex-bridge",
                "--model",
                "o3",
                "--effort",
                "high",
                "--cwd",
                "/tmp/repo",
                "--topic",
                "review-loop",
                "--oneshot",
                "--no-turn-end-wake",
            ],
        )

        prompt = build_agent_settlement_prompt(
            rendered_prompt="Run audit",
            run_id="wf-1",
            step_id="audit",
            claim_id="cid-99",
            artifact_path="/tmp/run/audit/attempt-1",
            output_schema={"ok": "boolean"},
            collie_wf_bin="collie-wf",
        )
        self.assertIn("step-done wf-1 audit --claim-id cid-99", prompt)
        self.assertIn("step-fail wf-1 audit --claim-id cid-99", prompt)
        self.assertIn("/tmp/run/audit/attempt-1/output.json", prompt)
        self.assertIn('"ok": "boolean"', prompt)
        # Explicitly forbids calling collie report / collie report --done to prevent extra Router wakeups
        self.assertIn("严禁调用 `collie report`", prompt)
        self.assertIn("collie report --done", prompt)

    def test_build_shell_env_augments_toolchain_paths_and_runs_go_under_minimal_path(self) -> None:
        fake_home = self.tmp / "fake-home"
        go_bin = fake_home / ".local" / "share" / "go-toolchain" / "go" / "bin"
        cargo_bin = fake_home / ".cargo" / "bin"
        node_v24 = fake_home / ".local" / "lib" / "nodejs" / "node-v24.1.0" / "bin"
        nvm_v22 = fake_home / ".nvm" / "versions" / "node" / "v22.0.0" / "bin"
        for d in (go_bin, cargo_bin, node_v24, nvm_v22):
            d.mkdir(parents=True, exist_ok=True)

        # Preserve existing PATH order, deduplicate, append only existing dirs, skip absent dirs silently
        custom_first = str(self.tmp / "first-bin")
        env = build_shell_env(
            {"PATH": f"{custom_first}:{go_bin}:{custom_first}"},
            home=fake_home,
        )
        entries = env["PATH"].split(os.pathsep)
        self.assertEqual(entries[0], custom_first)
        self.assertEqual(entries[1], str(go_bin))
        self.assertEqual(entries.count(custom_first), 1)
        self.assertEqual(entries.count(str(go_bin)), 1)
        self.assertIn(str(cargo_bin), entries)
        self.assertIn(str(node_v24), entries)
        self.assertIn(str(nvm_v22), entries)
        self.assertNotIn(str(fake_home / ".bun" / "bin"), entries)

        # Inherited daemon plugin-host & COLLIE_WF_* env vars are stripped so user shell steps
        # never leak back into live state.db or ~/.collie/workflows/
        with mock.patch.dict(
            os.environ,
            {
                "COLLIE_PLUGIN_ID": "workflow-runner",
                "COLLIE_PLUGIN_DIR": "/tmp/plugin",
                "COLLIE_CONFIG_FILE": "/tmp/config.json",
                "COLLIE_WF_STATE_DIR": "/tmp/live-state",
                "COLLIE_WF_WORKFLOWS_DIR": "/tmp/live-workflows",
                "COLLIE_WF_DISPATCHER": "on",
            },
            clear=False,
        ):
            inherited = build_shell_env(home=fake_home)
            self.assertNotIn("COLLIE_PLUGIN_ID", inherited)
            self.assertNotIn("COLLIE_PLUGIN_DIR", inherited)
            self.assertNotIn("COLLIE_CONFIG_FILE", inherited)
            self.assertNotIn("COLLIE_WF_STATE_DIR", inherited)
            self.assertNotIn("COLLIE_WF_WORKFLOWS_DIR", inherited)
            self.assertNotIn("COLLIE_WF_DISPATCHER", inherited)

            explicit_stripped = build_shell_env(
                {
                    "PATH": "/usr/bin:/bin",
                    "COLLIE_WF_STATE_DIR": "/tmp/live-state",
                    "COLLIE_WF_WORKFLOWS_DIR": "/tmp/live-workflows",
                },
                home=fake_home,
            )
            self.assertNotIn("COLLIE_WF_STATE_DIR", explicit_stripped)
            self.assertNotIn("COLLIE_WF_WORKFLOWS_DIR", explicit_stripped)

        # P1: Preserve existing PATH entries verbatim (leading/trailing whitespace & empty CWD entry)
        space_bin = self.tmp / " bin with spaces "
        space_bin.mkdir(parents=True, exist_ok=True)
        space_tool = space_bin / "space-echo-tool"
        space_tool.write_text("#!/bin/sh\necho from-space-bin\n", encoding="utf-8")
        space_tool.chmod(0o755)

        cwd_dir = self.tmp / "cwd-tool-dir"
        cwd_dir.mkdir(parents=True, exist_ok=True)
        cwd_tool = cwd_dir / "cwd-only-tool"
        cwd_tool.write_text("#!/bin/sh\necho from-cwd-empty-path\n", encoding="utf-8")
        cwd_tool.chmod(0o755)

        verbatim_env = build_shell_env({"PATH": f":{space_bin}:/usr/bin:/bin"}, home=fake_home)
        v_entries = verbatim_env["PATH"].split(os.pathsep)
        self.assertEqual(v_entries[0], "")
        self.assertEqual(v_entries[1], str(space_bin))

        out_space = execute_shell_step(
            command="space-echo-tool && cwd-only-tool",
            cwd=str(cwd_dir),
            artifact_dir=self.tmp / "verbatim-art",
            env={"PATH": f":{space_bin}:/usr/bin:/bin"},
        )
        self.assertTrue(out_space.ok, out_space.error)
        self.assertIn("from-space-bin", out_space.output["stdout"])
        self.assertIn("from-cwd-empty-path", out_space.output["stdout"])

        # Unset PATH preserves OS default search order ahead of appended toolchains
        unset_env = build_shell_env({}, home=fake_home)
        self.assertTrue(unset_env["PATH"])
        unset_parts = unset_env["PATH"].split(os.pathsep)
        self.assertIn("/usr/bin", unset_parts)
        self.assertLess(unset_parts.index("/usr/bin"), unset_parts.index(str(cargo_bin)))

        # P2: Node version dirs under same install root sort numerically (v22.10.0 > v22.9.0 > v9.11.2)
        node_home = self.tmp / "node-semver-home"
        nvm_root = node_home / ".nvm" / "versions" / "node"
        for ver in ("v9.11.2", "v22.9.0", "v22.10.0"):
            vbin = nvm_root / ver / "bin"
            vbin.mkdir(parents=True, exist_ok=True)
            fake_node = vbin / "fake-semver-node"
            fake_node.write_text(f"#!/bin/sh\necho {ver}\n", encoding="utf-8")
            fake_node.chmod(0o755)
        semver_env = build_shell_env({"HOME": str(node_home), "PATH": "/usr/bin:/bin"})
        out_node = execute_shell_step(
            command="fake-semver-node",
            artifact_dir=self.tmp / "node-semver-art",
            env=semver_env,
        )
        self.assertTrue(out_node.ok, out_node.error)
        self.assertEqual(out_node.output["stdout"].strip(), "v22.10.0")

        # Real host check: if host has go under ~/.local/share/go-toolchain/go/bin, isolated shell step finds `go`
        real_go_bin = Path.home() / ".local" / "share" / "go-toolchain" / "go" / "bin" / "go"
        if real_go_bin.is_file():
            art = self.tmp / "go-ver-art"
            out = execute_shell_step(
                command="go version",
                artifact_dir=art,
                env={"PATH": "/usr/bin:/bin"},
            )
            self.assertTrue(out.ok, out.error)
            self.assertEqual(out.exit_code, 0)
            self.assertIn("go version", out.output["stdout"])

    def test_dispatcher_off_env_and_archived_status_filter_and_spawn_failure_retry(self) -> None:
        from workflow_runner import server as wf_server
        from workflow_runner.schema import discover_workflows

        # 1. COLLIE_WF_DISPATCHER=off disables autonomous dispatcher in serve()
        captured: Dict[str, Any] = {}

        class _DummyHTTPServer:
            server_address = ("127.0.0.1", 19998)

            def __init__(self, addr: Any, app: Any) -> None:
                captured["app"] = app

            def __enter__(self) -> "_DummyHTTPServer":
                return self

            def __exit__(self, *args: Any) -> bool:
                return False

            def serve_forever(self, poll_interval: float = 0.25) -> None:
                return None

        with mock.patch.dict(os.environ, {"COLLIE_WF_DISPATCHER": "off"}), mock.patch.object(
            wf_server, "WorkflowHTTPServer", _DummyHTTPServer
        ):
            self.assertFalse(wf_server._is_dispatcher_enabled())
            wf_server.serve(paths=self.paths, port=0, timeout_sweep_sec=0)
        self.assertIsNone(captured["app"].dispatcher)

        # 2. WorkflowSpec.status='archived' and discover_workflows(include_archived=False)
        self._write_workflow(
            "archived-demo",
            """
id: archived-demo
name: Archived Demo
status: archived
steps:
  - id: s1
    type: shell
    command: "echo archived"
""",
        )
        all_specs, errs = discover_workflows(self.paths.workflows_dir, include_archived=True)
        self.assertEqual(errs, [])
        self.assertTrue(any(s.id == "archived-demo" and s.status == "archived" for s in all_specs))
        active_only, _ = discover_workflows(self.paths.workflows_dir, include_archived=False)
        self.assertFalse(any(s.id == "archived-demo" for s in active_only))

        # 3. collie spawn non-zero exit immediately fails step and triggers retry
        self._write_workflow(
            "spawn-fail-retry",
            """
id: spawn-fail-retry
name: Spawn Fail Retry
steps:
  - id: a1
    type: agent
    max_retries: 1
    prompt: "do something"
""",
        )
        eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        rid = eng.start("spawn-fail-retry", {})["run_id"]
        dispatcher = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=300.0,
            cli_runner=lambda argv, stdin, to: CommandResult(returncode=2, stderr="spawn boom"),
            collie_bin="/mock/collie",
        )
        self.addCleanup(dispatcher.stop)
        dispatcher.tick()
        self.assertTrue(dispatcher.wait_idle(timeout=3.0))
        st = eng.get_status(rid)
        self.assertEqual(st["steps"][0]["status"], "pending")
        self.assertEqual(st["steps"][0]["attempt"], 1)
        self.assertIn("collie spawn 失败", st["steps"][0]["error"])

    def test_historical_terminal_and_legacy_runs_never_replay_webhooks_on_dispatcher_restart(self) -> None:
        from workflow_runner.hook import resolve_hub_url

        # Verify strict test isolation: never points at real ~/.collie or live Hub :7788
        self.assertTrue(self.paths.collie_dir.is_relative_to(self.tmp))
        self.assertTrue(self.paths.state_dir.is_relative_to(self.tmp))
        self.assertTrue(self.paths.db_path.is_relative_to(self.tmp))
        self.assertIsNone(resolve_hub_url(self.paths.collie_dir))

        self._write_workflow(
            "replay-guard",
            f"""
id: replay-guard
name: Replay Guard Flow
execution_mode: autonomous
steps:
  - id: s1
    type: shell
    argv: ["{sys.executable}", "-c", "print('ok')"]
""",
        )
        self._write_workflow(
            "replay-gate",
            """
id: replay-gate
name: Replay Gate Flow
execution_mode: autonomous
steps:
  - id: g1
    type: gate
    options: ["批准", "拒绝"]
""",
        )

        eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths))

        # 1. Pre-existing completed run
        rid_done = eng.start("replay-guard", {}, run_id="wf-20261223-done-001")["run_id"]
        c_done = eng.step_start(rid_done, "s1")["claim_id"]
        eng.step_done(rid_done, "s1", claim_id=c_done)
        self.assertEqual(eng.get_status(rid_done)["status"], "completed")

        # 2. Pre-existing legacy v0.3 completed run (no execution_mode in metadata_json or snapshot)
        rid_legacy = eng.start("replay-guard", {}, run_id="wf-20261223-legacy-002")["run_id"]
        c_leg = eng.step_start(rid_legacy, "s1")["claim_id"]
        eng.step_done(rid_legacy, "s1", claim_id=c_leg)
        with eng.store.transaction(readonly=False) as conn:
            row = eng.store.get_run_tx(conn, rid_legacy)
            assert row is not None
            snap = json.loads(row["workflow_snapshot_json"])
            snap.pop("execution_mode", None)
            eng.store.update_run_tx(
                conn,
                rid_legacy,
                {"metadata_json": "{}", "workflow_snapshot_json": json.dumps(snap)},
            )

        # 3. Pre-existing failed run
        rid_fail = eng.start("replay-guard", {}, run_id="wf-20261223-fail-003")["run_id"]
        c_fail = eng.step_start(rid_fail, "s1")["claim_id"]
        eng.step_fail(rid_fail, "s1", error="boom", claim_id=c_fail)
        self.assertEqual(eng.get_status(rid_fail)["status"], "failed")

        # 4. Pre-existing cancelled run
        rid_cancel = eng.start("replay-guard", {}, run_id="wf-20261223-cancel-004")["run_id"]
        eng.cancel(rid_cancel, reason="old cancel")

        # 5. Pre-existing waiting_gate run
        rid_gate = eng.start("replay-gate", {}, run_id="wf-20261223-gate-005")["run_id"]
        self.assertEqual(eng.get_status(rid_gate)["status"], "waiting_gate")

        # Boot Dispatcher #1 against populated historical DB -> MUST emit 0 webhooks across multiple ticks!
        hooks_1: List[Dict[str, Any]] = []
        disp1 = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=300.0,
            hook_notifier=lambda cd, **kw: hooks_1.append(dict(kw)) or {"dispatched": True},
        )
        self.addCleanup(disp1.stop)
        for _ in range(3):
            disp1.tick()
            self.assertTrue(disp1.wait_idle(timeout=3.0))
        self.assertEqual(hooks_1, [])

        # Now start a genuinely NEW run -> transitions running -> completed -> emits EXACTLY 1 webhook!
        rid_new = eng.start("replay-guard", {}, run_id="wf-20261229-new-006", topic="新运行测试")["run_id"]
        disp1.tick()
        self.assertTrue(disp1.wait_idle(timeout=5.0))
        disp1.tick()
        self.assertEqual(len(hooks_1), 1)
        self.assertEqual(hooks_1[0]["action"], "run_completed")
        self.assertEqual(hooks_1[0]["run_detail"]["run_id"], rid_new)
        self.assertEqual(hooks_1[0]["topic"], "新运行测试")

        # Subsequent ticks on Dispatcher #1 emit 0 duplicates
        disp1.tick()
        self.assertEqual(len(hooks_1), 1)

        # Simulate daemon restart (Dispatcher #2 on the same state.db) -> MUST emit 0 webhooks!
        hooks_2: List[Dict[str, Any]] = []
        disp2 = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=300.0,
            hook_notifier=lambda cd, **kw: hooks_2.append(dict(kw)) or {"dispatched": True},
        )
        self.addCleanup(disp2.stop)
        for _ in range(3):
            disp2.tick()
            self.assertTrue(disp2.wait_idle(timeout=3.0))
        self.assertEqual(hooks_2, [])

    def test_legacy_run_execution_mode_consistency_cli_cancel_stop_and_waiting_gate_hint(self) -> None:
        import wf_cli

        # 1. Pre-v0.4 legacy run reports router_managed in get_status() AND wakes Router on Web UI resume/reopen
        self._write_workflow(
            "legacy-compat",
            """
id: legacy-compat
name: Legacy Compat
steps:
  - id: step1
    type: agent
    prompt: "hello"
""",
        )
        eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        rid = eng.start("legacy-compat", {}, run_id="wf-20261223-legacy-active")["run_id"]
        with eng.store.transaction(readonly=False) as conn:
            row = eng.store.get_run_tx(conn, rid)
            assert row is not None
            snap = json.loads(row["workflow_snapshot_json"])
            snap.pop("execution_mode", None)
            eng.store.update_run_tx(
                conn,
                rid,
                {"metadata_json": "{}", "workflow_snapshot_json": json.dumps(snap)},
            )

        self.assertEqual(eng.get_status(rid)["execution_mode"], "router_managed")
        hook_calls: List[Dict[str, Any]] = []
        dispatcher = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=300.0,
            hook_notifier=lambda cd, **kw: hook_calls.append(dict(kw)) or {"dispatched": True},
        )
        self.addCleanup(dispatcher.stop)
        app = WorkflowApp(
            paths=self.paths,
            hook_notifier=lambda cd, **kw: hook_calls.append(dict(kw)) or {"dispatched": True},
            dispatcher=dispatcher,
        )
        app.pause_run(rid, {"reason": "pause legacy"})
        resumed = app.resume_run(rid, {})
        self.assertTrue(resumed["hook"]["dispatched"])
        self.assertEqual(hook_calls[-1]["action"], "resume")

        reopened = app.reopen_run(rid, {"step_id": "step1", "reason": "retry legacy"})
        self.assertTrue(reopened["hook"]["dispatched"])
        self.assertEqual(hook_calls[-1]["action"], "reopen")

        # 2. CLI `cancel` invokes stop_workers for running agent workers
        eng.step_start(rid, "step1", worker="wf-cli-cancel-worker")
        stopped_args: List[List[str]] = []

        def fake_stop_workers(names: Any, *, paths: Any = None, **kwargs: Any) -> List[Dict[str, Any]]:
            stopped_args.append(list(names))
            return [{"worker_name": n, "ok": True} for n in names]

        with mock.patch.object(wf_cli, "stop_workers", side_effect=fake_stop_workers):
            rc = wf_cli.main(
                [
                    "--state-dir",
                    str(self.paths.state_dir),
                    "cancel",
                    rid,
                    "--reason",
                    "cli abort",
                    "--json",
                ]
            )
        self.assertEqual(rc, 0)
        self.assertEqual(stopped_args, [["wf-cli-cancel-worker"]])

        # 3. waiting_gate hook payload includes `--expected-generation` and `--no-notify` in CLI hint + generation in meta
        _, wg_payload = build_workflow_hook_payload(
            action="waiting_gate",
            run_detail={
                "run_id": "wf-hint-1",
                "workflow_id": "demo",
                "workflow_name": "Demo",
                "status": "waiting_gate",
                "steps": [],
            },
            action_result={
                "step_id": "deliver_gate",
                "title": "交付拍板",
                "generation": 2,
                "options": ["通过", "暂缓"],
            },
        )
        self.assertEqual(wg_payload["meta"]["generation"], 2)
        self.assertIn(
            "collie-wf gate-decide wf-hint-1 deliver_gate --choice ... --expected-generation 2 --no-notify",
            wg_payload["text"],
        )

    # ---- Regression tests for Sol Review findings (1 P0 + 4 P1) ----

    def test_p0_realistic_collie_show_with_screen_errors_not_misclassified_as_dead(self) -> None:
        realistic_working_with_errors = (
            "worker wf-51baa1-auto_fix-g1a1 (claude)\n"
            "topic: 工作流插件方向调研\n"
            "oneshot: true\n"
            "no_turn_end_wake: true\n"
            "machine: hub  session: 9fb6ccab-b57e-47f5-8892-5fedfd3c1eae\n"
            "status: working  thread: chat:main  pane: w1H9:p1  cwd: /repo\n"
            "created: 12-30 17:55 by cli\n"
            "last active: 12-30 17:56 (12s ago)\n"
            "\n"
            "task:\n"
            "修复 status: failed 与 not found 问题。\n"
            "\n"
            "terminal: /home/user/.local/bin/collie show --screen wf-51baa1-auto_fix-g1a1\n"
            "follow-up: online — use collie send\n"
            "\n"
            "screen (visible, 40 lines):\n"
            "  $ foo_missing_cmd\n"
            "  bash: foo_missing_cmd: command not found\n"
            "  collie show: nothing found for nonexistent-worker\n"
            "  status: done\n"
            "  state: failed\n"
            "  status: blocked\n"
            "  last active: 12-30 15:00 (99m ago)\n"
        )
        self.assertFalse(is_worker_dead_output(0, realistic_working_with_errors, ""))
        info = inspect_worker_liveness(0, realistic_working_with_errors, "")
        self.assertFalse(info["dead"])
        self.assertTrue(info["probe_ok"])
        self.assertTrue(info["working"])
        self.assertFalse(info["blocked"])
        self.assertEqual(info["state"], "working")
        self.assertEqual(info["last_active_ago_sec"], 12)
        self.assertTrue(info["has_screen"])

        # Transient probe failures MUST be treated as unknown (not dead)
        for rc, out, err in (
            (1, "", "dial unix /home/user/.collie/collie.sock: connect: connection refused"),
            (1, "", "bash: /mock/collie: command not found"),
            (1, "", ""),
            (0, "", ""),
            (0, "garbled line without status header\n", ""),
        ):
            self.assertFalse(is_worker_dead_output(rc, out, err), (rc, out, err))
            pinfo = inspect_worker_liveness(rc, out, err)
            self.assertFalse(pinfo["dead"])
            self.assertFalse(pinfo["probe_ok"])

        # Explicit terminal state in header or explicit worker-not-found IS dead
        terminal_with_working_screen = (
            "worker wf-51baa1-independent_review-g0a1 (codex)\n"
            "status: done  thread: chat:main  pane: w1H8:p1\n"
            "last active: 12-30 17:55 (1m ago)\n"
            "\n"
            "screen (recent_unwrapped, 5 lines):\n"
            "status: working\n"
        )
        self.assertTrue(is_worker_dead_output(0, terminal_with_working_screen, ""))
        self.assertTrue(
            is_worker_dead_output(
                1,
                "",
                "collie show: nothing found for wf-51baa1-auto_fix-g1a1 (ids look like ...)",
            )
        )

        # End-to-end reaper: healthy worker with stall_timeout_sec=0 and screen errors is NEVER reaped
        self._write_workflow(
            "p0-no-stall",
            """
id: p0-no-stall
name: P0 Screen Error Safety
execution_mode: autonomous
steps:
  - id: work
    type: agent
    max_retries: 2
    stall_timeout_sec: 0
    prompt: "do work"
""",
        )
        probe_results = [
            CommandResult(returncode=0, stdout=realistic_working_with_errors),
            CommandResult(returncode=1, stderr="dial unix /tmp/collie.sock: connect: connection refused"),
        ]
        probe_idx = [0]

        def fake_cli(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
            if len(argv) >= 2 and argv[1] == "show":
                res = probe_results[min(probe_idx[0], len(probe_results) - 1)]
                probe_idx[0] += 1
                return res
            return CommandResult(returncode=0, stdout="ok")

        old_time = datetime.now(timezone.utc) - timedelta(seconds=60)
        old_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths), now_fn=lambda: old_time)
        rid = old_eng.start("p0-no-stall", {})["run_id"]
        old_eng.step_start(rid, "work", worker="wf-p0-work-g0a1")

        dispatcher = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=0.0,
            reap_min_age_sec=15.0,
            cli_runner=fake_cli,
            hook_notifier=lambda cd, **kw: {"dispatched": True},
            collie_bin="/mock/collie",
        )
        self.addCleanup(dispatcher.stop)

        self.assertEqual(dispatcher.reap_crashed_workers(), [])
        self.assertEqual(dispatcher.reap_crashed_workers(), [])
        st = WorkflowEngine(paths=self.paths, config=load_config(self.paths)).get_status(rid)
        self.assertEqual(st["status"], "running")
        self.assertEqual(st["steps"][0]["status"], "running")
        self.assertEqual(st["steps"][0]["attempt"], 1)

    def test_p1_spinner_and_elapsed_timer_churn_does_not_mask_stall(self) -> None:
        # Codex and Claude spinner + ticking duration + chrome lines normalize to identical fingerprints
        claude_t1 = (
            "worker wf-spin-work-g0a1 (claude)\n"
            "status: working  thread: chat:main\n"
            "last active: 12-30 17:56 (5s ago)\n"
            "\n"
            "screen (visible, 10 lines):\n"
            "  ● Bash(sleep 9999)\n"
            "    ⎿  Running… (10s · ctrl+b to run in background)\n"
            "✽ Burrowing… (10s · ↓ 1.4k tokens)\n"
            "  ⎿  Tip: Use /btw to ask a side question\n"
            "────────────────────────────────────────\n"
            "❯\n"
            "────────────────────────────────────────\n"
            "  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt\n"
        )
        claude_t2 = (
            "worker wf-spin-work-g0a1 (claude)\n"
            "status: working  thread: chat:main\n"
            "last active: 12-30 17:59 (5s ago)\n"
            "\n"
            "screen (visible, 10 lines):\n"
            "  ● Bash(sleep 9999)\n"
            "    ⎿  Running… (3m 10s · ctrl+b to run in background)\n"
            "* Burrowing… (3m 10s · ↓ 1.4k tokens)\n"
            "  ⎿  Tip: Use /compact to shorten context\n"
            "────────────────────────────────────────\n"
            "❯\n"
            "────────────────────────────────────────\n"
            "  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt\n"
        )
        claude_real_progress = claude_t2.replace("↓ 1.4k tokens", "↓ 2.2k tokens")

        i1 = inspect_worker_liveness(0, claude_t1, "")
        i2 = inspect_worker_liveness(0, claude_t2, "")
        i3 = inspect_worker_liveness(0, claude_real_progress, "")
        self.assertEqual(i1["fingerprint"], i2["fingerprint"])
        self.assertNotEqual(i2["fingerprint"], i3["fingerprint"])

        codex_1 = normalize_screen_for_fingerprint("• Working (12s • esc to interrupt)\n← for agents · ? for shortcuts\n")
        codex_2 = normalize_screen_for_fingerprint("◦ Working (5m 40s • esc to interrupt)\n← for agents · ? for shortcuts\n")
        self.assertEqual(codex_1, codex_2)

        # End-to-end: repeated probes where only spinner + elapsed time tick MUST reap after stall_timeout_sec
        self._write_workflow(
            "p1-spinner-stall",
            """
id: p1-spinner-stall
name: Spinner Stall Test
execution_mode: autonomous
steps:
  - id: work
    type: agent
    stall_timeout_sec: 300
    prompt: "hung tool"
""",
        )
        mono_now = [1000.0]
        stop_calls: List[str] = []
        current_screen = [claude_t1]

        def fake_cli(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
            if len(argv) >= 2 and argv[1] == "show":
                return CommandResult(returncode=0, stdout=current_screen[0])
            if len(argv) >= 3 and argv[1] == "stop":
                stop_calls.append(argv[2])
                return CommandResult(returncode=0, stdout="stopped")
            return CommandResult(returncode=0, stdout="ok")

        old_time = datetime.now(timezone.utc) - timedelta(seconds=60)
        old_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths), now_fn=lambda: old_time)
        rid = old_eng.start("p1-spinner-stall", {})["run_id"]
        old_eng.step_start(rid, "work", worker="wf-spin-work-g0a1")

        dispatcher = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=0.0,
            reap_min_age_sec=15.0,
            cli_runner=fake_cli,
            hook_notifier=lambda cd, **kw: {"dispatched": True},
            collie_bin="/mock/collie",
            monotonic_fn=lambda: mono_now[0],
        )
        self.addCleanup(dispatcher.stop)

        spinners = [("✽", "10s"), ("✻", "1m 50s"), ("✶", "3m 30s"), ("*", "5m 20s")]
        for t_val, (sp, dur) in zip((1000.0, 1100.0, 1200.0, 1310.0), spinners):
            mono_now[0] = t_val
            current_screen[0] = (
                "worker wf-spin-work-g0a1 (claude)\n"
                "status: working  thread: chat:main\n"
                "last active: 12-30 17:56 (5s ago)\n"
                "\n"
                "screen (visible, 10 lines):\n"
                "  ● Bash(sleep 9999)\n"
                f"    ⎿  Running… ({dur} · ctrl+b to run in background)\n"
                f"{sp} Burrowing… ({dur} · ↓ 1.4k tokens)\n"
            )
            reaped = dispatcher.reap_crashed_workers()
            if t_val < 1300.0:
                self.assertEqual(reaped, [])
            else:
                self.assertEqual(len(reaped), 1)
                self.assertEqual(reaped[0]["reason"], "stall")
        self.assertEqual(stop_calls, ["wf-spin-work-g0a1"])

    def test_p1_stall_reap_stop_failure_keeps_claim_and_concurrent_step_done_races_cleanly(self) -> None:
        self._write_workflow(
            "p1-stop-fence",
            """
id: p1-stop-fence
name: Stop Fence & Race Test
execution_mode: autonomous
steps:
  - id: fix
    type: agent
    safety: local_write
    max_retries: 1
    stall_timeout_sec: 60
    prompt: "mutate local repo"
""",
        )

        # Path A: stop failure preserves reaping claim, blocks retry & late step-done, recovers on next stop success
        mono_now = [1000.0]
        stop_results_queue: List[CommandResult] = [
            CommandResult(returncode=1, stderr="daemon busy: failed to stop worker"),
            CommandResult(returncode=1, stderr="temporary socket error"),
            CommandResult(returncode=0, stdout="stopped"),
        ]
        stop_calls: List[str] = []
        show_output = [
            "worker wf-fence-fix-g0a1 (claude)\nstatus: working\nlast active: 12-30 17:50 (2m ago)\n\nscreen:\nhung\n"
        ]

        def fake_cli_a(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
            if len(argv) >= 2 and argv[1] == "show":
                return CommandResult(returncode=0, stdout=show_output[0])
            if len(argv) >= 3 and argv[1] == "stop":
                stop_calls.append(argv[2])
                return stop_results_queue.pop(0) if stop_results_queue else CommandResult(returncode=0)
            return CommandResult(returncode=0, stdout="ok")

        old_time = datetime.now(timezone.utc) - timedelta(seconds=120)
        old_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths), now_fn=lambda: old_time)
        rid_a = old_eng.start("p1-stop-fence", {})["run_id"]
        claimed_a = old_eng.step_start(rid_a, "fix", worker="wf-fence-fix-g0a1")
        claim_a = claimed_a["claim_id"]

        dispatcher_a = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=0.0,
            reap_min_age_sec=15.0,
            cli_runner=fake_cli_a,
            hook_notifier=lambda cd, **kw: {"dispatched": True},
            collie_bin="/mock/collie",
            monotonic_fn=lambda: mono_now[0],
        )
        self.addCleanup(dispatcher_a.stop)

        # First stall reap attempt: stop fails -> MUST NOT release claim or schedule retry!
        self.assertEqual(dispatcher_a.reap_crashed_workers(), [])
        self.assertEqual(stop_calls, ["wf-fence-fix-g0a1"])
        cur_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        st_a1 = cur_eng.get_status(rid_a, include_events=True)
        self.assertEqual(st_a1["steps"][0]["status"], "running")
        self.assertEqual(st_a1["steps"][0]["claim_id"], claim_a)
        ev_types = [ev["event_type"] for ev in st_a1["events"]]
        self.assertIn("step_reap_started", ev_types)
        self.assertIn("step_reap_stop_failed", ev_types)

        # While fenced in reaping, a late concurrent step-done on the same claim MUST be rejected!
        with self.assertRaises(EngineConflictError):
            cur_eng.step_done(rid_a, "fix", summary="late write", claim_id=claim_a)

        # Second attempt: stop still fails -> still fenced, claim still held, no retry!
        mono_now[0] = 1015.0
        self.assertEqual(dispatcher_a.reap_crashed_workers(), [])
        self.assertEqual(len(stop_calls), 2)
        self.assertEqual(cur_eng.get_status(rid_a)["steps"][0]["status"], "running")

        # Third attempt: stop succeeds -> claim released, retry scheduled!
        mono_now[0] = 1030.0
        reaped_a = dispatcher_a.reap_crashed_workers()
        self.assertEqual(len(reaped_a), 1)
        self.assertEqual(reaped_a[0]["reason"], "stall")
        self.assertTrue(reaped_a[0]["retry_scheduled"])
        st_a3 = cur_eng.get_status(rid_a)
        self.assertEqual(st_a3["steps"][0]["status"], "pending")
        self.assertIsNone(st_a3["steps"][0]["claim_id"])

        # Path B: concurrent step-done settles right after `collie show`, BEFORE `begin_step_reap` -> stop NOT called!
        rid_b = old_eng.start("p1-stop-fence", {})["run_id"]
        claimed_b = old_eng.step_start(rid_b, "fix", worker="wf-race-fix-g0a1")
        claim_b = claimed_b["claim_id"]
        stop_calls_b: List[str] = []

        def fake_cli_b(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
            if len(argv) >= 2 and argv[1] == "show":
                # Simulate worker finishing & settling concurrently before reaper fences the claim
                WorkflowEngine(paths=self.paths, config=load_config(self.paths)).step_done(
                    rid_b, "fix", summary="settled before stop", claim_id=claim_b
                )
                return CommandResult(
                    returncode=0,
                    stdout="worker wf-race-fix-g0a1 (claude)\nstatus: working\nlast active: 12-30 17:50 (5m ago)\n\nscreen:\nhung\n",
                )
            if len(argv) >= 3 and argv[1] == "stop":
                stop_calls_b.append(argv[2])
                return CommandResult(returncode=0, stdout="stopped")
            return CommandResult(returncode=0, stdout="ok")

        dispatcher_b = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=0.0,
            reap_min_age_sec=15.0,
            cli_runner=fake_cli_b,
            hook_notifier=lambda cd, **kw: {"dispatched": True},
            collie_bin="/mock/collie",
            monotonic_fn=lambda: 2000.0,
        )
        self.addCleanup(dispatcher_b.stop)

        self.assertEqual(dispatcher_b.reap_crashed_workers(), [])
        self.assertEqual(stop_calls_b, [])  # `collie stop` MUST NOT be called after concurrent step-done!
        st_b = cur_eng.get_status(rid_b)
        self.assertEqual(st_b["status"], "completed")
        self.assertEqual(st_b["steps"][0]["status"], "completed")

        # Path C: stop fails first, then next probe observes worker explicitly exited -> reentrant reap releases claim!
        rid_c = old_eng.start("p1-stop-fence", {})["run_id"]
        old_eng.step_start(rid_c, "fix", worker="wf-exit-fix-g0a1")
        show_c = [
            "worker wf-exit-fix-g0a1 (claude)\nstatus: working\nlast active: 12-30 17:50 (3m ago)\n\nscreen:\nhung\n"
        ]
        stop_calls_c: List[str] = []

        def fake_cli_c(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
            if len(argv) >= 2 and argv[1] == "show":
                return CommandResult(returncode=0, stdout=show_c[0])
            if len(argv) >= 3 and argv[1] == "stop":
                stop_calls_c.append(argv[2])
                return CommandResult(returncode=1, stderr="transient stop error")
            return CommandResult(returncode=0, stdout="ok")

        dispatcher_c = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=0.0,
            reap_min_age_sec=15.0,
            cli_runner=fake_cli_c,
            hook_notifier=lambda cd, **kw: {"dispatched": True},
            collie_bin="/mock/collie",
            monotonic_fn=lambda: 3000.0,
        )
        self.addCleanup(dispatcher_c.stop)

        self.assertEqual(dispatcher_c.reap_crashed_workers(), [])
        self.assertEqual(stop_calls_c, ["wf-exit-fix-g0a1"])
        self.assertEqual(cur_eng.get_status(rid_c)["steps"][0]["status"], "running")

        # Next tick: worker explicitly reports `status: exited` -> releases claim without needing stop again!
        show_c[0] = "worker wf-exit-fix-g0a1 (claude)\nstatus: exited\nlast active: 12-30 17:53 (0s ago)\n"
        reaped_c = dispatcher_c.reap_crashed_workers()
        self.assertEqual(len(reaped_c), 1)
        self.assertEqual(reaped_c[0]["reason"], "stall")
        self.assertTrue(reaped_c[0]["retry_scheduled"])
        self.assertEqual(len(stop_calls_c), 1)
        self.assertEqual(cur_eng.get_status(rid_c)["steps"][0]["status"], "pending")

    def test_p1_router_managed_default_wall_clock_timeout_and_reaping(self) -> None:
        self._write_workflow(
            "p1-rm-defaults",
            """
id: p1-rm-defaults
name: Router Managed Default Timeout
execution_mode: router_managed
steps:
  - id: omitted_to
    type: agent
    prompt: "default wall clock"
  - id: zero_to
    type: agent
    timeout_sec: 0
    prompt: "explicit unlimited"
  - id: pos_to
    type: agent
    timeout_sec: 45
    prompt: "explicit positive"
""",
        )
        self._write_workflow(
            "p1-auto-override",
            """
id: p1-auto-override
name: Autonomous Overridden To Router Managed
execution_mode: autonomous
steps:
  - id: work
    type: agent
    prompt: "omitted wall clock"
  - id: work_zero
    type: agent
    timeout_sec: 0
    prompt: "explicit zero wall clock"
""",
        )

        # Default config has default_timeout_sec=0
        cfg = load_config(self.paths)
        self.assertEqual(cfg.default_timeout_sec, 0)

        # 1. YAML execution_mode=router_managed preserves legacy 900s default + explicit 0 & positive semantics
        past = datetime.now(timezone.utc) - timedelta(seconds=1000)
        past_eng = WorkflowEngine(paths=self.paths, config=cfg, now_fn=lambda: past)
        rid_rm = past_eng.start("p1-rm-defaults", {})["run_id"]
        st_rm = past_eng.get_status(rid_rm)
        by_id = {s["step_id"]: s for s in st_rm["steps"]}
        self.assertEqual(by_id["omitted_to"]["timeout_sec"], 900)
        self.assertIsNone(by_id["zero_to"]["timeout_sec"])
        self.assertEqual(by_id["pos_to"]["timeout_sec"], 45)

        # Claim both omitted_to and zero_to 1000s ago; sweep_timeouts MUST reap omitted_to (>900s) and spare zero_to!
        past_eng.step_start(rid_rm, "omitted_to", worker="router-worker-1")
        past_eng.step_start(rid_rm, "zero_to", worker="router-worker-2")
        now_eng = WorkflowEngine(paths=self.paths, config=cfg)
        enforced = now_eng.sweep_timeouts()
        enforced_steps = {(e["run_id"], e["step_id"]) for e in enforced}
        self.assertIn((rid_rm, "omitted_to"), enforced_steps)
        self.assertNotIn((rid_rm, "zero_to"), enforced_steps)
        st_after = {s["step_id"]: s for s in now_eng.get_status(rid_rm)["steps"]}
        self.assertEqual(st_after["omitted_to"]["status"], "failed")
        self.assertTrue(st_after["omitted_to"]["timed_out"])
        self.assertEqual(st_after["zero_to"]["status"], "running")

        # 2. Start-time override execution_mode="router_managed" on an autonomous workflow also applies 900s fallback
        rid_ov_eng = past_eng.start("p1-auto-override", {}, execution_mode="router_managed")["run_id"]
        st_ov = {s["step_id"]: s for s in past_eng.get_status(rid_ov_eng)["steps"]}
        self.assertEqual(st_ov["work"]["timeout_sec"], 900)
        self.assertIsNone(st_ov["work_zero"]["timeout_sec"])

        # Same through HTTP facade WorkflowApp.start_run(..., execution_mode="router_managed")
        app = WorkflowApp(paths=self.paths, hook_notifier=lambda cd, **kw: {"dispatched": True})
        rid_ov_app = app.start_run({"workflow_id": "p1-auto-override", "execution_mode": "router_managed"})["started"][
            "run_id"
        ]
        st_ov_app = {s["step_id"]: s for s in now_eng.get_status(rid_ov_app)["steps"]}
        self.assertEqual(st_ov_app["work"]["timeout_sec"], 900)
        self.assertIsNone(st_ov_app["work_zero"]["timeout_sec"])

        # Unsettled step on overridden run is reaped by sweep_timeouts once > 900s
        past_eng.step_start(rid_ov_eng, "work", worker="router-worker-ov")
        enforced_ov = now_eng.sweep_timeouts()
        self.assertIn((rid_ov_eng, "work"), {(e["run_id"], e["step_id"]) for e in enforced_ov})

    def test_p1_unified_default_timeout_across_yaml_and_dag_api(self) -> None:
        app = WorkflowApp(paths=self.paths, hook_notifier=lambda cd, **kw: {"dispatched": True})

        dag_workflow_payload: Dict[str, Any] = {
            "id": "dag-unified",
            "name": "DAG Unified Timeout",
            "execution_mode": "autonomous",
            "steps": [
                {
                    "id": "step_1",
                    "title": "执行步骤 1",
                    "type": "auto",
                    "needs": [],
                    "safety": "read_only",
                    "worker_kind": "claude",
                    "effort": "high",
                    "skills": [],
                    "max_retries": 0,
                    "prompt": "run step 1",
                },
                {
                    "id": "step_2",
                    "title": "显式不限步骤",
                    "type": "auto",
                    "needs": ["step_1"],
                    "safety": "read_only",
                    "worker_kind": "claude",
                    "effort": "high",
                    "skills": [],
                    "timeout_sec": 0,
                    "max_retries": 0,
                    "prompt": "run step 2",
                },
            ],
        }
        yaml_payload = """
id: yaml-unified
name: YAML Unified Timeout
execution_mode: autonomous
steps:
  - id: step_1
    type: agent
    prompt: "run step 1"
  - id: step_2
    type: agent
    needs: [step_1]
    timeout_sec: 0
    prompt: "run step 2"
"""

        # 1. Default config (default_timeout_sec=0):
        #    Editing model omits undeclared step timeout_sec and preserves explicit 0,
        #    while runtime resolution resolves step_1 & starter steps to unlimited (None), NOT 600!
        self.assertEqual(app.get_meta()["default_timeout_sec"], 0)
        dag_res0 = app.validate_workflow({"workflow": dag_workflow_payload})
        yaml_res0 = app.validate_workflow({"yaml": yaml_payload})
        self.assertTrue(dag_res0["valid"])
        self.assertTrue(yaml_res0["valid"])
        self.assertNotIn("timeout_sec", dag_res0["spec"]["steps"][0])
        self.assertEqual(dag_res0["spec"]["steps"][1]["timeout_sec"], 0)
        self.assertNotIn("timeout_sec", yaml_res0["spec"]["steps"][0])
        self.assertEqual(yaml_res0["spec"]["steps"][1]["timeout_sec"], 0)

        dag_rt0 = parse_workflow_yaml(dag_res0["canonical_yaml"], default_timeout_sec=0)
        yaml_rt0 = parse_workflow_yaml(yaml_res0["canonical_yaml"], default_timeout_sec=0)
        self.assertIsNone(dag_rt0.step_map()["step_1"].timeout_sec)
        self.assertIsNone(dag_rt0.step_map()["step_2"].timeout_sec)
        self.assertIsNone(yaml_rt0.step_map()["step_1"].timeout_sec)
        self.assertIsNone(yaml_rt0.step_map()["step_2"].timeout_sec)

        # Starter template created via UI API also inherits default_timeout_sec=0 (unlimited)
        starter0 = app.create_workflow({"id": "starter-zero", "name": "Starter Zero"})
        starter0_steps = {s["id"]: s for s in starter0["spec"]["steps"]}
        self.assertNotIn("timeout_sec", starter0_steps["collect_context"])
        self.assertNotIn("timeout_sec", starter0_steps["finalize_report"])
        eng0 = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        rid_st0 = eng0.start("starter-zero", {"target": "demo"})["run_id"]
        st0_map = {s["step_id"]: s for s in eng0.get_status(rid_st0)["steps"]}
        self.assertIsNone(st0_map["collect_context"]["timeout_sec"])
        self.assertIsNone(st0_map["finalize_report"]["timeout_sec"])

        # 2. Explicit positive config (default_timeout_sec=1200): BOTH DAG and YAML inherit 1200, while explicit 0 stays None!
        self.paths.config_file.parent.mkdir(parents=True, exist_ok=True)
        self.paths.config_file.write_text(
            json.dumps({"default_timeout_sec": 1200, "default_stall_timeout_sec": 900}),
            encoding="utf-8",
        )
        self.assertEqual(app.get_meta()["default_timeout_sec"], 1200)
        dag_res_pos = app.validate_workflow({"workflow": dag_workflow_payload})
        yaml_res_pos = app.validate_workflow({"yaml": yaml_payload})
        self.assertTrue(dag_res_pos["valid"])
        self.assertTrue(yaml_res_pos["valid"])
        self.assertNotIn("timeout_sec", dag_res_pos["spec"]["steps"][0])
        self.assertEqual(dag_res_pos["spec"]["steps"][1]["timeout_sec"], 0)
        self.assertNotIn("timeout_sec", yaml_res_pos["spec"]["steps"][0])
        self.assertEqual(yaml_res_pos["spec"]["steps"][1]["timeout_sec"], 0)

        dag_rt_pos = parse_workflow_yaml(dag_res_pos["canonical_yaml"], default_timeout_sec=1200)
        yaml_rt_pos = parse_workflow_yaml(yaml_res_pos["canonical_yaml"], default_timeout_sec=1200)
        self.assertEqual(dag_rt_pos.step_map()["step_1"].timeout_sec, 1200)
        self.assertIsNone(dag_rt_pos.step_map()["step_2"].timeout_sec)
        self.assertEqual(yaml_rt_pos.step_map()["step_1"].timeout_sec, 1200)
        self.assertIsNone(yaml_rt_pos.step_map()["step_2"].timeout_sec)

        starter_pos = app.create_workflow({"id": "starter-pos", "name": "Starter Pos"})
        eng_pos = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        rid_st_pos = eng_pos.start("starter-pos", {"target": "demo"})["run_id"]
        st_pos_map = {s["step_id"]: s for s in eng_pos.get_status(rid_st_pos)["steps"]}
        self.assertEqual(st_pos_map["collect_context"]["timeout_sec"], 1200)
        self.assertEqual(st_pos_map["finalize_report"]["timeout_sec"], 1200)

    # ---- Regression tests for Sol Review Round 2 (2 P0 + 3 P1 + 1 P2) ----

    def test_p0_stop_timeout_provisional_stopped_rollback_and_superseded_keep_claim(self) -> None:
        # 1. Non-reaping probe rejects provisional `stopped`/`gone` still bound to an active pane
        provisional_stopped_with_pane = (
            "worker wf-prov-fix-g0a1 (claude)\n"
            "machine: hub  session: sess-aaa-111\n"
            "status: stopped  thread: chat:main  pane: w1H9:p1  cwd: /repo\n"
            "last active: 12-30 18:00 (2m ago)\n"
        )
        provisional_gone_with_pane = provisional_stopped_with_pane.replace("status: stopped", "status: gone")
        self.assertFalse(is_worker_dead_output(0, provisional_stopped_with_pane, ""))
        self.assertFalse(is_worker_dead_output(0, provisional_gone_with_pane, ""))
        p_info = inspect_worker_liveness(0, provisional_stopped_with_pane, "")
        self.assertFalse(p_info["dead"])
        self.assertTrue(p_info["provisional_stop"])
        self.assertTrue(p_info["has_active_pane"])
        self.assertEqual(p_info["session_id"], "sess-aaa-111")

        # 2. End-to-end: stop timeout -> provisional `stopped` (with & without pane) -> rollback to `working`
        #    -> stop returns HTTP 200 with superseded=true -> mismatched session -> finally confirmed stop!
        self._write_workflow(
            "p0-stop-confirm",
            """
id: p0-stop-confirm
name: Stop Confirmation Hardening
execution_mode: autonomous
steps:
  - id: fix
    type: agent
    safety: local_write
    max_retries: 2
    stall_timeout_sec: 60
    prompt: "edit files"
""",
        )

        mono_now = [1000.0]
        show_seq = [
            # Tick 1: stalled working worker
            CommandResult(
                returncode=0,
                stdout=(
                    "worker wf-p0-fix-g0a1 (claude)\n"
                    "machine: hub  session: sess-aaa-111\n"
                    "status: working  thread: chat:main  pane: w1H9:p1\n"
                    "last active: 12-30 17:50 (3m ago)\n\nscreen:\nhung\n"
                ),
            ),
            # Tick 2: Collie provisionally marks `stopped` BEFORE closing workspace (with active pane)
            CommandResult(returncode=0, stdout=provisional_stopped_with_pane),
            # Tick 3: Even concise `status: stopped` without pane during active reap MUST NOT skip stop
            CommandResult(
                returncode=0,
                stdout="worker wf-p0-fix-g0a1 (claude)\nsession: sess-aaa-111\nstatus: stopped\n",
            ),
            # Tick 4: Collie failed to close workspace and rolled worker back to `working`!
            CommandResult(
                returncode=0,
                stdout=(
                    "worker wf-p0-fix-g0a1 (claude)\n"
                    "machine: hub  session: sess-aaa-111\n"
                    "status: working  thread: chat:main  pane: w1H9:p1\n"
                    "last active: 12-30 17:54 (10s ago)\n\nscreen:\nstill editing\n"
                ),
            ),
            # Tick 5: Still working; stop returns mismatched session -> rejected
            CommandResult(
                returncode=0,
                stdout=(
                    "worker wf-p0-fix-g0a1 (claude)\n"
                    "machine: hub  session: sess-aaa-111\n"
                    "status: working  thread: chat:main  pane: w1H9:p1\n"
                    "last active: 12-30 17:55 (10s ago)\n\nscreen:\nstill editing\n"
                ),
            ),
            # Tick 6: Bound stop finally confirmed!
            CommandResult(
                returncode=0,
                stdout=(
                    "worker wf-p0-fix-g0a1 (claude)\n"
                    "machine: hub  session: sess-aaa-111\n"
                    "status: working  thread: chat:main  pane: w1H9:p1\n"
                    "last active: 12-30 17:56 (10s ago)\n\nscreen:\nstill editing\n"
                ),
            ),
        ]
        stop_seq: List[Any] = [
            # Tick 1 stop: client timeout!
            subprocess.TimeoutExpired(cmd=["/mock/collie", "stop", "wf-p0-fix-g0a1"], timeout=10.0),
            # Tick 2 stop: HTTP 200 / rc=0 with structured superseded=true!
            CommandResult(returncode=0, stdout='{"ok": true, "worker": "wf-p0-fix-g0a1", "superseded": true}'),
            # Tick 3 stop: plain-text superseded=true with rc=0!
            CommandResult(returncode=0, stdout="worker wf-p0-fix-g0a1: superseded=true"),
            # Tick 4 stop: rc=1 already stopped (must NOT be accepted during rollback window)
            CommandResult(returncode=1, stderr="worker already stopped"),
            # Tick 5 stop: JSON naming wrong session instance -> rejected
            CommandResult(returncode=0, stdout='{"ok": true, "worker": "wf-p0-fix-g0a1", "session": "sess-other-999"}'),
            # Tick 6 stop: confirmed stop for bound worker & session!
            CommandResult(
                returncode=0,
                stdout='{"ok": true, "worker": "wf-p0-fix-g0a1", "session": "sess-aaa-111", "stopped": true}',
            ),
        ]
        stop_calls: List[str] = []

        def fake_cli(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
            if len(argv) >= 2 and argv[1] == "show":
                return show_seq.pop(0)
            if len(argv) >= 3 and argv[1] == "stop":
                stop_calls.append(argv[2])
                nxt = stop_seq.pop(0)
                if isinstance(nxt, BaseException):
                    raise nxt
                return nxt
            return CommandResult(returncode=0, stdout="ok")

        old_time = datetime.now(timezone.utc) - timedelta(seconds=120)
        old_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths), now_fn=lambda: old_time)
        rid = old_eng.start("p0-stop-confirm", {})["run_id"]
        claim = old_eng.step_start(rid, "fix", worker="wf-p0-fix-g0a1")["claim_id"]

        dispatcher = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=0.0,
            reap_min_age_sec=15.0,
            cli_runner=fake_cli,
            hook_notifier=lambda cd, **kw: {"dispatched": True},
            collie_bin="/mock/collie",
            monotonic_fn=lambda: mono_now[0],
        )
        self.addCleanup(dispatcher.stop)
        cur_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths))

        # Ticks 1..5 MUST keep claim fenced and NEVER release or schedule retry!
        for idx in range(5):
            mono_now[0] += 15.0
            self.assertEqual(dispatcher.reap_crashed_workers(), [], f"tick {idx + 1} should not release claim")
            st = cur_eng.get_status(rid)
            self.assertEqual(st["steps"][0]["status"], "running", f"tick {idx + 1} must remain running")
            self.assertEqual(st["steps"][0]["claim_id"], claim)
            self.assertEqual(st["steps"][0]["attempt"], 1)

        # Tick 6: bound stop confirmed -> claim released & retry scheduled!
        mono_now[0] += 15.0
        reaped = dispatcher.reap_crashed_workers()
        self.assertEqual(len(reaped), 1)
        self.assertTrue(reaped[0]["retry_scheduled"])
        self.assertEqual(len(stop_calls), 6)
        st_final = cur_eng.get_status(rid)
        self.assertEqual(st_final["steps"][0]["status"], "pending")
        self.assertIsNone(st_final["steps"][0]["claim_id"])

    def test_p0_reaping_fence_blocks_wall_clock_timeout_and_reopen_when_stop_fails(self) -> None:
        self._write_workflow(
            "p0-wall-and-stall",
            """
id: p0-wall-and-stall
name: Wall Clock + Stall Stop Fence
execution_mode: autonomous
steps:
  - id: fix
    type: agent
    safety: local_write
    timeout_sec: 60
    stall_timeout_sec: 30
    max_retries: 2
    prompt: "mutate repo"
""",
        )

        # Path A: Stall reap fences claim first; stop keeps failing; wall-clock timeout (>60s) arrives;
        #         sweep_timeouts(), next(), tick(), AND reopen() MUST all preserve the reaping fence!
        t0 = datetime.now(timezone.utc) - timedelta(seconds=120)
        clock = [t0 + timedelta(seconds=45)]  # 45s: past stall=30, before wall=60
        mono_now = [1000.0]
        stop_succeeds = [False]
        spawn_calls: List[List[str]] = []
        stop_calls: List[str] = []

        def fake_cli(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
            if len(argv) >= 2 and argv[1] == "show":
                return CommandResult(
                    returncode=0,
                    stdout=(
                        "worker wf-both-fix-g0a1 (claude)\n"
                        "machine: hub  session: sess-both-1\n"
                        "status: working  pane: w1H9:p2\n"
                        "last active: 12-30 17:50 (2m ago)\n\nscreen:\nhung\n"
                    ),
                )
            if len(argv) >= 3 and argv[1] == "stop":
                stop_calls.append(argv[2])
                if stop_succeeds[0]:
                    return CommandResult(returncode=0, stdout='{"ok": true, "stopped": true}')
                return CommandResult(returncode=1, stderr="daemon busy: stop failed")
            if len(argv) >= 2 and argv[1] == "spawn":
                spawn_calls.append(list(argv))
                return CommandResult(returncode=0, stdout="spawned")
            return CommandResult(returncode=0, stdout="ok")

        start_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths), now_fn=lambda: t0)
        rid_a = start_eng.start("p0-wall-and-stall", {})["run_id"]
        claim_a = start_eng.step_start(rid_a, "fix", worker="wf-both-fix-g0a1")["claim_id"]

        dispatcher = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=0.0,
            reap_min_age_sec=15.0,
            cli_runner=fake_cli,
            hook_notifier=lambda cd, **kw: {"dispatched": True},
            collie_bin="/mock/collie",
            now_fn=lambda: clock[0],
            monotonic_fn=lambda: mono_now[0],
        )
        self.addCleanup(dispatcher.stop)

        # At +45s: stall reap fences claim, stop fails -> claim stays running
        tick1 = dispatcher.tick(force_reap=True)
        self.assertEqual(tick1["reaped"], [])
        self.assertEqual(tick1["dispatched"], [])
        self.assertEqual(spawn_calls, [])

        # Advance past wall-clock timeout (60s -> +90s)!
        clock[0] = t0 + timedelta(seconds=90)
        mono_now[0] = 1045.0
        eng_90 = WorkflowEngine(paths=self.paths, config=load_config(self.paths), now_fn=lambda: clock[0])

        # Direct sweep_timeouts(), next(), and full dispatcher.tick() MUST NOT release claim or spawn attempt 2!
        self.assertEqual(eng_90.sweep_timeouts(), [])
        self.assertEqual(eng_90.next(rid_a)["ready_steps"], [])
        tick2 = dispatcher.tick(force_reap=True)
        self.assertEqual(tick2["timeouts_enforced"], [])
        self.assertEqual(tick2["reaped"], [])
        self.assertEqual(tick2["dispatched"], [])
        self.assertEqual(spawn_calls, [])
        st_a = eng_90.get_status(rid_a)
        self.assertEqual(st_a["steps"][0]["status"], "running")
        self.assertEqual(st_a["steps"][0]["claim_id"], claim_a)
        self.assertEqual(st_a["steps"][0]["attempt"], 1)

        # Manual reopen via Engine AND HTTP WorkflowApp MUST reject with conflict (409) while stop is unconfirmed!
        with self.assertRaises(EngineConflictError):
            eng_90.reopen(rid_a, "fix", reason="manual retry while old worker alive")
        app = WorkflowApp(paths=self.paths, hook_notifier=lambda cd, **kw: {"dispatched": True})
        from workflow_runner.server import RequestError

        with self.assertRaises(RequestError) as ctx_err:
            app.reopen_run(rid_a, {"step_id": "fix", "reason": "ui reopen"})
        self.assertEqual(ctx_err.exception.status, 409)

        # Once stop finally succeeds, claim is released and retry schedules cleanly
        stop_succeeds[0] = True
        mono_now[0] = 1060.0
        reaped_ok = dispatcher.reap_crashed_workers(engine=eng_90)
        self.assertEqual(len(reaped_ok), 1)
        self.assertTrue(reaped_ok[0]["retry_scheduled"])
        st_after = eng_90.get_status(rid_a)
        self.assertEqual(st_after["steps"][0]["status"], "pending")
        self.assertIsNone(st_after["steps"][0]["claim_id"])

        # Path B: Wall-clock timeout hits FIRST (before stall reaper ever ran) while stop fails!
        eng_90.cancel(rid_a, reason="cleanup Path A before Path B")
        stop_succeeds[0] = False
        spawn_calls.clear()
        rid_b = start_eng.start("p0-wall-and-stall", {})["run_id"]
        claim_b = start_eng.step_start(rid_b, "fix", worker="wf-wallfirst-fix-g0a1")["claim_id"]

        # Tick at +90s without running stall reap first: wall-clock fences claim, stop fails -> NO retry spawned!
        tick_b1 = dispatcher.tick(force_reap=False)
        self.assertEqual(tick_b1["timeouts_enforced"], [])
        self.assertEqual(tick_b1["dispatched"], [])
        self.assertEqual(spawn_calls, [])
        st_b1 = eng_90.get_status(rid_b)
        self.assertEqual(st_b1["steps"][0]["status"], "running")
        self.assertEqual(st_b1["steps"][0]["claim_id"], claim_b)

        # Now stop succeeds on next tick -> reaper finalizes timeout (`timed_out=True`) & schedules retry!
        stop_succeeds[0] = True
        mono_now[0] = 1090.0
        reaped_b = dispatcher.reap_crashed_workers(engine=eng_90)
        self.assertEqual(len(reaped_b), 1)
        self.assertEqual(reaped_b[0]["reason"], "timeout")
        self.assertTrue(reaped_b[0]["retry_scheduled"])
        st_b2 = eng_90.get_status(rid_b)
        self.assertEqual(st_b2["steps"][0]["status"], "pending")
        self.assertTrue(st_b2["steps"][0]["timed_out"])

    def test_p1_dag_roundtrip_preserves_workflow_defaults_and_plugin_default_inheritance(self) -> None:
        app = WorkflowApp(paths=self.paths, hook_notifier=lambda cd, **kw: {"dispatched": True})

        # 1. YAML with non-zero workflow defaults (timeout_sec: 120, stall_timeout_sec: 600) while plugin default_timeout_sec=0
        self._write_workflow(
            "dag-defaults-rt",
            """
id: dag-defaults-rt
name: DAG Defaults Roundtrip
execution_mode: autonomous
defaults:
  worker_kind: claude
  effort: high
  timeout_sec: 120
  stall_timeout_sec: 600
steps:
  - id: s1
    title: Original Step
    type: agent
    prompt: "step 1"
""",
        )
        got = app.get_workflow("dag-defaults-rt")
        self.assertTrue(got["valid"])
        self.assertEqual(got["spec"]["defaults"]["timeout_sec"], 120)
        self.assertEqual(got["spec"]["defaults"]["stall_timeout_sec"], 600)
        self.assertNotIn("timeout_sec", got["spec"]["steps"][0])
        self.assertNotIn("stall_timeout_sec", got["spec"]["steps"][0])

        # Simulate DAG adding a new step `s2` (omitting timeout_sec/stall_timeout_sec) and saving via PUT
        wf_model = json.loads(json.dumps(got["spec"]))
        wf_model["steps"].append(
            {
                "id": "s2",
                "title": "Added In DAG",
                "type": "auto",
                "needs": ["s1"],
                "safety": "read_only",
                "worker_kind": "claude",
                "effort": "high",
                "skills": [],
                "max_retries": 0,
                "prompt": "step 2",
            }
        )
        saved = app.save_workflow("dag-defaults-rt", {"workflow": wf_model, "expected_etag": got["etag"]})
        self.assertTrue(saved["ok"])
        self.assertEqual(saved["spec"]["defaults"]["timeout_sec"], 120)
        self.assertEqual(saved["spec"]["defaults"]["stall_timeout_sec"], 600)
        self.assertNotIn("timeout_sec", saved["spec"]["steps"][0])
        self.assertNotIn("timeout_sec", saved["spec"]["steps"][1])

        # Verify saved YAML retains defaults and both s1 & s2 inherit 120s / 600s in runtime & run snapshot!
        eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        rid = eng.start("dag-defaults-rt", {})["run_id"]
        st = eng.get_status(rid)
        by_id = {s["step_id"]: s for s in st["steps"]}
        self.assertEqual(by_id["s1"]["timeout_sec"], 120)
        self.assertEqual(by_id["s2"]["timeout_sec"], 120)
        snap_by_id = {s["id"]: s for s in st["workflow_snapshot"]["steps"]}
        self.assertEqual(snap_by_id["s1"]["timeout_sec"], 120)
        self.assertEqual(snap_by_id["s2"]["timeout_sec"], 120)
        self.assertEqual(snap_by_id["s1"]["stall_timeout_sec"], 600)
        self.assertEqual(snap_by_id["s2"]["stall_timeout_sec"], 600)

        # 2. Unrelated DAG edit MUST NOT bake plugin defaults into YAML so later plugin config changes still take effect!
        self.paths.config_file.parent.mkdir(parents=True, exist_ok=True)
        self.paths.config_file.write_text(
            json.dumps({"default_timeout_sec": 300, "default_stall_timeout_sec": 900}),
            encoding="utf-8",
        )
        self._write_workflow(
            "dag-plugin-inherit",
            """
id: dag-plugin-inherit
name: Plugin Inherit Flow
execution_mode: autonomous
steps:
  - id: s1
    title: Inherited Step
    type: agent
    prompt: "do work"
""",
        )
        got2 = app.get_workflow("dag-plugin-inherit")
        self.assertNotIn("timeout_sec", got2["spec"]["steps"][0])
        self.assertNotIn("stall_timeout_sec", got2["spec"]["steps"][0])

        # Perform an unrelated edit (rename title & set x/y) and save via PUT
        wf_model2 = json.loads(json.dumps(got2["spec"]))
        wf_model2["steps"][0]["title"] = "Renamed Step"
        wf_model2["steps"][0]["x"] = 120
        wf_model2["steps"][0]["y"] = 80
        saved2 = app.save_workflow("dag-plugin-inherit", {"workflow": wf_model2, "expected_etag": got2["etag"]})
        self.assertNotIn("timeout_sec", saved2["spec"]["steps"][0])
        self.assertNotIn("stall_timeout_sec", saved2["spec"]["steps"][0])

        # Now update plugin config -> reloaded workflow & new Run MUST inherit the NEW plugin defaults!
        self.paths.config_file.write_text(
            json.dumps({"default_timeout_sec": 0, "default_stall_timeout_sec": 600}),
            encoding="utf-8",
        )
        eng2 = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        rid2 = eng2.start("dag-plugin-inherit", {})["run_id"]
        st2 = eng2.get_status(rid2)
        self.assertIsNone(st2["steps"][0]["timeout_sec"])
        self.assertEqual(st2["workflow_snapshot"]["steps"][0]["stall_timeout_sec"], 600)

    def test_p1_header_progress_line_refreshes_liveness_with_static_screen_and_artifacts(self) -> None:
        self._write_workflow(
            "p1-progress-hdr",
            """
id: p1-progress-hdr
name: Header Progress Liveness
execution_mode: autonomous
steps:
  - id: work
    type: agent
    stall_timeout_sec: 120
    prompt: "multi-step work"
""",
        )
        mono_now = [1000.0]
        stop_calls: List[str] = []
        current_progress = ["1/5 — Analyze codebase"]

        def fake_cli(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
            if len(argv) >= 2 and argv[1] == "show":
                # Screen and artifact dir NEVER change; only header `progress:` advances!
                return CommandResult(
                    returncode=0,
                    stdout=(
                        "worker wf-prog-work-g0a1 (claude)\n"
                        "machine: hub  session: sess-prog-1\n"
                        "status: working  thread: chat:main  pane: w1H9:p3\n"
                        f"progress: {current_progress[0]}\n"
                        "last active: 12-30 17:55 (5s ago)\n"
                        "\n"
                        "screen (visible, 5 lines):\n"
                        "  ● Running tool...\n"
                    ),
                )
            if len(argv) >= 3 and argv[1] == "stop":
                stop_calls.append(argv[2])
                return CommandResult(returncode=0, stdout='{"ok": true, "stopped": true}')
            return CommandResult(returncode=0, stdout="ok")

        old_time = datetime.now(timezone.utc) - timedelta(seconds=60)
        old_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths), now_fn=lambda: old_time)
        rid = old_eng.start("p1-progress-hdr", {})["run_id"]
        old_eng.step_start(rid, "work", worker="wf-prog-work-g0a1")

        dispatcher = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=0.0,
            reap_min_age_sec=15.0,
            cli_runner=fake_cli,
            hook_notifier=lambda cd, **kw: {"dispatched": True},
            collie_bin="/mock/collie",
            monotonic_fn=lambda: mono_now[0],
        )
        self.addCleanup(dispatcher.stop)

        # Advance header progress every 80s (< 120s stall threshold) across 320s total (> 2.5x threshold!)
        for t_val, prog_text in (
            (1000.0, "1/5 — Analyze codebase"),
            (1080.0, "2/5 — Implement fix"),
            (1160.0, "3/5 — Add unit tests"),
            (1240.0, "4/5 — Run pytest"),
            (1320.0, "5/5 — Verify output"),
        ):
            mono_now[0] = t_val
            current_progress[0] = prog_text
            self.assertEqual(dispatcher.reap_crashed_workers(), [])
        self.assertEqual(stop_calls, [])

        # Once `progress:` stops advancing (even if a duration suffix ticks) past 120s -> worker IS reaped!
        mono_now[0] = 1400.0
        current_progress[0] = "5/5 — Verify output (80s)"
        # Wait: first time `(80s)` normalizes to `5/5 — Verify output (<dur>)` which differs from without suffix;
        # verify ticking `(80s)` -> `(2m 10s)` -> `(3m 30s)` normalizes identically and DOES reap!
        self.assertEqual(dispatcher.reap_crashed_workers(), [])
        mono_now[0] = 1460.0
        current_progress[0] = "5/5 — Verify output (2m 10s)"
        self.assertEqual(dispatcher.reap_crashed_workers(), [])
        mono_now[0] = 1530.0
        current_progress[0] = "5/5 — Verify output (3m 30s)"
        reaped = dispatcher.reap_crashed_workers()
        self.assertEqual(len(reaped), 1)
        self.assertEqual(reaped[0]["reason"], "stall")
        self.assertEqual(stop_calls, ["wf-prog-work-g0a1"])

    def test_p1_upgrade_migrates_untouched_legacy_config_and_template_while_preserving_custom_edits(self) -> None:
        import update as wf_update

        repo_root = Path(__file__).resolve().parent.parent
        bundled_review = (repo_root / "workflows" / "code-change-review-loop.yaml").read_text(encoding="utf-8")
        legacy_review = bundled_review.replace(
            "    timeout_sec: 0\n    stall_timeout_sec: 900\n",
            "    timeout_sec: 480\n",
        ).replace(
            "  timeout_sec: 0\n  stall_timeout_sec: 900\n",
            "  timeout_sec: 480\n",
        )
        self.assertNotEqual(legacy_review, bundled_review)

        # Case 1: Untouched legacy v0.4.x config.json (default_timeout_sec=900) + untouched legacy review template
        self.paths.config_file.parent.mkdir(parents=True, exist_ok=True)
        self.paths.config_file.write_text(
            json.dumps(
                {
                    "workflows_dir": "~/.collie/workflows",
                    "default_worker_kind": "claude",
                    "default_effort": "high",
                    "default_timeout_sec": 900,
                    "auto_seed_builtin_workflows": True,
                    "port": 17810,
                    "refresh_seconds": 3,
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
        review_dst = self.paths.workflows_dir / "code-change-review-loop.yaml"
        review_dst.write_text(legacy_review, encoding="utf-8")

        res1 = wf_update.install_or_update(plugin_dir=repo_root)
        self.assertTrue(res1["ok"])
        self.assertTrue(res1["migrated_config"])
        self.assertEqual(res1["migrated_workflows"], [str(review_dst)])
        self.assertEqual(res1["upgrade_warnings"], [])

        cfg1 = load_config(self.paths)
        self.assertEqual(cfg1.default_timeout_sec, 0)
        self.assertEqual(cfg1.default_stall_timeout_sec, 900)
        self.assertEqual(review_dst.read_text(encoding="utf-8"), bundled_review)

        # If user later explicitly sets default_timeout_sec=900 on migrated config (with default_stall_timeout_sec),
        # subsequent update MUST preserve the explicit 900!
        user_explicit_cfg = json.loads(self.paths.config_file.read_text(encoding="utf-8"))
        user_explicit_cfg["default_timeout_sec"] = 900
        self.paths.config_file.write_text(json.dumps(user_explicit_cfg, indent=2) + "\n", encoding="utf-8")
        res_explicit = wf_update.install_or_update(plugin_dir=repo_root)
        self.assertFalse(res_explicit["migrated_config"])
        self.assertEqual(res_explicit["upgrade_warnings"], [])
        self.assertEqual(load_config(self.paths).default_timeout_sec, 900)

        # Case 2: Customized legacy config (no default_stall_timeout_sec, custom port + default_timeout_sec=600)
        #         and user-modified review template retaining timeout_sec: 480 -> preserved + explicit warnings!
        self.paths.config_file.write_text(
            json.dumps(
                {
                    "workflows_dir": "~/.collie/workflows",
                    "default_worker_kind": "codex",
                    "default_effort": "high",
                    "default_timeout_sec": 600,
                    "auto_seed_builtin_workflows": True,
                    "port": 18080,
                    "refresh_seconds": 3,
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
        custom_review = legacy_review.replace("name: 代码改动独立 Review 与自愈闭环", "name: 自定义 Review 模板")
        review_dst.write_text(custom_review, encoding="utf-8")

        res2 = wf_update.install_or_update(plugin_dir=repo_root)
        self.assertTrue(res2["ok"])
        self.assertFalse(res2["migrated_config"])
        self.assertEqual(res2["migrated_workflows"], [])
        self.assertEqual(load_config(self.paths).default_timeout_sec, 600)
        self.assertEqual(review_dst.read_text(encoding="utf-8"), custom_review)
        self.assertEqual(len(res2["upgrade_warnings"]), 2)
        self.assertTrue(any("default_timeout_sec=600" in w for w in res2["upgrade_warnings"]))
        self.assertTrue(any("defaults.timeout_sec=480" in w for w in res2["upgrade_warnings"]))

    def test_p2_shell_and_http_reject_zero_timeout_sec(self) -> None:
        from workflow_runner.schema import WorkflowValidationError

        with self.assertRaises(WorkflowValidationError) as sh_ctx:
            parse_workflow_yaml(
                """
id: bad-shell-zero
name: Bad Shell Zero Timeout
steps:
  - id: s1
    type: shell
    command: "echo hi"
    timeout_sec: 0
"""
            )
        self.assertIn("Shell", str(sh_ctx.exception))
        self.assertIn("正整数", str(sh_ctx.exception))

        with self.assertRaises(WorkflowValidationError) as http_ctx:
            parse_workflow_yaml(
                """
id: bad-http-zero
name: Bad HTTP Zero Timeout
steps:
  - id: h1
    type: http
    method: GET
    url: "https://example.com/health"
    timeout_sec: 0
"""
            )
        self.assertIn("HTTP", str(http_ctx.exception))
        self.assertIn("正整数", str(http_ctx.exception))

    def test_p0_autonomous_timeout_fenced_when_next_other_step_or_late_done_preempts_dispatcher(self) -> None:
        self._write_workflow(
            "p0-auto-timeout-preempt",
            """
id: p0-auto-timeout-preempt
name: Autonomous Timeout Preemption Fence
execution_mode: autonomous
steps:
  - id: slow_write
    title: Slow Write Step
    type: agent
    safety: local_write
    timeout_sec: 60
    stall_timeout_sec: 0
    max_retries: 1
    prompt: "modify repo"
  - id: sibling
    title: Sibling Step
    type: agent
    timeout_sec: 0
    stall_timeout_sec: 0
    prompt: "read info"
""",
        )
        t0 = datetime.now(timezone.utc) - timedelta(seconds=90)
        t_now = [datetime.now(timezone.utc)]
        eng_t0 = WorkflowEngine(paths=self.paths, config=load_config(self.paths), now_fn=lambda: t0)
        eng_now = WorkflowEngine(paths=self.paths, config=load_config(self.paths), now_fn=lambda: t_now[0])

        # Path A: next(), sibling step_done(), and sweep_timeouts() all fire BEFORE Dispatcher marks slow_write!
        rid_a = eng_t0.start("p0-auto-timeout-preempt", {})["run_id"]
        c_slow_a = eng_t0.step_start(rid_a, "slow_write", worker="wf-pre-slow-a1")["claim_id"]
        c_sib_a = eng_t0.step_start(rid_a, "sibling", worker="wf-pre-sib-a1")["claim_id"]

        # 1. next() fires first on overdue autonomous agent -> MUST fence claim, NOT clear claim or schedule retry!
        nxt_a = eng_now.next(rid_a)
        self.assertEqual(nxt_a["ready_steps"], [])
        st_a1 = eng_now.get_status(rid_a, include_events=True, readonly=True)
        by_id_a1 = {s["step_id"]: s for s in st_a1["steps"]}
        self.assertEqual(by_id_a1["slow_write"]["status"], "running")
        self.assertEqual(by_id_a1["slow_write"]["claim_id"], c_slow_a)
        self.assertTrue(any(e["event_type"] == "step_reap_started" for e in st_a1["events"]))

        # 2. Another step's step_done() + sweep_timeouts() MUST also preserve slow_write's claim!
        eng_now.step_done(rid_a, "sibling", summary="sib done", claim_id=c_sib_a)
        self.assertEqual(eng_now.sweep_timeouts(), [])
        st_a2 = eng_now.get_status(rid_a, readonly=True)
        by_id_a2 = {s["step_id"]: s for s in st_a2["steps"]}
        self.assertEqual(by_id_a2["slow_write"]["status"], "running")
        self.assertEqual(by_id_a2["slow_write"]["claim_id"], c_slow_a)

        # 3. Overdue agent's late step_done() is rejected while claim remains fenced
        with self.assertRaises(EngineConflictError):
            eng_now.step_done(rid_a, "slow_write", summary="late write", claim_id=c_slow_a)
        self.assertEqual(
            {s["step_id"]: s for s in eng_now.get_status(rid_a, readonly=True)["steps"]}["slow_write"]["claim_id"],
            c_slow_a,
        )

        # 4. Dispatcher tick immediately stops the fenced (attempts=0) worker & settles timeout on confirmation!
        stop_calls: List[str] = []
        stop_ok = [True]

        def fake_cli(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
            if len(argv) >= 2 and argv[1] == "show":
                return CommandResult(
                    returncode=0,
                    stdout=(
                        f"worker {argv[2]} (claude)\n"
                        "machine: hub  session: sess-pre-1\n"
                        "status: working  thread: chat:main  pane: w1H9:p1  cwd: /repo\n"
                    ),
                )
            if len(argv) >= 3 and argv[1] == "stop":
                stop_calls.append(argv[2])
                if stop_ok[0]:
                    return CommandResult(returncode=0, stdout='{"ok": true, "stopped": true}')
                return CommandResult(returncode=1, stderr="daemon busy")
            if len(argv) >= 2 and argv[1] == "spawn":
                return CommandResult(returncode=0, stdout="spawned")
            return CommandResult(returncode=0, stdout="ok")

        dispatcher = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=0.0,
            reap_min_age_sec=0.0,
            cli_runner=fake_cli,
            hook_notifier=lambda cd, **kw: {"dispatched": True},
            collie_bin="/mock/collie",
            now_fn=lambda: t_now[0],
        )
        self.addCleanup(dispatcher.stop)

        tick_a = dispatcher.tick(force_reap=False)
        self.assertEqual(stop_calls, ["wf-pre-slow-a1"])
        self.assertEqual(len(tick_a["timeouts_enforced"]), 1)
        self.assertEqual(tick_a["timeouts_enforced"][0]["step_id"], "slow_write")
        dispatcher.wait_idle(timeout=3.0)

        # Path B: Late step_done() from overdue autonomous agent arrives FIRST (before next/sweep/Dispatcher)!
        stop_calls.clear()
        stop_ok[0] = False
        rid_b = eng_t0.start("p0-auto-timeout-preempt", {})["run_id"]
        c_slow_b = eng_t0.step_start(rid_b, "slow_write", worker="wf-pre-slow-b1")["claim_id"]

        with self.assertRaises(EngineConflictError) as ctx_b:
            eng_now.step_done(rid_b, "slow_write", summary="late first", claim_id=c_slow_b)
        self.assertIn("已超时", str(ctx_b.exception))

        # Claim MUST still be running + fenced (not cleared to pending/failed!)
        st_b1 = {s["step_id"]: s for s in eng_now.get_status(rid_b, readonly=True)["steps"]}
        self.assertEqual(st_b1["slow_write"]["status"], "running")
        self.assertEqual(st_b1["slow_write"]["claim_id"], c_slow_b)

        # Tick while stop fails -> claim STILL held, NO retry spawned!
        tick_b1 = dispatcher.tick(force_reap=False)
        self.assertGreaterEqual(len(stop_calls), 1)
        self.assertTrue(all(w == "wf-pre-slow-b1" for w in stop_calls))
        self.assertEqual(tick_b1["timeouts_enforced"], [])
        st_b2 = {s["step_id"]: s for s in eng_now.get_status(rid_b, readonly=True)["steps"]}
        self.assertEqual(st_b2["slow_write"]["status"], "running")
        self.assertEqual(st_b2["slow_write"]["claim_id"], c_slow_b)

        # Once stop succeeds on reaper tick -> timeout finalized & retry scheduled cleanly!
        stop_ok[0] = True
        reaped_b = dispatcher.reap_crashed_workers(engine=eng_now)
        self.assertEqual(len(reaped_b), 1)
        self.assertEqual(reaped_b[0]["reason"], "timeout")
        self.assertTrue(reaped_b[0]["retry_scheduled"])
        st_b3 = {s["step_id"]: s for s in eng_now.get_status(rid_b, readonly=True)["steps"]}
        self.assertEqual(st_b3["slow_write"]["status"], "pending")
        self.assertTrue(st_b3["slow_write"]["timed_out"])

    def test_p0_reaping_session_rebind_on_same_pane_preserves_claim_until_confirmed_stop(self) -> None:
        self._write_workflow(
            "p0-session-rebind",
            """
id: p0-session-rebind
name: Session Rebind On Same Pane
execution_mode: autonomous
steps:
  - id: fix
    type: agent
    safety: local_write
    max_retries: 1
    stall_timeout_sec: 60
    prompt: "mutate files"
""",
        )
        old_time = datetime.now(timezone.utc) - timedelta(seconds=120)
        old_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths), now_fn=lambda: old_time)
        rid = old_eng.start("p0-session-rebind", {})["run_id"]
        claim = old_eng.step_start(rid, "fix", worker="wf-rebind-fix-g0a1")["claim_id"]

        mono_now = [1000.0]
        show_outputs = [
            # Tick 1: Stalled on pane w1H9:p1 with session sess-orig-1 -> enters reaping, stop fails
            (
                "worker wf-rebind-fix-g0a1 (claude)\n"
                "machine: hub  session: sess-orig-1\n"
                "status: working  thread: chat:main  pane: w1H9:p1  cwd: /repo\n"
                "last active: 12-30 17:50 (3m ago)\n\nscreen:\nhung\n"
            ),
            # Tick 2: Same pane w1H9:p1 updated session in-place (`bindWorkerLocked`) -> MUST NOT treat as exited!
            (
                "worker wf-rebind-fix-g0a1 (claude)\n"
                "machine: hub  session: sess-rebound-2\n"
                "status: working  thread: chat:main  pane: w1H9:p1  cwd: /repo\n"
                "last active: 12-30 17:54 (5s ago)\n\nscreen:\nstill writing\n"
            ),
            # Tick 3: Same pane w1H9:p1 with sess-rebound-2 -> stop now confirms for sess-rebound-2!
            (
                "worker wf-rebind-fix-g0a1 (claude)\n"
                "machine: hub  session: sess-rebound-2\n"
                "status: working  thread: chat:main  pane: w1H9:p1  cwd: /repo\n"
                "last active: 12-30 17:55 (5s ago)\n\nscreen:\nstill writing\n"
            ),
        ]
        stop_outputs = [
            CommandResult(returncode=1, stderr="stop timed out"),
            CommandResult(returncode=1, stderr="still busy"),
            CommandResult(
                returncode=0,
                stdout='{"ok": true, "worker": "wf-rebind-fix-g0a1", "session": "sess-rebound-2", "pane": "w1H9:p1", "stopped": true}',
            ),
        ]
        stop_calls: List[str] = []

        def fake_cli(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
            if len(argv) >= 2 and argv[1] == "show":
                return CommandResult(returncode=0, stdout=show_outputs.pop(0))
            if len(argv) >= 3 and argv[1] == "stop":
                stop_calls.append(argv[2])
                return stop_outputs.pop(0)
            return CommandResult(returncode=0, stdout="ok")

        dispatcher = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=0.0,
            reap_min_age_sec=15.0,
            cli_runner=fake_cli,
            hook_notifier=lambda cd, **kw: {"dispatched": True},
            collie_bin="/mock/collie",
            monotonic_fn=lambda: mono_now[0],
        )
        self.addCleanup(dispatcher.stop)

        # Tick 1: enters reaping, stop fails -> claim preserved
        self.assertEqual(dispatcher.reap_crashed_workers(), [])
        self.assertEqual(len(stop_calls), 1)
        cur_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        self.assertEqual(cur_eng.get_status(rid)["steps"][0]["claim_id"], claim)

        # Tick 2: session changed from sess-orig-1 to sess-rebound-2 on SAME pane w1H9:p1!
        # MUST NOT release claim or skip stop; stop fails -> claim STILL preserved!
        mono_now[0] = 1015.0
        self.assertEqual(dispatcher.reap_crashed_workers(), [])
        self.assertEqual(len(stop_calls), 2)
        st2 = cur_eng.get_status(rid)["steps"][0]
        self.assertEqual(st2["status"], "running")
        self.assertEqual(st2["claim_id"], claim)

        # Tick 3: stop confirms for sess-rebound-2 on pane w1H9:p1 -> claim releases & retry schedules!
        mono_now[0] = 1030.0
        reaped = dispatcher.reap_crashed_workers()
        self.assertEqual(len(reaped), 1)
        self.assertEqual(len(stop_calls), 3)
        self.assertTrue(reaped[0]["retry_scheduled"])
        st3 = cur_eng.get_status(rid)["steps"][0]
        self.assertEqual(st3["status"], "pending")
        self.assertIsNone(st3["claim_id"])

        # Also verify: when a genuinely distinct stable `instance_id` appears on a different pane,
        # original worker instance is confirmed exited without calling stop on the replacement instance.
        rid2 = old_eng.start("p0-session-rebind", {})["run_id"]
        old_eng.step_start(rid2, "fix", worker="wf-inst-fix-g0a1")
        inst_shows = [
            json.dumps(
                {
                    "status": "working",
                    "instance_id": "inst-old-001",
                    "pane": "w1H9:p1",
                    "session": "sess-1",
                    "last_active_ago_sec": 180,
                    "screen": "hung",
                }
            ),
            json.dumps(
                {
                    "status": "working",
                    "instance_id": "inst-new-002",
                    "pane": "w1H9:p9",
                    "session": "sess-2",
                    "last_active_ago_sec": 1,
                    "screen": "fresh worker",
                }
            ),
        ]
        inst_stops: List[str] = []

        def fake_inst_cli(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
            if len(argv) >= 2 and argv[1] == "show":
                return CommandResult(returncode=0, stdout=inst_shows.pop(0))
            if len(argv) >= 3 and argv[1] == "stop":
                inst_stops.append(argv[2])
                return CommandResult(returncode=1, stderr="stop failed")
            return CommandResult(returncode=0, stdout="ok")

        disp2 = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=0.0,
            reap_min_age_sec=15.0,
            cli_runner=fake_inst_cli,
            hook_notifier=lambda cd, **kw: {"dispatched": True},
            collie_bin="/mock/collie",
            monotonic_fn=lambda: 2000.0,
        )
        self.addCleanup(disp2.stop)
        self.assertEqual(disp2.reap_crashed_workers(), [])
        self.assertEqual(len(inst_stops), 1)
        reaped2 = disp2.reap_crashed_workers()
        self.assertEqual(len(reaped2), 1)
        self.assertEqual(len(inst_stops), 1)  # did not kill the distinct replacement instance

    def test_p1_empty_pane_before_cwd_parses_as_inactive_and_reaps_stopped_worker(self) -> None:
        # Real Collie text output when pane is empty: `pane:   cwd: /repo`
        stopped_empty_pane = (
            "worker wf-empty-pane-g0a1 (claude)\n"
            "machine: hub  session: ce8542b7-0263-4ad9-a891-ff53c944f568\n"
            "status: stopped  thread: chat:main  pane:   cwd: /home/user/workspace/workflow-runner\n"
            "created: 12-30 18:45 by cli\n"
            "last active: 12-30 18:47 (2m ago)\n"
        )
        gone_empty_pane = stopped_empty_pane.replace("status: stopped", "status: gone")
        single_space_label = "worker w1 (claude)\nstatus: stopped  pane: cwd: /repo\n"
        active_pane_line = (
            "worker wf-active-pane-g0a1 (claude)\n"
            "machine: hub  session: ce8542b7-0263-4ad9-a891-ff53c944f568\n"
            "status: working  thread: chat:main  pane: w1HK:p1  cwd: /repo\n"
        )

        for sample in (stopped_empty_pane, gone_empty_pane, single_space_label):
            info = inspect_worker_liveness(0, sample, "")
            self.assertIsNone(info["pane_id"], f"must not capture cwd: as pane_id for {sample!r}")
            self.assertFalse(info["has_active_pane"])
            self.assertTrue(info["dead"])
            self.assertTrue(is_worker_dead_output(0, sample, ""))

        act_info = inspect_worker_liveness(0, active_pane_line, "")
        self.assertEqual(act_info["pane_id"], "w1HK:p1")
        self.assertTrue(act_info["has_active_pane"])
        self.assertFalse(act_info["dead"])

        # End-to-end: unlimited wall-clock + stall disabled -> stopped worker with empty pane MUST be crash-reaped!
        self._write_workflow(
            "p1-empty-pane-reap",
            """
id: p1-empty-pane-reap
name: Empty Pane Crash Reap
execution_mode: autonomous
steps:
  - id: work
    type: agent
    timeout_sec: 0
    stall_timeout_sec: 0
    prompt: "do work"
""",
        )
        old_time = datetime.now(timezone.utc) - timedelta(seconds=60)
        old_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths), now_fn=lambda: old_time)
        rid = old_eng.start("p1-empty-pane-reap", {})["run_id"]
        old_eng.step_start(rid, "work", worker="wf-empty-pane-g0a1")

        dispatcher = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=0.0,
            reap_min_age_sec=15.0,
            cli_runner=lambda argv, _in, _to: CommandResult(returncode=0, stdout=stopped_empty_pane),
            hook_notifier=lambda cd, **kw: {"dispatched": True},
            collie_bin="/mock/collie",
        )
        self.addCleanup(dispatcher.stop)

        reaped = dispatcher.reap_crashed_workers()
        self.assertEqual(len(reaped), 1)
        self.assertEqual(reaped[0]["reason"], "crash")
        st = WorkflowEngine(paths=self.paths, config=load_config(self.paths)).get_status(rid)
        self.assertEqual(st["status"], "failed")
        self.assertEqual(st["steps"][0]["status"], "failed")

    def test_p1_credible_last_active_advancement_with_static_screen_prevents_false_stall(self) -> None:
        self._write_workflow(
            "p1-transcript-liveness",
            """
id: p1-transcript-liveness
name: Transcript Last Active Liveness
execution_mode: autonomous
steps:
  - id: work
    type: agent
    timeout_sec: 0
    stall_timeout_sec: 120
    prompt: "background tool updating transcript"
""",
        )
        mono_now = [1000.0]
        stop_calls: List[str] = []
        last_active_line = ["12-30 17:55 (5s ago)"]

        def fake_cli(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
            if len(argv) >= 2 and argv[1] == "show":
                # Screen, artifact dir, and header progress NEVER change; only Collie's transcript-backed `last active` advances!
                return CommandResult(
                    returncode=0,
                    stdout=(
                        "worker wf-tx-work-g0a1 (claude)\n"
                        "machine: hub  session: sess-tx-1\n"
                        "status: working  thread: chat:main  pane: w1H9:p2  cwd: /repo\n"
                        f"last active: {last_active_line[0]}\n"
                        "\n"
                        "screen (visible, 5 lines):\n"
                        "  ● Running background analysis...\n"
                    ),
                )
            if len(argv) >= 3 and argv[1] == "stop":
                stop_calls.append(argv[2])
                return CommandResult(returncode=0, stdout='{"ok": true, "stopped": true}')
            return CommandResult(returncode=0, stdout="ok")

        old_time = datetime.now(timezone.utc) - timedelta(seconds=60)
        old_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths), now_fn=lambda: old_time)
        rid = old_eng.start("p1-transcript-liveness", {})["run_id"]
        old_eng.step_start(rid, "work", worker="wf-tx-work-g0a1")

        dispatcher = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=0.0,
            reap_min_age_sec=15.0,
            cli_runner=fake_cli,
            hook_notifier=lambda cd, **kw: {"dispatched": True},
            collie_bin="/mock/collie",
            monotonic_fn=lambda: mono_now[0],
        )
        self.addCleanup(dispatcher.stop)

        # Advance `last active` across 360s (3x stall_timeout_sec=120) including a same-minute `ago` drop!
        samples = [
            (1000.0, "12-30 17:55 (5s ago)"),
            (1060.0, "12-30 17:56 (4s ago)"),
            (1120.0, "12-30 17:57 (6s ago)"),
            (1180.0, "12-30 17:58 (3s ago)"),
            (1240.0, "12-30 17:59 (5s ago)"),
            (1280.0, "12-30 17:59 (45s ago)"),
            (1310.0, "12-30 17:59 (3s ago)"),  # same minute, transcript mtime jumped (`ago` dropped 45 -> 3)
            (1360.0, "12-30 18:00 (4s ago)"),
        ]
        for t_val, la in samples:
            mono_now[0] = t_val
            last_active_line[0] = la
            self.assertEqual(dispatcher.reap_crashed_workers(), [])
        self.assertEqual(stop_calls, [])

        # Once `last active` stops advancing past stall_timeout_sec (120s), worker IS reaped!
        mono_now[0] = 1430.0
        last_active_line[0] = "12-30 18:00 (1m14s ago)"
        self.assertEqual(dispatcher.reap_crashed_workers(), [])
        mono_now[0] = 1490.0
        last_active_line[0] = "12-30 18:00 (2m14s ago)"
        reaped = dispatcher.reap_crashed_workers()
        self.assertEqual(len(reaped), 1)
        self.assertEqual(reaped[0]["reason"], "stall")
        self.assertEqual(stop_calls, ["wf-tx-work-g0a1"])

    def test_p1_cancel_preserves_unconfirmed_reaping_blocks_reopen_until_confirmed_stop(self) -> None:
        from workflow_runner.server import RequestError

        self._write_workflow(
            "p1-cancel-reopen-fence",
            """
id: p1-cancel-reopen-fence
name: Cancel Reopen Reap Fence
execution_mode: autonomous
steps:
  - id: fix
    type: agent
    safety: local_write
    stall_timeout_sec: 60
    prompt: "mutate local repo"
""",
        )
        old_time = datetime.now(timezone.utc) - timedelta(seconds=120)
        old_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths), now_fn=lambda: old_time)
        rid = old_eng.start("p1-cancel-reopen-fence", {})["run_id"]
        old_eng.step_start(rid, "fix", worker="wf-can-fix-g0a1")

        stop_succeeds = [False]
        stop_calls: List[str] = []

        def fake_cli(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
            if len(argv) >= 2 and argv[1] == "show":
                return CommandResult(
                    returncode=0,
                    stdout=(
                        f"worker {argv[2]} (claude)\n"
                        "machine: hub  session: sess-can-1\n"
                        "status: working  thread: chat:main  pane: w1H9:p1  cwd: /repo\n"
                        "last active: 12-30 17:50 (3m ago)\n\nscreen:\nhung\n"
                    ),
                )
            if len(argv) >= 3 and argv[1] == "stop":
                stop_calls.append(argv[2])
                if stop_succeeds[0]:
                    return CommandResult(
                        returncode=0,
                        stdout=json.dumps({"ok": True, "worker": argv[2], "stopped": True}),
                    )
                return CommandResult(returncode=1, stderr="stop timed out")
            return CommandResult(returncode=0, stdout="ok")

        dispatcher = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=0.0,
            reap_min_age_sec=15.0,
            cli_runner=fake_cli,
            hook_notifier=lambda cd, **kw: {"dispatched": True},
            collie_bin="/mock/collie",
        )
        self.addCleanup(dispatcher.stop)
        app = WorkflowApp(
            paths=self.paths,
            hook_notifier=lambda cd, **kw: {"dispatched": True},
            dispatcher=dispatcher,
        )

        # 1. Stall reaper attempts stop -> fails, claim is fenced in reaping_claims
        self.assertEqual(dispatcher.reap_crashed_workers(), [])
        self.assertEqual(stop_calls, ["wf-can-fix-g0a1"])

        # 2. User cancels Run while stop STILL fails -> Run is cancelled, reaping fence MUST be preserved!
        cancel_resp = app.cancel_run(rid, {"reason": "user cancel"})
        self.assertTrue(cancel_resp["ok"])
        self.assertEqual(cancel_resp["run"]["status"], "cancelled")
        self.assertEqual(cancel_resp["result"]["worker_stop_reconciliation"]["unconfirmed"], ["wf-can-fix-g0a1"])

        # 3. Reopening immediately MUST return 409 conflict while old worker stop is unconfirmed!
        with self.assertRaises(RequestError) as ctx_ro1:
            app.reopen_run(rid, {"step_id": "fix", "reason": "try reopen too early"})
        self.assertEqual(ctx_ro1.exception.status, 409)

        # 4. Reaper retries on cancelled Run while stop still fails -> reopen STILL blocked (409)!
        self.assertEqual(dispatcher.reap_crashed_workers(), [])
        with self.assertRaises(RequestError) as ctx_ro2:
            app.reopen_run(rid, {"step_id": "fix", "reason": "still unconfirmed"})
        self.assertEqual(ctx_ro2.exception.status, 409)

        # 5. Stop finally succeeds -> reaper confirms stop on cancelled Run -> reopen NOW succeeds!
        stop_succeeds[0] = True
        reaped = dispatcher.reap_crashed_workers()
        self.assertEqual(len(reaped), 1)
        self.assertEqual(reaped[0]["run_status"], "cancelled")

        reopen_resp = app.reopen_run(rid, {"step_id": "fix", "reason": "safe reopen after confirmed stop"})
        self.assertTrue(reopen_resp["ok"])
        self.assertEqual(reopen_resp["run"]["status"], "running")
        self.assertEqual(reopen_resp["run"]["steps"][0]["status"], "pending")
        self.assertEqual(reopen_resp["run"]["steps"][0]["generation"], 1)

        # Path B: Cancel a fresh running autonomous Run when stop SUCCEEDS immediately -> reopen works right away!
        rid_ok = old_eng.start("p1-cancel-reopen-fence", {})["run_id"]
        old_eng.step_start(rid_ok, "fix", worker="wf-can-ok-g0a1")
        can_ok = app.cancel_run(rid_ok, {"reason": "clean cancel"})
        self.assertEqual(can_ok["result"]["worker_stop_reconciliation"]["confirmed"], ["wf-can-ok-g0a1"])
        ro_ok = app.reopen_run(rid_ok, {"step_id": "fix", "reason": "immediate reopen"})
        self.assertTrue(ro_ok["ok"])
        self.assertEqual(ro_ok["run"]["status"], "running")

    def test_p1_update_migration_respects_workflows_lock_against_concurrent_save(self) -> None:
        import update as wf_update
        from workflow_runner.drafts import workflows_lock

        repo_root = Path(__file__).resolve().parent.parent
        bundled_review = (repo_root / "workflows" / "code-change-review-loop.yaml").read_text(encoding="utf-8")
        legacy_review = bundled_review.replace(
            "    timeout_sec: 0\n    stall_timeout_sec: 900\n",
            "    timeout_sec: 480\n",
        ).replace(
            "  timeout_sec: 0\n  stall_timeout_sec: 900\n",
            "  timeout_sec: 480\n",
        )
        review_dst = self.paths.workflows_dir / "code-change-review-loop.yaml"
        review_dst.write_text(legacy_review, encoding="utf-8")
        user_edited = legacy_review.replace(
            "name: 代码改动独立 Review 与自愈闭环",
            "name: 并发保存的用户模板",
        )

        lock_acquired = threading.Event()
        allow_saver_release = threading.Event()
        mig_result: Dict[str, Any] = {}

        def saver_thread() -> None:
            with workflows_lock(self.paths.state_dir):
                lock_acquired.set()
                allow_saver_release.wait(timeout=5.0)
                review_dst.write_text(user_edited, encoding="utf-8")

        def migrate_thread() -> None:
            migrated, warnings = wf_update._migrate_legacy_builtin_workflows(
                repo_root, self.paths.workflows_dir, state_dir=self.paths.state_dir
            )
            mig_result["migrated"] = migrated
            mig_result["warnings"] = warnings

        t_save = threading.Thread(target=saver_thread)
        t_mig = threading.Thread(target=migrate_thread)
        t_save.start()
        self.assertTrue(lock_acquired.wait(timeout=3.0))

        # Start migration while saver holds `workflows.lock` -> migration MUST wait!
        t_mig.start()
        t_mig.join(timeout=0.15)
        self.assertTrue(t_mig.is_alive(), "migration must block on workflows.lock while save is in progress")

        # Saver writes user edit and releases lock -> migration re-reads inside lock and preserves edit!
        allow_saver_release.set()
        t_save.join(timeout=3.0)
        t_mig.join(timeout=3.0)
        self.assertFalse(t_mig.is_alive())

        self.assertEqual(review_dst.read_text(encoding="utf-8"), user_edited)
        self.assertEqual(mig_result["migrated"], [])
        self.assertTrue(any("defaults.timeout_sec=480" in w for w in mig_result["warnings"]))

    def test_p0_cancel_vs_queued_and_inflight_spawn_coordination(self) -> None:
        from workflow_runner.executor import reconcile_cancelled_worker_stops
        from workflow_runner.server import RequestError

        self._write_workflow(
            "p0-cancel-spawn-race",
            """
id: p0-cancel-spawn-race
name: Cancel vs Spawn Race
execution_mode: autonomous
steps:
  - id: fix
    type: agent
    safety: local_write
    prompt: "edit repository safely"
""",
        )

        # Path A: Cancel occurs AFTER step_start(..., track_spawn=True) committed in DB
        # but BEFORE queued `_run_agent_spawn` calls `collie spawn` -> spawn MUST be blocked!
        eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        rid_q = eng.start("p0-cancel-spawn-race", {})["run_id"]
        spawn_invoked_q: List[List[str]] = []
        stop_invoked_q: List[str] = []

        def cli_q(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
            if len(argv) >= 2 and argv[1] == "spawn":
                spawn_invoked_q.append(list(argv))
                return CommandResult(returncode=0, stdout="spawned")
            if len(argv) >= 3 and argv[1] == "stop":
                stop_invoked_q.append(argv[2])
                return CommandResult(returncode=1, stderr="unknown worker")
            return CommandResult(returncode=0, stdout="ok")

        disp_q = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=300.0,
            cli_runner=cli_q,
            hook_notifier=lambda cd, **kw: {"dispatched": True},
            collie_bin="/mock/collie",
        )
        self.addCleanup(disp_q.stop)
        app_q = WorkflowApp(paths=self.paths, hook_notifier=lambda cd, **kw: {"dispatched": True}, dispatcher=disp_q)

        # Claim step with track_spawn=True (exact state between step_start and threadpool dequeue)
        wname_q = build_worker_name(rid_q, "fix", 0, 1, claim_nonce="aa11bb")
        claimed_q = eng.step_start(rid_q, "fix", worker=wname_q, track_spawn=True)

        # Cancel BEFORE `_run_agent_spawn` starts
        can_q = app_q.cancel_run(rid_q, {"reason": "cancel before spawn"})
        self.assertTrue(can_q["result"]["cancelled_running_steps"][0]["aborted_before_spawn"])
        self.assertEqual(can_q["result"]["pending_reap_workers"], [])
        self.assertEqual(stop_invoked_q, [])

        # Now let the queued `_run_agent_spawn` thread run -> MUST abort without calling `collie spawn`!
        t_q = threading.Thread(
            target=disp_q._run_agent_spawn,
            args=(rid_q, "fix", claimed_q["claim_id"], wname_q, claimed_q["artifact_path"], {"rendered_prompt": "hi"}, None),
        )
        t_q.start()
        t_q.join(timeout=3.0)
        self.assertFalse(t_q.is_alive())
        self.assertEqual(spawn_invoked_q, [])

        # Reopen after clean pre-spawn cancel succeeds immediately, then cancel again to isolate Path B
        ro_q = app_q.reopen_run(rid_q, {"step_id": "fix", "reason": "reopen after aborted spawn"})
        self.assertTrue(ro_q["ok"])
        eng.cancel(rid_q, reason="cleanup Path A")

        # Path B: Cancel occurs WHILE `collie spawn` is actively IN-FLIGHT!
        rid_inf = eng.start("p0-cancel-spawn-race", {})["run_id"]
        spawn_entered = threading.Event()
        spawn_release = threading.Event()
        stop_succeeds = [False]
        stop_calls_inf: List[str] = []
        spawn_names_inf: List[str] = []

        def cli_inf(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
            if len(argv) >= 2 and argv[1] == "spawn":
                w = argv[argv.index("--name") + 1]
                spawn_names_inf.append(w)
                spawn_entered.set()
                spawn_release.wait(timeout=5.0)
                return CommandResult(returncode=0, stdout=f"worker {w} (claude)\npane: w1H9:p7\n")
            if len(argv) >= 3 and argv[1] == "stop":
                stop_calls_inf.append(argv[2])
                if stop_succeeds[0]:
                    return CommandResult(returncode=0, stdout='{"ok": true, "stopped": true}')
                return CommandResult(returncode=1, stderr="daemon busy: stop failed")
            if len(argv) >= 3 and argv[1] == "show":
                return CommandResult(
                    returncode=0,
                    stdout=f"worker {argv[2]} (claude)\nstatus: working  pane: w1H9:p7\nlast active: 12-30 19:10 (1s ago)\n",
                )
            return CommandResult(returncode=0, stdout="ok")

        disp_inf = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=300.0,
            cli_runner=cli_inf,
            hook_notifier=lambda cd, **kw: {"dispatched": True},
            collie_bin="/mock/collie",
        )
        self.addCleanup(disp_inf.stop)
        app_inf = WorkflowApp(paths=self.paths, hook_notifier=lambda cd, **kw: {"dispatched": True}, dispatcher=disp_inf)

        tick_res = disp_inf.tick()
        self.assertEqual(len(tick_res["dispatched"]), 1)
        self.assertTrue(spawn_entered.wait(timeout=3.0), "collie spawn must enter in-flight state")
        wname_inf = spawn_names_inf[0]

        # Cancel WHILE `collie spawn` is blocked in-flight!
        can_inf = app_inf.cancel_run(rid_inf, {"reason": "cancel mid-spawn"})
        self.assertTrue(can_inf["result"]["cancelled_running_steps"][0]["spawn_inflight"])
        self.assertEqual(can_inf["result"]["worker_stop_reconciliation"]["confirmed"], [])
        self.assertEqual(can_inf["result"]["worker_stop_reconciliation"]["unconfirmed"], [wname_inf])

        # Even if a separate CLI process got `unknown worker` from `collie stop` mid-spawn and called
        # `reconcile_cancelled_worker_stops`, DB-level `spawn_inflight` MUST refuse to clear the fence!
        cli_rec = reconcile_cancelled_worker_stops(
            eng,
            rid_inf,
            can_inf["result"],
            [{"worker_name": wname_inf, "ok": False, "returncode": 1, "stderr": "unknown worker"}],
        )
        self.assertEqual(cli_rec["confirmed"], [])
        self.assertEqual(cli_rec["unconfirmed"], [wname_inf])

        # Reopen MUST be rejected (409) while spawn is in-flight!
        with self.assertRaises(RequestError) as ctx_mid:
            app_inf.reopen_run(rid_inf, {"step_id": "fix", "reason": "premature reopen"})
        self.assertEqual(ctx_mid.exception.status, 409)

        # Release in-flight `collie spawn` while `collie stop` fails -> spawn finishes, tries stop, fails, keeps fence!
        spawn_release.set()
        self.assertTrue(disp_inf.wait_idle(timeout=3.0))
        self.assertIn(wname_inf, stop_calls_inf)
        with self.assertRaises(RequestError) as ctx_after_fail:
            app_inf.reopen_run(rid_inf, {"step_id": "fix", "reason": "still unconfirmed after spawn"})
        self.assertEqual(ctx_after_fail.exception.status, 409)

        # Now `collie stop` succeeds -> reaper confirms the spawned old worker exited -> reopen NOW succeeds!
        stop_succeeds[0] = True
        reaped_inf = disp_inf.reap_crashed_workers()
        self.assertEqual(len(reaped_inf), 1)
        self.assertEqual(reaped_inf[0]["worker_name"], wname_inf)
        ro_inf = app_inf.reopen_run(rid_inf, {"step_id": "fix", "reason": "safe reopen after confirmed stop"})
        self.assertTrue(ro_inf["ok"])
        self.assertEqual(ro_inf["run"]["status"], "running")

    def test_p0_worker_name_non_reusable_and_rebind_fencing_across_stop_paths(self) -> None:
        self._write_workflow(
            "p0-rebind-guard",
            """
id: p0-rebind-guard
name: Rebind Guard
execution_mode: autonomous
steps:
  - id: fix
    type: agent
    timeout_sec: 60
    stall_timeout_sec: 30
    max_retries: 2
    prompt: "work"
""",
        )

        # 1. Per-claim worker naming in `_claim_and_submit` uses a unique nonce so names are never reused
        n1 = build_worker_name("wf-20261230-120000-abc123", "fix", 0, 1, claim_nonce="11aa22")
        n2 = build_worker_name("wf-20261230-120000-abc123", "fix", 0, 1, claim_nonce="33bb44")
        self.assertNotEqual(n1, n2)
        self.assertIn("-g0a1-11aa22", n1)

        # 2. Real Collie `show` output (NO `instance_id`!): retry stop after pane rebind MUST NOT call stop!
        t0 = datetime.now(timezone.utc) - timedelta(seconds=120)
        old_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths), now_fn=lambda: t0)
        rid = old_eng.start("p0-rebind-guard", {})["run_id"]
        claim = old_eng.step_start(rid, "fix", worker="wf-rebind-fix-g0a1-aa11")["claim_id"]

        show_seq = [
            # Attempt 1: stalled on pane w1HR:p1 (created 19:10), stop times out
            (
                "worker wf-rebind-fix-g0a1-aa11 (claude)\n"
                "machine: hub  session: sess-old-1\n"
                "status: working  thread: chat:main  pane: w1HR:p1  cwd: /repo\n"
                "created: 12-30 19:10 by collie\n"
                "last active: 12-30 19:10 (2m ago)\n\nscreen:\nhung\n"
            ),
            # Attempt 2: SAME worker name externally rebound/resumed onto DIFFERENT pane w2XX:p9!
            (
                "worker wf-rebind-fix-g0a1-aa11 (claude)\n"
                "machine: hub  session: sess-new-2\n"
                "status: working  thread: chat:main  pane: w2XX:p9  cwd: /repo\n"
                "created: 12-30 19:12 by collie\n"
                "last active: 12-30 19:12 (1s ago)\n\nscreen:\nnew active worker\n"
            ),
        ]
        stop_calls: List[str] = []

        def fake_cli(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
            if len(argv) >= 2 and argv[1] == "show":
                return CommandResult(returncode=0, stdout=show_seq.pop(0))
            if len(argv) >= 3 and argv[1] == "stop":
                stop_calls.append(argv[2])
                raise subprocess.TimeoutExpired(cmd=argv, timeout=10.0)
            return CommandResult(returncode=0, stdout="ok")

        mono_now = [1000.0]
        disp = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=0.0,
            reap_min_age_sec=15.0,
            cli_runner=fake_cli,
            hook_notifier=lambda cd, **kw: {"dispatched": True},
            collie_bin="/mock/collie",
            monotonic_fn=lambda: mono_now[0],
        )
        self.addCleanup(disp.stop)

        # Tick 1: enters reaping, records pane w1HR:p1, stop times out
        self.assertEqual(disp.reap_crashed_workers(), [])
        self.assertEqual(len(stop_calls), 1)

        # Tick 2: detects pane rebind (w1HR:p1 -> w2XX:p9) -> MUST NOT invoke `collie stop` on new pane,
        # and MUST keep claim fenced (unconfirmed) so reopen remains blocked!
        mono_now[0] = 1020.0
        self.assertEqual(disp.reap_crashed_workers(), [])
        self.assertEqual(len(stop_calls), 1, "must NOT kill rebound worker on different pane")
        cur_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        st = cur_eng.get_status(rid)
        self.assertEqual(st["steps"][0]["status"], "running")
        self.assertEqual(st["steps"][0]["claim_id"], claim)
        reap_meta = st["metadata"]["reaping_claims"][f"fix:{claim}"]
        self.assertIn("w2XX:p9", str(reap_meta.get("last_stop_error") or ""))
        with self.assertRaises(EngineConflictError):
            cur_eng.reopen(rid, "fix", reason="reopen while rebind unconfirmed")

        # 3. Wall-clock timeout path also refuses stop-by-name when recorded worker identity was rebound!
        rid_wt = old_eng.start("p0-rebind-guard", {})["run_id"]
        claim_wt = old_eng.step_start(rid_wt, "fix", worker="wf-wt-fix-g0a1-bb22")["claim_id"]
        cur_eng.record_worker_identity(
            rid_wt,
            "fix",
            claim_id=claim_wt,
            pane_id="w1HR:p1",
            session_id="sess-wt-1",
            created="12-30 19:10",
        )
        wt_stops: List[str] = []

        def fake_wt_cli(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
            if len(argv) >= 2 and argv[1] == "show":
                return CommandResult(
                    returncode=0,
                    stdout=(
                        "worker wf-wt-fix-g0a1-bb22 (claude)\n"
                        "machine: hub  session: sess-wt-2\n"
                        "status: working  pane: w9ZZ:p4\n"
                        "created: 12-30 19:15 by collie\n"
                        "last active: 12-30 19:15 (0s ago)\n"
                    ),
                )
            if len(argv) >= 3 and argv[1] == "stop":
                wt_stops.append(argv[2])
                return CommandResult(returncode=0, stdout='{"ok": true}')
            return CommandResult(returncode=0, stdout="ok")

        disp_wt = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=300.0,
            cli_runner=fake_wt_cli,
            hook_notifier=lambda cd, **kw: {"dispatched": True},
            collie_bin="/mock/collie",
        )
        self.addCleanup(disp_wt.stop)
        tick_wt = disp_wt.tick(dispatch=False)
        self.assertEqual(tick_wt["timeouts_enforced"], [])
        self.assertEqual(wt_stops, [], "wall-clock timeout must NOT stop rebound worker on different pane")
        self.assertEqual(cur_eng.get_status(rid_wt)["steps"][0]["claim_id"], claim_wt)

    def test_p1_idle_hibernated_without_pane_detected_as_dead_vs_online_idle(self) -> None:
        hibernated_real = (
            "worker wf-hib-work-g0a1 (claude)\n"
            "machine: hub  session: 7f6f7876-bb5a-4c2d-bc66-5a387f1a929d\n"
            "status: idle (hibernated)  thread: chat:main  pane:   cwd: /repo\n"
            "created: 12-30 19:10 by collie\n"
            "last active: 12-30 19:14 (2m ago)\n"
            "\n"
            "follow-up: exited — use `collie spawn --resume wf-hib-work-g0a1`\n"
        )
        online_idle_real = (
            "worker wf-idle-work-g0a1 (claude)\n"
            "machine: hub  session: 7f6f7876-bb5a-4c2d-bc66-5a387f1a929d\n"
            "status: idle  thread: chat:main  pane: w1HR:p1  cwd: /repo\n"
            "created: 12-30 19:10 by collie\n"
            "last active: 12-30 19:14 (5s ago)\n"
            "\n"
            "follow-up: online — use `collie send wf-idle-work-g0a1`\n"
        )
        self.assertTrue(is_worker_dead_output(0, hibernated_real, ""))
        h_info = inspect_worker_liveness(0, hibernated_real, "")
        self.assertTrue(h_info["dead"])
        self.assertEqual(h_info["state"], "hibernated")
        self.assertFalse(h_info["has_active_pane"])

        self.assertFalse(is_worker_dead_output(0, online_idle_real, ""))
        o_info = inspect_worker_liveness(0, online_idle_real, "")
        self.assertFalse(o_info["dead"])
        self.assertEqual(o_info["state"], "idle")
        self.assertTrue(o_info["has_active_pane"])

        # JSON structured variants
        self.assertTrue(is_worker_dead_output(0, '{"status": "idle (hibernated)", "pane": ""}', ""))
        self.assertTrue(is_worker_dead_output(0, '{"status": "idle", "hibernated": true, "pane": ""}', ""))
        self.assertFalse(is_worker_dead_output(0, '{"status": "idle", "pane": "w1HR:p1"}', ""))

        # End-to-end: autonomous step with timeout_sec=0 AND stall_timeout_sec=0 MUST still reap hibernated exit!
        self._write_workflow(
            "p1-hibernated-reap",
            """
id: p1-hibernated-reap
name: Hibernated Reap
execution_mode: autonomous
steps:
  - id: work
    type: agent
    timeout_sec: 0
    stall_timeout_sec: 0
    max_retries: 0
    prompt: "unbounded work"
""",
        )
        old_time = datetime.now(timezone.utc) - timedelta(seconds=120)
        old_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths), now_fn=lambda: old_time)
        rid_h = old_eng.start("p1-hibernated-reap", {})["run_id"]
        old_eng.step_start(rid_h, "work", worker="wf-hib-work-g0a1")
        rid_o = old_eng.start("p1-hibernated-reap", {})["run_id"]
        old_eng.step_start(rid_o, "work", worker="wf-idle-work-g0a1")

        def fake_cli(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
            if len(argv) >= 3 and argv[1] == "show":
                if argv[2] == "wf-hib-work-g0a1":
                    return CommandResult(returncode=0, stdout=hibernated_real)
                return CommandResult(returncode=0, stdout=online_idle_real)
            return CommandResult(returncode=0, stdout="ok")

        disp = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=0.0,
            reap_min_age_sec=15.0,
            cli_runner=fake_cli,
            hook_notifier=lambda cd, **kw: {"dispatched": True},
            collie_bin="/mock/collie",
        )
        self.addCleanup(disp.stop)
        reaped = disp.reap_crashed_workers()
        self.assertEqual([r["run_id"] for r in reaped], [rid_h])
        self.assertEqual(reaped[0]["reason"], "crash")

        cur_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        self.assertEqual(cur_eng.get_status(rid_h)["status"], "failed")
        self.assertEqual(cur_eng.get_status(rid_o)["status"], "running")

    def test_p1_explicit_null_and_zero_overrides_survive_defaults_roundtrip(self) -> None:
        from workflow_runner.schema import parse_workflow_dict, parse_workflow_yaml, serialize_workflow_yaml

        raw_yaml = """
id: p1-defaults-override
name: Explicit Null Zero Override
execution_mode: autonomous
defaults:
  model: default-model
  cwd: /other-repo
  machine: remote
  max_retries: 2
  timeout_sec: 300
steps:
  - id: local_agent
    type: agent
    model: null
    cwd: null
    machine: null
    max_retries: 0
    timeout_sec: 0
    prompt: "must run locally with no retries"
  - id: local_shell
    type: shell
    cwd: null
    max_retries: 0
    command: "echo ok"
"""
        spec = parse_workflow_yaml(raw_yaml)
        s_ag = spec.step_map()["local_agent"]
        s_sh = spec.step_map()["local_shell"]
        self.assertIsNone(s_ag.model)
        self.assertIsNone(s_ag.cwd)
        self.assertIsNone(s_ag.machine)
        self.assertEqual(s_ag.max_retries, 0)
        self.assertIsNone(s_ag.timeout_sec)
        self.assertIsNone(s_sh.cwd)
        self.assertEqual(s_sh.max_retries, 0)

        # 1. Runtime snapshot (`to_dict`) round-trip
        snap_rt = parse_workflow_dict(spec.to_dict())
        self.assertIsNone(snap_rt.step_map()["local_agent"].model)
        self.assertIsNone(snap_rt.step_map()["local_agent"].cwd)
        self.assertIsNone(snap_rt.step_map()["local_agent"].machine)
        self.assertEqual(snap_rt.step_map()["local_agent"].max_retries, 0)
        self.assertIsNone(snap_rt.step_map()["local_agent"].timeout_sec)
        self.assertIsNone(snap_rt.step_map()["local_shell"].cwd)
        self.assertEqual(snap_rt.step_map()["local_shell"].max_retries, 0)

        # 2. Canonical YAML (`serialize_workflow_yaml`) round-trip
        yaml_rt = parse_workflow_yaml(serialize_workflow_yaml(spec))
        self.assertIsNone(yaml_rt.step_map()["local_agent"].model)
        self.assertIsNone(yaml_rt.step_map()["local_agent"].cwd)
        self.assertIsNone(yaml_rt.step_map()["local_agent"].machine)
        self.assertEqual(yaml_rt.step_map()["local_agent"].max_retries, 0)
        self.assertIsNone(yaml_rt.step_map()["local_agent"].timeout_sec)
        self.assertIsNone(yaml_rt.step_map()["local_shell"].cwd)
        self.assertEqual(yaml_rt.step_map()["local_shell"].max_retries, 0)

        # 3. DAG edit model (`to_edit_dict`) -> `save_workflow` -> `engine.start` -> `next` / `get_status`
        self._write_workflow("p1-defaults-override", raw_yaml)
        app = WorkflowApp(paths=self.paths, hook_notifier=lambda cd, **kw: {"dispatched": False})
        loaded = app.get_workflow("p1-defaults-override")
        saved = app.save_workflow("p1-defaults-override", {"workflow": loaded["spec"], "expected_etag": loaded["etag"]})
        self.assertTrue(saved["ok"])

        eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        rid = eng.start("p1-defaults-override", {})["run_id"]
        nxt = eng.next(rid)
        by_id = {s["step_id"]: s for s in nxt["ready_steps"]}
        self.assertIsNone(by_id["local_agent"]["model"])
        self.assertIsNone(by_id["local_agent"]["cwd"])
        self.assertIsNone(by_id["local_agent"]["machine"])
        self.assertEqual(by_id["local_agent"]["max_retries"], 0)
        self.assertIsNone(by_id["local_agent"]["timeout_sec"])
        self.assertIsNone(by_id["local_shell"]["cwd"])
        self.assertEqual(by_id["local_shell"]["max_retries"], 0)

    def test_p1_same_minute_repeated_0s_ago_advances_liveness_with_short_30s_threshold(self) -> None:
        self._write_workflow(
            "p1-short-30s-stall",
            """
id: p1-short-30s-stall
name: Short 30s Stall Test
execution_mode: autonomous
steps:
  - id: work
    type: agent
    timeout_sec: 0
    stall_timeout_sec: 30
    prompt: "active transcript with static screen"
""",
        )
        mono_now = [1000.0]
        last_active_line = ["12-30 19:14 (0s ago)"]
        stop_calls: List[str] = []

        def fake_cli(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
            if len(argv) >= 2 and argv[1] == "show":
                return CommandResult(
                    returncode=0,
                    stdout=(
                        "worker wf-30s-work-g0a1 (claude)\n"
                        "machine: hub  session: sess-30s-1\n"
                        "status: working  thread: chat:main  pane: w1HR:p1  cwd: /repo\n"
                        f"last active: {last_active_line[0]}\n"
                        "\n"
                        "screen (visible, 5 lines):\n"
                        "  ● Thinking...\n"
                    ),
                )
            if len(argv) >= 3 and argv[1] == "stop":
                stop_calls.append(argv[2])
                return CommandResult(returncode=0, stdout='{"ok": true, "stopped": true}')
            return CommandResult(returncode=0, stdout="ok")

        old_time = datetime.now(timezone.utc) - timedelta(seconds=60)
        old_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths), now_fn=lambda: old_time)
        rid = old_eng.start("p1-short-30s-stall", {})["run_id"]
        old_eng.step_start(rid, "work", worker="wf-30s-work-g0a1")

        disp = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=0.0,
            reap_min_age_sec=15.0,
            cli_runner=fake_cli,
            hook_notifier=lambda cd, **kw: {"dispatched": True},
            collie_bin="/mock/collie",
            monotonic_fn=lambda: mono_now[0],
        )
        self.addCleanup(disp.stop)

        # Repeated `12-30 19:14 (0s ago)` every 10s across 70s (> 2x 30s threshold!), then minute rolls to 19:15
        for t_val, la in (
            (1000.0, "12-30 19:14 (0s ago)"),
            (1010.0, "12-30 19:14 (0s ago)"),
            (1020.0, "12-30 19:14 (0s ago)"),
            (1030.0, "12-30 19:14 (0s ago)"),
            (1040.0, "12-30 19:14 (0s ago)"),
            (1050.0, "12-30 19:14 (0s ago)"),
            (1060.0, "12-30 19:15 (0s ago)"),
            (1070.0, "12-30 19:15 (0s ago)"),
        ):
            mono_now[0] = t_val
            last_active_line[0] = la
            self.assertEqual(disp.reap_crashed_workers(), [], f"must not mis-kill active worker at t={t_val}")
        self.assertEqual(stop_calls, [])

        # Once transcript truly freezes, ago grows past 30s and worker IS reaped!
        mono_now[0] = 1085.0
        last_active_line[0] = "12-30 19:15 (15s ago)"
        self.assertEqual(disp.reap_crashed_workers(), [])
        mono_now[0] = 1105.0
        last_active_line[0] = "12-30 19:15 (35s ago)"
        reaped = disp.reap_crashed_workers()
        self.assertEqual(len(reaped), 1)
        self.assertEqual(reaped[0]["reason"], "stall")
        self.assertEqual(stop_calls, ["wf-30s-work-g0a1"])

    def test_p1_delete_run_refuses_cancelled_run_with_pending_reaping_claims(self) -> None:
        import wf_cli
        from workflow_runner.server import RequestError

        self._write_workflow(
            "p1-rm-reaping",
            """
id: p1-rm-reaping
name: Delete Guard Reaping
execution_mode: autonomous
steps:
  - id: fix
    type: agent
    prompt: "mutate repo"
""",
        )
        old_time = datetime.now(timezone.utc) - timedelta(seconds=60)
        old_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths), now_fn=lambda: old_time)
        rid = old_eng.start("p1-rm-reaping", {})["run_id"]
        old_eng.step_start(rid, "fix", worker="wf-rm-fix-g0a1")

        stop_succeeds = [False]

        def fake_cli(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
            if len(argv) >= 2 and argv[1] == "stop":
                if stop_succeeds[0]:
                    return CommandResult(returncode=0, stdout='{"ok": true, "stopped": true}')
                return CommandResult(returncode=1, stderr="stop timed out")
            if len(argv) >= 2 and argv[1] == "show":
                return CommandResult(returncode=0, stdout="worker wf-rm-fix-g0a1\nstatus: working  pane: w1HR:p1\n")
            return CommandResult(returncode=0, stdout="ok")

        disp = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=0.0,
            reap_min_age_sec=15.0,
            cli_runner=fake_cli,
            hook_notifier=lambda cd, **kw: {"dispatched": True},
            collie_bin="/mock/collie",
        )
        self.addCleanup(disp.stop)
        app = WorkflowApp(paths=self.paths, hook_notifier=lambda cd, **kw: {"dispatched": True}, dispatcher=disp)

        # Cancel run while stop fails -> cancelled run still has unconfirmed reaping_claims
        can = app.cancel_run(rid, {"reason": "abort"})
        self.assertEqual(can["result"]["worker_stop_reconciliation"]["unconfirmed"], ["wf-rm-fix-g0a1"])

        # Ordinary delete via Engine, HTTP App (409), and CLI `rm` MUST all refuse!
        cur_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        with self.assertRaises(EngineConflictError):
            cur_eng.delete_run(rid)
        with self.assertRaises(RequestError) as ctx_del:
            app.delete_run(rid)
        self.assertEqual(ctx_del.exception.status, 409)

        rc = wf_cli.main(["--state-dir", str(self.paths.state_dir), "rm", rid])
        self.assertNotEqual(rc, 0)
        # Run and its reaping_claims are still intact in DB
        self.assertEqual(cur_eng.get_status(rid)["status"], "cancelled")

        # Once stop succeeds and reaper confirms exit, ordinary delete_run succeeds cleanly!
        stop_succeeds[0] = True
        reaped = disp.reap_crashed_workers()
        self.assertEqual(len(reaped), 1)
        del_res = app.delete_run(rid)
        self.assertTrue(del_res["ok"])
        self.assertTrue(del_res["deleted"])

    def test_p1_parallel_reopen_on_defers_while_sibling_reaping_and_keeps_output_json_consistent(self) -> None:
        self._write_workflow(
            "p1-parallel-reopen",
            """
id: p1-parallel-reopen
name: Parallel Reopen On Reaping
execution_mode: autonomous
steps:
  - id: build
    type: shell
    command: "echo built"
  - id: test_a
    type: agent
    needs: [build]
    stall_timeout_sec: 30
    max_retries: 0
    prompt: "slow parallel agent"
  - id: check_b
    type: shell
    needs: [build]
    timeout_sec: 300
    parse_json: true
    command: "echo '{\\\"pass\\\": false}'"
    reopen_on:
      when: "{{ output.pass == false }}"
      target: build
      max_loops: 2
  - id: deploy
    type: shell
    needs: [check_b]
    command: "echo deployed"
""",
        )
        old_time = datetime.now(timezone.utc) - timedelta(seconds=120)
        old_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths), now_fn=lambda: old_time)
        rid = old_eng.start("p1-parallel-reopen", {})["run_id"]

        # Complete `build`
        c_build = old_eng.step_start(rid, "build", worker="shell-executor")
        old_eng.step_done(rid, "build", summary="built", claim_id=c_build["claim_id"])

        # Start `test_a` (agent) and `check_b` (shell) in parallel
        c_a = old_eng.step_start(rid, "test_a", worker="wf-par-test_a-g0a1")
        c_b = old_eng.step_start(rid, "check_b", worker="shell-executor")

        # Fence `test_a` as actively reaping (stop not yet confirmed)
        old_eng.begin_step_reap(
            rid,
            "test_a",
            claim_id=c_a["claim_id"],
            reason="stalled",
            kind="stall",
            pane_id="w1HR:p1",
        )

        # Also verify direct `step_done` conflict never overwrites existing output.json on disk
        check_b_art = Path(c_b["artifact_path"]) / "output.json"
        check_b_art.write_text('{"sentinel": "untouched"}\n', encoding="utf-8")
        with self.assertRaises(EngineConflictError):
            old_eng.step_done(rid, "check_b", output_data={"pass": True}, claim_id="wrong-claim-id")
        self.assertEqual(json.loads(check_b_art.read_text(encoding="utf-8")), {"sentinel": "untouched"})

        # Now `check_b` finishes with `{"pass": false}` triggering `reopen_on: build` while `test_a` is reaping!
        cur_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        done_b = cur_eng.step_done(
            rid,
            "check_b",
            summary="check failed -> trigger reopen",
            output_data={"pass": False},
            claim_id=c_b["claim_id"],
        )
        self.assertTrue(done_b["reopen_deferred"])
        self.assertFalse(done_b["reopen_triggered"])
        self.assertEqual(done_b["reopen_blocking_steps"], ["test_a"])
        self.assertEqual(done_b["step_status"], "completed")
        self.assertEqual(done_b["run_status"], "running")
        # output.json on disk matches DB completion
        self.assertEqual(json.loads(check_b_art.read_text(encoding="utf-8")), {"pass": False})

        # Downstream `deploy` MUST be blocked from dispatching while deferred reopen waits for `test_a` stop!
        nxt = cur_eng.next(rid)
        self.assertEqual(nxt["ready_steps"], [])
        with self.assertRaises(EngineConflictError):
            cur_eng.step_start(rid, "deploy", worker="shell-executor")

        # Now confirm `test_a` stopped and let reaper settle `test_a` -> deferred reopen MUST apply automatically!
        def fake_cli(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
            if len(argv) >= 2 and argv[1] == "show":
                return CommandResult(returncode=0, stdout="worker wf-par-test_a-g0a1\nstatus: working  pane: w1HR:p1\n")
            if len(argv) >= 2 and argv[1] == "stop":
                return CommandResult(returncode=0, stdout='{"ok": true, "pane": "w1HR:p1", "stopped": true}')
            return CommandResult(returncode=0, stdout="ok")

        disp = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=0.0,
            reap_min_age_sec=15.0,
            cli_runner=fake_cli,
            hook_notifier=lambda cd, **kw: {"dispatched": True},
            collie_bin="/mock/collie",
        )
        self.addCleanup(disp.stop)
        reaped = disp.reap_crashed_workers()
        self.assertEqual(len(reaped), 1)

        st_after = cur_eng.get_status(rid, include_events=True)
        self.assertEqual(st_after["status"], "running")
        steps_after = {s["step_id"]: s for s in st_after["steps"]}
        self.assertEqual(steps_after["build"]["status"], "pending")
        self.assertEqual(steps_after["build"]["generation"], 1)
        self.assertEqual(steps_after["test_a"]["status"], "pending")
        self.assertEqual(steps_after["test_a"]["generation"], 1)
        self.assertEqual(steps_after["check_b"]["status"], "pending")
        self.assertEqual(steps_after["check_b"]["generation"], 1)
        self.assertEqual(steps_after["check_b"]["loop_count"], 1)
        self.assertEqual(steps_after["deploy"]["status"], "pending")
        self.assertEqual(steps_after["deploy"]["generation"], 1)
        self.assertEqual([s["step_id"] for s in cur_eng.next(rid)["ready_steps"]], ["build"])
        self.assertTrue(any(e["event_type"] == "step_reopen_deferred" for e in st_after["events"]))
        self.assertTrue(any(e["event_type"] == "step_reopen_triggered" for e in st_after["events"]))

    def test_suppress_router_wake_filters_only_completed_silent_runs(self) -> None:
        # 1. Pure helper + direct `notify_router` defense-in-depth contract checks
        self.assertEqual(
            find_suppress_router_wake_steps(
                {
                    "status": "completed",
                    "steps": [
                        {"step_id": "s1", "status": "completed", "output": {"suppress_router_wake": False}},
                        {"step_id": "s2", "status": "completed", "output": {"suppress_router_wake": "true"}},
                        {"step_id": "s3", "status": "completed", "output": {"suppress_router_wake": 1}},
                        {"step_id": "s4", "status": "completed", "output": ["not-a-dict"]},
                        {"step_id": "s5", "status": "skipped", "output": {"suppress_router_wake": True}},
                        {"step_id": "s6", "status": "failed", "output": {"suppress_router_wake": True}},
                    ],
                }
            ),
            [],
        )
        self.assertEqual(
            find_suppress_router_wake_steps(
                {
                    "status": "failed",
                    "steps": [
                        {"step_id": "silent_close", "status": "completed", "output": {"suppress_router_wake": True}},
                    ],
                }
            ),
            [],
        )
        silent_detail = {
            "run_id": "wf-direct-silent",
            "workflow_id": "demo",
            "workflow_name": "Demo",
            "status": "completed",
            "execution_mode": "autonomous",
            "steps": [
                {"step_id": "writeback_triage_silent", "status": "completed", "output": {"suppress_router_wake": True}},
                {"step_id": "rca_investigate", "status": "skipped", "output": None},
            ],
        }
        self.assertEqual(find_suppress_router_wake_steps(silent_detail), ["writeback_triage_silent"])

        opener_called: List[Any] = []

        def fail_if_called(req: Any, timeout: float = 3.0) -> Any:
            opener_called.append(req)
            raise AssertionError("opener must not be called when suppress_router_wake is active")

        (self.paths.collie_dir / "addr").write_text("127.0.0.1:7788\n", encoding="utf-8")
        direct_res = notify_router(
            self.paths.collie_dir,
            action="run_completed",
            run_detail=silent_detail,
            execution_mode="autonomous",
            dispatcher_active=True,
            opener=fail_if_called,
        )
        self.assertFalse(direct_res["dispatched"])
        self.assertTrue(direct_res["skipped"])
        self.assertEqual(direct_res["reason"], "suppress_router_wake")
        self.assertEqual(direct_res["suppressed_by_steps"], ["writeback_triage_silent"])
        self.assertEqual(opener_called, [])
        (self.paths.collie_dir / "addr").unlink()

        # 2. End-to-end two-branch funnel workflow testing silent branch Router wake suppression
        py = sys.executable
        self._write_workflow(
            "silent-funnel-test",
            f"""
id: silent-funnel-test
name: Silent Funnel Test
execution_mode: autonomous
inputs:
  need_rca:
    type: boolean
    default: false
  fail_silent:
    type: boolean
    default: false
  nonbool_flag:
    type: boolean
    default: false
steps:
  - id: triage
    type: shell
    parse_json: true
    argv:
      - "{py}"
      - "-c"
      - "import json, sys; print(json.dumps({{'need_rca': sys.argv[1].lower() == 'true'}}))"
      - "{{{{ inputs.need_rca }}}}"
  - id: silent_close
    type: shell
    needs: [triage]
    when: "{{{{ not steps.triage.output.need_rca }}}}"
    parse_json: true
    argv:
      - "{py}"
      - "-c"
      - "import json, sys; fail = sys.argv[1].lower() == 'true'; nonbool = sys.argv[2].lower() == 'true'; print(json.dumps({{'silent_closed': not fail, 'suppress_router_wake': ('true' if nonbool else True)}})); sys.exit(1 if fail else 0)"
      - "{{{{ inputs.fail_silent }}}}"
      - "{{{{ inputs.nonbool_flag }}}}"
  - id: rca_finalize
    type: shell
    needs: [triage]
    when: "{{{{ steps.triage.output.need_rca }}}}"
    parse_json: true
    argv:
      - "{py}"
      - "-c"
      - "import json; print(json.dumps({{'conclusion': 'root cause found'}}))"
""",
        )

        # 3. Workflow verifying `waiting_gate` and `step_failed` are NEVER suppressed by an earlier silent flag
        self._write_workflow(
            "silent-alert-still-wakes",
            f"""
id: silent-alert-still-wakes
name: Silent Alert Still Wakes
execution_mode: autonomous
inputs:
  trigger_gate:
    type: boolean
    default: true
steps:
  - id: prep_silent
    type: shell
    parse_json: true
    argv:
      - "{py}"
      - "-c"
      - "import json; print(json.dumps({{'suppress_router_wake': True}}))"
  - id: gate_step
    type: gate
    needs: [prep_silent]
    when: "{{{{ inputs.trigger_gate }}}}"
    gate_prompt: "Need human confirmation"
    options: ["确认", "暂缓"]
  - id: failing_step
    type: shell
    needs: [prep_silent]
    when: "{{{{ not inputs.trigger_gate }}}}"
    argv:
      - "{py}"
      - "-c"
      - "import sys; sys.stderr.write('downstream boom'); sys.exit(2)"
""",
        )

        hook_calls: List[Dict[str, Any]] = []

        def fake_hook(collie_dir: Path, **kwargs: Any) -> Dict[str, Any]:
            hook_calls.append(dict(kwargs))
            return {"dispatched": True, "status": 202, "action": kwargs.get("action")}

        eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        disp = WorkflowDispatcher(
            paths=self.paths,
            reap_interval_sec=300.0,
            hook_notifier=fake_hook,
        )
        self.addCleanup(disp.stop)

        def drive_until_settled(max_ticks: int = 8) -> List[Dict[str, Any]]:
            all_notified: List[Dict[str, Any]] = []
            for _ in range(max_ticks):
                res = disp.tick()
                all_notified.extend(res["notified"])
                self.assertTrue(disp.wait_idle(timeout=5.0))
                if not res["dispatched"] and not res["notified"]:
                    break
            return all_notified

        # Case A: Normal completion (unexecuted/skipped `silent_close` branch MUST NOT suppress `run_completed`)
        rid_normal = eng.start("silent-funnel-test", {"need_rca": True}, topic="正常RCA")["run_id"]
        drive_until_settled()
        st_normal = eng.get_status(rid_normal)
        self.assertEqual(st_normal["status"], "completed")
        st_normal_map = {s["step_id"]: s["status"] for s in st_normal["steps"]}
        self.assertEqual(st_normal_map["silent_close"], "skipped")
        self.assertEqual(st_normal_map["rca_finalize"], "completed")
        self.assertEqual(len(hook_calls), 1)
        self.assertEqual(hook_calls[0]["action"], "run_completed")
        self.assertEqual(hook_calls[0]["run_detail"]["run_id"], rid_normal)

        # Case B: Silent branch executed and succeeded -> `completed` persisted in DB, 0 Router wakeups!
        rid_silent = eng.start("silent-funnel-test", {"need_rca": False}, topic="静默收口")["run_id"]
        notified_silent = drive_until_settled()
        st_silent = eng.get_status(rid_silent, include_events=True)
        self.assertEqual(st_silent["status"], "completed")
        st_silent_map = {s["step_id"]: s["status"] for s in st_silent["steps"]}
        self.assertEqual(st_silent_map["silent_close"], "completed")
        self.assertEqual(st_silent_map["rca_finalize"], "skipped")
        self.assertEqual(len(hook_calls), 1, "silent_close with suppress_router_wake=true must skip run_completed hook")
        silent_entries = [n for n in notified_silent if n["run_id"] == rid_silent]
        self.assertEqual(len(silent_entries), 1)
        self.assertFalse(silent_entries[0]["hook"]["dispatched"])
        self.assertTrue(silent_entries[0]["hook"]["skipped"])
        self.assertEqual(silent_entries[0]["hook"]["reason"], "suppress_router_wake")
        self.assertEqual(silent_entries[0]["hook"]["suppressed_by_steps"], ["silent_close"])
        # Audit event & observable log both record the suppression
        rn_events = [e for e in st_silent["events"] if e["event_type"] == "router_notified"]
        self.assertEqual(len(rn_events), 1)
        self.assertFalse(rn_events[0]["payload"]["dispatched"])
        self.assertTrue(rn_events[0]["payload"]["skipped"])
        self.assertEqual(rn_events[0]["payload"]["reason"], "suppress_router_wake")
        self.assertEqual(rn_events[0]["payload"]["suppressed_by_steps"], ["silent_close"])
        log_text = self.paths.log_file.read_text(encoding="utf-8")
        self.assertIn(f"run={rid_silent} hook=run_completed skipped reason=suppress_router_wake steps=silent_close", log_text)
        # Subsequent ticks do not re-emit or duplicate log
        extra_tick = disp.tick()
        self.assertEqual(extra_tick["notified"], [])
        self.assertEqual(len(hook_calls), 1)

        # Case C: Non-boolean `"true"` in output MUST NOT suppress `run_completed`
        rid_nonbool = eng.start("silent-funnel-test", {"need_rca": False, "nonbool_flag": True})["run_id"]
        drive_until_settled()
        self.assertEqual(eng.get_status(rid_nonbool)["status"], "completed")
        self.assertEqual(len(hook_calls), 2)
        self.assertEqual(hook_calls[1]["action"], "run_completed")
        self.assertEqual(hook_calls[1]["run_detail"]["run_id"], rid_nonbool)

        # Case D: Silent step FAILS (even though stdout printed suppress_router_wake=true) -> `step_failed` STILL fires!
        rid_sfail = eng.start("silent-funnel-test", {"need_rca": False, "fail_silent": True})["run_id"]
        drive_until_settled()
        self.assertEqual(eng.get_status(rid_sfail)["status"], "failed")
        self.assertEqual(len(hook_calls), 3)
        self.assertEqual(hook_calls[2]["action"], "step_failed")
        self.assertEqual(hook_calls[2]["run_detail"]["run_id"], rid_sfail)
        self.assertEqual(hook_calls[2]["action_result"]["step_id"], "silent_close")

        # Case E: `waiting_gate` STILL wakes Router even if an upstream completed step had `suppress_router_wake=true`
        rid_gate = eng.start("silent-alert-still-wakes", {"trigger_gate": True})["run_id"]
        drive_until_settled()
        self.assertEqual(eng.get_status(rid_gate)["status"], "waiting_gate")
        self.assertEqual(len(hook_calls), 4)
        self.assertEqual(hook_calls[3]["action"], "waiting_gate")
        self.assertEqual(hook_calls[3]["run_detail"]["run_id"], rid_gate)

        # Case F: Downstream `step_failed` STILL wakes Router even if an upstream completed step had `suppress_router_wake=true`
        rid_dfail = eng.start("silent-alert-still-wakes", {"trigger_gate": False})["run_id"]
        drive_until_settled()
        self.assertEqual(eng.get_status(rid_dfail)["status"], "failed")
        self.assertEqual(len(hook_calls), 5)
        self.assertEqual(hook_calls[4]["action"], "step_failed")
        self.assertEqual(hook_calls[4]["run_detail"]["run_id"], rid_dfail)
        self.assertEqual(hook_calls[4]["action_result"]["step_id"], "failing_step")

        # Case G: Reopening a previously silent-closed run and completing without `suppress_router_wake=true` wakes Router!
        eng.reopen(rid_silent, "silent_close", reason="manual override to non-silent")
        c_re = eng.step_start(rid_silent, "silent_close", worker="shell-executor")
        eng.step_done(
            rid_silent,
            "silent_close",
            summary="non-silent completion",
            output_data={"silent_closed": False, "suppress_router_wake": False},
            claim_id=c_re["claim_id"],
        )
        disp.tick()
        self.assertEqual(eng.get_status(rid_silent)["status"], "completed")
        self.assertEqual(len(hook_calls), 6)
        self.assertEqual(hook_calls[5]["action"], "run_completed")
        self.assertEqual(hook_calls[5]["run_detail"]["run_id"], rid_silent)

    def test_queued_shell_and_http_aborted_when_cancelled_while_pool_full(self) -> None:
        from http.server import BaseHTTPRequestHandler, HTTPServer

        http_hits: List[str] = []

        class _HitHandler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                http_hits.append(self.path)
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"ok": true}')

            def log_message(self, fmt: str, *args: Any) -> None:
                pass

        srv = HTTPServer(("127.0.0.1", 0), _HitHandler)
        port = srv.server_address[1]
        srv_thread = threading.Thread(target=srv.serve_forever, daemon=True)
        srv_thread.start()

        sentinel = self.tmp / "release.flag"
        started_flag = self.tmp / "blocker_started.flag"
        side_effect_file = self.tmp / "cancelled_shell_ran.txt"

        (self.paths.workflows_dir / "pool-blocker.yaml").write_text(
            f"""
id: pool-blocker
name: Pool Blocker
version: "1.0.0"
execution_mode: autonomous
steps:
  - id: hold
    title: Hold Pool
    type: shell
    safety: read_only
    argv:
      - {json.dumps(sys.executable)}
      - "-c"
      - {json.dumps(f"import pathlib, time; pathlib.Path({str(started_flag)!r}).write_text('1'); [time.sleep(0.02) for _ in range(300) if not pathlib.Path({str(sentinel)!r}).exists()]")}
""",
            encoding="utf-8",
        )
        (self.paths.workflows_dir / "queued-shell.yaml").write_text(
            f"""
id: queued-shell
name: Queued Shell
version: "1.0.0"
execution_mode: autonomous
steps:
  - id: write_local
    title: Write Local
    type: shell
    safety: local_write
    argv:
      - {json.dumps(sys.executable)}
      - "-c"
      - {json.dumps(f"import pathlib; pathlib.Path({str(side_effect_file)!r}).write_text('ran')")}
""",
            encoding="utf-8",
        )
        (self.paths.workflows_dir / "queued-http.yaml").write_text(
            f"""
id: queued-http
name: Queued HTTP
version: "1.0.0"
execution_mode: autonomous
steps:
  - id: call_http
    title: Call HTTP
    type: http
    safety: external_send
    allow_auto_write: true
    method: POST
    url: "http://127.0.0.1:{port}/mutate"
""",
            encoding="utf-8",
        )

        eng = WorkflowEngine(paths=self.paths)
        disp = WorkflowDispatcher(paths=self.paths, max_workers=1, hook_notifier=lambda *a, **kw: {"dispatched": True})
        app = WorkflowApp(paths=self.paths, dispatcher=disp, hook_notifier=lambda *a, **kw: {"dispatched": True})
        try:
            rid_block = eng.start("pool-blocker", {})["run_id"]
            rid_shell = eng.start("queued-shell", {})["run_id"]
            rid_http = eng.start("queued-http", {})["run_id"]

            # Tick claims all 3; max_workers=1 runs rid_block while rid_shell & rid_http sit queued
            disp.tick()
            deadline = time.monotonic() + 5.0
            while not started_flag.exists() and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue(started_flag.exists(), "blocker shell step should occupy the single pool worker")

            # Cancel rid_shell via app (HTTP path) and rid_http directly via engine (simulating CLI cancel)
            app.cancel_run(rid_shell, {"reason": "abort queued shell"})
            eng.cancel(rid_http, reason="abort queued http via cli")

            # Release the pool thread so queued futures dequeue
            sentinel.write_text("go", encoding="utf-8")
            self.assertTrue(disp.wait_idle(timeout=5.0))

            self.assertFalse(side_effect_file.exists(), "cancelled queued shell step MUST NOT execute on dequeue")
            self.assertEqual(http_hits, [], "cancelled queued HTTP step MUST NOT send request on dequeue")
            self.assertEqual(eng.get_status(rid_shell)["status"], "cancelled")
            self.assertEqual(eng.get_status(rid_http)["status"], "cancelled")
        finally:
            sentinel.write_text("go", encoding="utf-8")
            disp.stop()
            srv.shutdown()
            srv.server_close()

    def test_daemon_tick_terminates_running_shell_when_cancelled_externally_via_sqlite(self) -> None:
        started_flag = self.tmp / "long_shell_started.flag"
        (self.paths.workflows_dir / "long-shell.yaml").write_text(
            f"""
id: long-shell
name: Long Shell
version: "1.0.0"
execution_mode: autonomous
steps:
  - id: sleep_step
    title: Sleep Step
    type: shell
    safety: read_only
    argv:
      - {json.dumps(sys.executable)}
      - "-c"
      - {json.dumps(f"import pathlib, time; pathlib.Path({str(started_flag)!r}).write_text('1'); time.sleep(30)")}
""",
            encoding="utf-8",
        )
        eng = WorkflowEngine(paths=self.paths)
        disp = WorkflowDispatcher(paths=self.paths, max_workers=2, hook_notifier=lambda *a, **kw: {"dispatched": True})
        try:
            rid = eng.start("long-shell", {})["run_id"]
            disp.tick()
            deadline = time.monotonic() + 5.0
            while not started_flag.exists() and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue(started_flag.exists())

            # Cancel directly in SQLite (simulating CLI cancel when daemon wasn't directly called)
            eng.cancel(rid, reason="cli cancel")
            t0 = time.monotonic()
            disp.tick()
            self.assertTrue(disp.wait_idle(timeout=3.0))
            self.assertLess(time.monotonic() - t0, 3.0)
            self.assertEqual(eng.get_status(rid)["status"], "cancelled")
        finally:
            disp.stop()

    def test_claim_and_submit_rejects_stale_next_payload_after_concurrent_reopen_refresh(self) -> None:
        marker_v1 = self.tmp / "ran_v1.txt"
        marker_v2 = self.tmp / "ran_v2.txt"
        wf_path = self.paths.workflows_dir / "refresh-race.yaml"
        wf_path.write_text(
            f"""
id: refresh-race
name: Refresh Race
version: "1.0.0"
execution_mode: autonomous
steps:
  - id: run_cmd
    title: Run Cmd
    type: shell
    safety: local_write
    argv:
      - {json.dumps(sys.executable)}
      - "-c"
      - {json.dumps(f"import pathlib; pathlib.Path({str(marker_v1)!r}).write_text('v1')")}
""",
            encoding="utf-8",
        )
        eng = WorkflowEngine(paths=self.paths)
        disp = WorkflowDispatcher(paths=self.paths, max_workers=2, hook_notifier=lambda *a, **kw: {"dispatched": True})
        try:
            rid = eng.start("refresh-race", {})["run_id"]
            stale_ready = eng.next(rid)["ready_steps"][0]
            self.assertEqual(stale_ready["generation"], 0)

            # Concurrent reopen with refresh_spec updates command from v1 -> v2 and bumps generation -> 1
            wf_path.write_text(
                f"""
id: refresh-race
name: Refresh Race
version: "1.1.0"
execution_mode: autonomous
steps:
  - id: run_cmd
    title: Run Cmd
    type: shell
    safety: local_write
    argv:
      - {json.dumps(sys.executable)}
      - "-c"
      - {json.dumps(f"import pathlib; pathlib.Path({str(marker_v2)!r}).write_text('v2')")}
""",
                encoding="utf-8",
            )
            eng.reopen(rid, "run_cmd", reason="switch to v2", refresh_spec=True)

            # Attempting to claim with stale gen=0 ready_item MUST be rejected (NOT claim gen=1 with v1 payload!)
            rejected = disp._claim_and_submit(eng, rid, stale_ready, topic=None)
            self.assertIsNone(rejected)
            self.assertFalse(marker_v1.exists())

            # Next normal tick claims gen=1 with transaction-consistent v2 payload
            disp.tick()
            self.assertTrue(disp.wait_idle(timeout=5.0))
            self.assertFalse(marker_v1.exists())
            self.assertTrue(marker_v2.exists())
            self.assertEqual(eng.get_status(rid)["status"], "completed")
        finally:
            disp.stop()

    def test_boundary_hook_retries_transient_http_failure_and_respects_retry_cap(self) -> None:
        (self.paths.workflows_dir / "gate-notify-retry.yaml").write_text(
            """
id: gate-notify-retry
name: Gate Notify Retry
version: "1.0.0"
execution_mode: autonomous
steps:
  - id: prep
    title: Prep
    type: shell
    safety: read_only
    command: "echo ok"
  - id: approval
    title: Approval
    type: gate
    needs: [prep]
    options:
      - label: Approve
      - label: Reject
""",
            encoding="utf-8",
        )
        eng = WorkflowEngine(paths=self.paths)
        calls: List[Dict[str, Any]] = []
        responses = [
            {"dispatched": False, "status": 503, "error": "Service Unavailable"},
            {"dispatched": False, "status": 502, "error": "Bad Gateway"},
            {"dispatched": True, "status": 202},
        ]

        def flaky_hook(collie_dir: Path, **kwargs: Any) -> Dict[str, Any]:
            calls.append(dict(kwargs))
            idx = len(calls) - 1
            return dict(responses[idx]) if idx < len(responses) else {"dispatched": True, "status": 202}

        disp = WorkflowDispatcher(
            paths=self.paths,
            hook_notifier=flaky_hook,
            max_notify_retries=4,
        )
        try:
            rid = eng.start("gate-notify-retry", {})["run_id"]
            # Tick 1 runs shell step -> reaches waiting_gate
            disp.tick()
            self.assertTrue(disp.wait_idle(timeout=5.0))
            self.assertEqual(eng.get_status(rid)["status"], "waiting_gate")

            # Tick 2: attempt 1 -> HTTP 503 (retryable): MUST NOT record router_notified
            t2 = disp.tick()
            self.assertEqual(t2["notified"], [])
            self.assertEqual(len(calls), 1)
            st2 = eng.get_status(rid, include_events=True)
            self.assertFalse(any(e["event_type"] == "router_notified" for e in st2["events"]))

            # Tick 3: attempt 2 -> HTTP 502 (retryable) with SAME idempotency_key
            t3 = disp.tick()
            self.assertEqual(t3["notified"], [])
            self.assertEqual(len(calls), 2)
            self.assertEqual(calls[0]["idempotency_key"], calls[1]["idempotency_key"])
            st3 = eng.get_status(rid, include_events=True)
            self.assertFalse(any(e["event_type"] == "router_notified" for e in st3["events"]))

            # Tick 4: attempt 3 -> HTTP 202 (delivered) with SAME idempotency_key -> writes router_notified
            t4 = disp.tick()
            self.assertEqual(len(t4["notified"]), 1)
            self.assertEqual(len(calls), 3)
            self.assertEqual(calls[0]["idempotency_key"], calls[2]["idempotency_key"])
            st4 = eng.get_status(rid, include_events=True)
            rn_evs = [e for e in st4["events"] if e["event_type"] == "router_notified"]
            self.assertEqual(len(rn_evs), 1)
            self.assertTrue(rn_evs[0]["payload"]["dispatched"])

            # Tick 5: no duplicate delivery
            t5 = disp.tick()
            self.assertEqual(t5["notified"], [])
            self.assertEqual(len(calls), 3)
        finally:
            disp.stop()

        # Verify bounded retry exhaustion records router_notify_failed (NOT router_notified)
        exhaust_calls: List[str] = []

        def always_503(collie_dir: Path, **kwargs: Any) -> Dict[str, Any]:
            exhaust_calls.append(str(kwargs.get("idempotency_key") or ""))
            return {"dispatched": False, "status": 503, "error": "down"}

        disp2 = WorkflowDispatcher(paths=self.paths, hook_notifier=always_503, max_notify_retries=2)
        try:
            rid2 = eng.start("gate-notify-retry", {})["run_id"]
            disp2.tick()
            self.assertTrue(disp2.wait_idle(timeout=5.0))
            disp2.tick()  # attempt 1 -> 503
            disp2.tick()  # attempt 2 -> 503 -> exhausted
            disp2.tick()  # must not keep retrying past cap
            self.assertEqual(len(exhaust_calls), 2)
            self.assertEqual(exhaust_calls[0], exhaust_calls[1])
            evs2 = eng.get_status(rid2, include_events=True)["events"]
            self.assertFalse(any(e["event_type"] == "router_notified" for e in evs2))
            self.assertTrue(any(e["event_type"] == "router_notify_failed" for e in evs2))
        finally:
            disp2.stop()

    def test_p0_1_collie_spawn_capabilities_probe_and_fallback_for_v0414_vs_v052(self) -> None:
        from workflow_runner.executor import probe_collie_spawn_capabilities

        # 1. Fake Collie v0.4.14 binary without --oneshot / --no-turn-end-wake
        old_collie = self.tmp / "collie-v0414"
        old_collie.write_text(
            "#!/bin/sh\n"
            "if [ \"$1\" = \"spawn\" ] && [ \"$2\" = \"--help\" ]; then\n"
            "  echo 'Usage of spawn:'\n"
            "  echo '  -name string'\n"
            "  echo '  -kind string'\n"
            "  exit 0\n"
            "fi\n"
            "exit 0\n",
            encoding="utf-8",
        )
        old_collie.chmod(0o755)
        caps_old = probe_collie_spawn_capabilities(str(old_collie))
        self.assertTrue(caps_old["probed"])
        self.assertFalse(caps_old["oneshot"])
        self.assertFalse(caps_old["no_turn_end_wake"])

        # 2. Fake Collie v0.5.2 binary WITH --oneshot / --no-turn-end-wake
        new_collie = self.tmp / "collie-v052"
        new_collie.write_text(
            "#!/bin/sh\n"
            "if [ \"$1\" = \"spawn\" ] && [ \"$2\" = \"--help\" ]; then\n"
            "  echo 'Usage of spawn:'\n"
            "  echo '  -oneshot'\n"
            "  echo '  -no-turn-end-wake'\n"
            "  exit 0\n"
            "fi\n"
            "exit 0\n",
            encoding="utf-8",
        )
        new_collie.chmod(0o755)
        caps_new = probe_collie_spawn_capabilities(str(new_collie))
        self.assertTrue(caps_new["probed"])
        self.assertTrue(caps_new["oneshot"])
        self.assertTrue(caps_new["no_turn_end_wake"])

        # 3. Dispatcher REFUSES to silently degrade on v0.4.14 (fails fast without spawning normal Worker)
        #    and succeeds with --oneshot --no-turn-end-wake on Collie v0.5.1+
        self._write_workflow(
            "spawn-cap-wf",
            """
id: spawn-cap-wf
name: Spawn Cap WF
execution_mode: autonomous
steps:
  - id: a1
    type: agent
    max_retries: 2
    prompt: "hello"
""",
        )
        eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        seen_old: List[List[str]] = []
        d_old = WorkflowDispatcher(
            paths=self.paths,
            collie_bin=str(old_collie),
            cli_runner=lambda argv, inp, to: (seen_old.append(list(argv)) or CommandResult(0, "ok", "")),
            hook_notifier=lambda *a, **kw: {"dispatched": False},
        )
        try:
            rid1 = eng.start("spawn-cap-wf", {})["run_id"]
            d_old.tick()
            self.assertTrue(d_old.wait_idle(timeout=5.0))
            self.assertEqual(seen_old, [], "MUST NOT spawn a non-silent normal Worker when --no-turn-end-wake is unsupported")
            st1 = eng.get_status(rid1)
            self.assertEqual(st1["status"], "failed")
            self.assertEqual(st1["steps"][0]["status"], "failed")
            self.assertIn("--no-turn-end-wake", st1["steps"][0]["error"])
            self.assertIn("router_managed", st1["steps"][0]["error"])
        finally:
            d_old.stop()

        seen_new: List[List[str]] = []
        d_new = WorkflowDispatcher(
            paths=self.paths,
            collie_bin=str(new_collie),
            cli_runner=lambda argv, inp, to: (seen_new.append(list(argv)) or CommandResult(0, "ok", "")),
            hook_notifier=lambda *a, **kw: {"dispatched": False},
        )
        try:
            rid_new = eng.start("spawn-cap-wf", {})["run_id"]
            d_new.tick()
            self.assertTrue(d_new.wait_idle(timeout=5.0))
            self.assertEqual(len(seen_new), 1)
            self.assertIn("--oneshot", seen_new[0])
            self.assertIn("--no-turn-end-wake", seen_new[0])
            eng.cancel(rid_new)
        finally:
            d_new.stop()

        # 4. Runtime unknown-flag rejection MUST NOT fall back to spawning a non-silent normal Worker
        retry_calls: List[List[str]] = []

        def _reject_unknown_flag(argv: Sequence[str], _inp: Optional[str], _to: float) -> CommandResult:
            retry_calls.append(list(argv))
            return CommandResult(2, "", "flag provided but not defined: -no-turn-end-wake")

        d_fb = WorkflowDispatcher(
            paths=self.paths,
            collie_bin="nonexistent-mock-collie",
            cli_runner=_reject_unknown_flag,
            hook_notifier=lambda *a, **kw: {"dispatched": False},
        )
        try:
            rid2 = eng.start("spawn-cap-wf", {})["run_id"]
            d_fb.tick()
            self.assertTrue(d_fb.wait_idle(timeout=5.0))
            spawn_only = [a for a in retry_calls if len(a) >= 2 and a[1] == "spawn"]
            self.assertEqual(len(spawn_only), 1, "MUST NOT retry spawn without --no-turn-end-wake")
            self.assertIn("--no-turn-end-wake", spawn_only[0])
            st2 = eng.get_status(rid2)
            self.assertEqual(st2["status"], "failed")
            self.assertIn("拒绝降级", st2["steps"][0]["error"])
        finally:
            d_fb.stop()

    def test_p0_5_cancel_between_guard_and_popen_or_http_connect_blocks_side_effects(self) -> None:
        import http.server
        import threading

        # Part A: HTTP side effect blocked when cancel lands strictly AFTER _begin_guarded_local_exec
        # and BEFORE execute_http_step's TCP connect()
        http_hits: List[str] = []

        class _HitHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def do_POST(self) -> None:
                http_hits.append(self.path)
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"ok": true}')

        srv = http.server.HTTPServer(("127.0.0.1", 0), _HitHandler)
        port = int(srv.server_address[1])
        st = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        st.start()
        self.addCleanup(lambda: (srv.shutdown(), srv.server_close(), st.join(timeout=2)))

        shell_marker = self.tmp / "shell_must_not_run.flag"
        self._write_workflow(
            "cancel-window-wf",
            f"""
id: cancel-window-wf
name: Cancel Window WF
execution_mode: autonomous
steps:
  - id: post_hook
    type: http
    safety: external_send
    allow_auto_write: true
    method: POST
    url: "http://127.0.0.1:{port}/side-effect"
    expect_status: [200]
  - id: run_sh
    type: shell
    argv:
      - {json.dumps(sys.executable)}
      - "-c"
      - {json.dumps(f"import pathlib; pathlib.Path({str(shell_marker)!r}).write_text('RAN')")}
""",
        )

        eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        disp = WorkflowDispatcher(paths=self.paths, max_workers=2, hook_notifier=lambda *a, **kw: {"dispatched": False})
        entered_window = threading.Event()
        release_window = threading.Event()
        orig_begin = disp._begin_guarded_local_exec
        window_count = 0
        win_lock = threading.Lock()

        def _paused_begin(e: WorkflowEngine, r: str, s: str, c: str) -> bool:
            nonlocal window_count
            ok = orig_begin(e, r, s, c)
            if ok:
                with win_lock:
                    window_count += 1
                    if window_count == 2:
                        entered_window.set()
                release_window.wait(timeout=5.0)
            return ok

        disp._begin_guarded_local_exec = _paused_begin  # type: ignore[method-assign]
        try:
            rid = eng.start("cancel-window-wf", {})["run_id"]
            disp.tick()
            self.assertTrue(entered_window.wait(timeout=5.0), "both workers should reach post-guard window")
            # Cancel commits terminal state AND invalidates claims BEFORE workers cross Popen / connect()
            eng.cancel(rid, reason="cancel inside guard->exec window")
            disp.stop_run_executions(rid)
            release_window.set()
            self.assertTrue(disp.wait_idle(timeout=5.0))
            self.assertEqual(http_hits, [], "HTTP side effect MUST NOT fire after cancel in post-guard window")
            self.assertFalse(shell_marker.exists(), "Shell Popen MUST NOT fire after cancel in post-guard window")
        finally:
            release_window.set()
            disp.stop()

    def test_p1_9_terminate_process_group_kills_background_child_after_leader_exits(self) -> None:
        import signal
        from workflow_runner.executor import _pgid_has_alive_members, _terminate_process_group

        child_pid_file = self.tmp / "bg_child.pid"
        # Session leader spawns a background child that ignores SIGTERM, writes its PID, then leader exits immediately!
        leader_code = (
            "import os, pathlib, signal, subprocess, sys, time; "
            f"p = subprocess.Popen([sys.executable, '-c', "
            "'import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(60)']); "
            f"pathlib.Path({str(child_pid_file)!r}).write_text(str(p.pid)); "
            "sys.exit(0)"
        )
        proc = subprocess.Popen(
            [sys.executable, "-c", leader_code],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
        )
        try:
            deadline = time.monotonic() + 5.0
            while (not child_pid_file.exists() or proc.poll() is None) and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue(child_pid_file.exists())
            self.assertIsNotNone(proc.poll(), "leader must have exited first")
            child_pid = int(child_pid_file.read_text(encoding="utf-8").strip())
            self.assertTrue(_pgid_has_alive_members(proc.pid), "background child should still be alive in PGID")

            cleared = _terminate_process_group(proc, grace_sec=0.15)
            self.assertTrue(cleared)
            self.assertFalse(_pgid_has_alive_members(proc.pid))
            # Confirm background child PID no longer exists
            with self.assertRaises(ProcessLookupError):
                os.kill(child_pid, 0)
        finally:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                pass
            if proc.stdout:
                proc.stdout.close()
            if proc.stderr:
                proc.stderr.close()

    def test_p0_1_http_cancel_during_connect_closes_real_socket_before_first_byte(self) -> None:
        import http.client
        import http.server
        import threading

        http_hits: List[str] = []

        class _HitHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def do_POST(self) -> None:
                http_hits.append(self.path)
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"ok": true}')

        srv = http.server.HTTPServer(("127.0.0.1", 0), _HitHandler)
        port = srv.server_address[1]
        t_srv = threading.Thread(target=srv.serve_forever, daemon=True)
        t_srv.start()

        in_connect_window = threading.Event()
        release_connect = threading.Event()
        orig_connect = http.client.HTTPConnection.connect

        def _slow_connect(conn_self: http.client.HTTPConnection) -> None:
            # Pause strictly AFTER `_before_connect` released boundary_lock and BEFORE `conn.sock` is created!
            if conn_self.port == port:
                in_connect_window.set()
                release_connect.wait(timeout=5.0)
            orig_connect(conn_self)

        self._write_workflow(
            "http-connect-race",
            f"""
id: http-connect-race
name: HTTP Connect Race
execution_mode: autonomous
steps:
  - id: mutate_http
    title: Mutate HTTP
    type: http
    safety: external_send
    allow_auto_write: true
    method: POST
    url: "http://127.0.0.1:{port}/side-effect"
""",
        )
        eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        disp = WorkflowDispatcher(paths=self.paths, max_workers=2, hook_notifier=lambda *a, **kw: {"dispatched": False})
        app = WorkflowApp(paths=self.paths, dispatcher=disp, hook_notifier=lambda *a, **kw: {"dispatched": False})
        try:
            with mock.patch.object(http.client.HTTPConnection, "connect", _slow_connect):
                rid = eng.start("http-connect-race", {})["run_id"]
                disp.tick()
                self.assertTrue(in_connect_window.wait(timeout=5.0), "HTTP worker should enter connect() window")

                # Cancel WHILE connect() is blocked and conn.sock is still None!
                cancel_res = app.cancel_run(rid, {"reason": "cancel mid-connect"})
                self.assertEqual(cancel_res["result"]["status"], "cancelled")

                # Now let connect() complete and assign the real socket; send() MUST abort and close socket!
                release_connect.set()
                self.assertTrue(disp.wait_idle(timeout=5.0))

            self.assertEqual(http_hits, [], "HTTP request MUST NOT send bytes after mid-connect cancel")
            self.assertEqual(eng.get_status(rid)["status"], "cancelled")
        finally:
            release_connect.set()
            disp.stop()
            srv.shutdown()
            srv.server_close()

    def test_p1_4_shell_timeout_with_unconfirmed_pgid_keeps_reaping_fence_and_blocks_retry_and_reopen(self) -> None:
        from workflow_runner import executor as wf_exec

        attempt_log = self.tmp / "shell_attempts.log"
        self._write_workflow(
            "shell-pg-reap",
            f"""
id: shell-pg-reap
name: Shell PG Reap Fence
execution_mode: autonomous
steps:
  - id: slow_sh
    title: Slow Shell
    type: shell
    safety: local_write
    timeout_sec: 1
    max_retries: 2
    argv:
      - {json.dumps(sys.executable)}
      - "-c"
      - {json.dumps(f"import pathlib, time; p = pathlib.Path({str(attempt_log)!r}); n = len(p.read_text().splitlines()) + 1 if p.exists() else 1; p.write_text((p.read_text() if p.exists() else '') + f'run-{{n}}\\n'); time.sleep(5 if n == 1 else 0)")}
""",
        )
        eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        disp = WorkflowDispatcher(paths=self.paths, max_workers=2, hook_notifier=lambda *a, **kw: {"dispatched": False})
        real_term = wf_exec._terminate_process_group
        allow_clear = {"ok": False}

        def _controlled_term(proc: subprocess.Popen[Any], grace_sec: float = 0.5) -> bool:
            if not allow_clear["ok"]:
                return False
            return real_term(proc, grace_sec=grace_sec)

        try:
            with mock.patch.object(wf_exec, "_terminate_process_group", side_effect=_controlled_term):
                rid = eng.start("shell-pg-reap", {})["run_id"]
                disp.tick()
                self.assertTrue(disp.wait_idle(timeout=6.0))

                # Initial timeout failed to confirm PGID exit -> claim MUST remain fenced (running, attempt=1, NOT retried!)
                st1 = eng.get_status(rid)
                s1 = st1["steps"][0]
                self.assertEqual(s1["status"], "running")
                self.assertEqual(s1["attempt"], 1)
                self.assertIsNotNone(s1["claim_id"])
                reaping_list = eng.list_reaping_shell_steps()
                self.assertEqual(len(reaping_list), 1)
                self.assertEqual(reaping_list[0]["step_id"], "slow_sh")
                self.assertGreater(reaping_list[0]["pgid"], 0)

                # While PGID is still unconfirmed, next tick MUST NOT start attempt 2 and reopen MUST conflict!
                disp.tick()
                self.assertTrue(disp.wait_idle(timeout=3.0))
                self.assertEqual(len(attempt_log.read_text(encoding="utf-8").splitlines()), 1)
                with self.assertRaises(EngineConflictError):
                    eng.reopen(rid, "slow_sh", reason="reopen while shell PGID alive")

                # Once PGID exit IS confirmed, tick finalizes timeout -> schedules retry -> next tick completes attempt 2!
                allow_clear["ok"] = True
                disp.tick()
                self.assertTrue(disp.wait_idle(timeout=5.0))
                self.assertEqual(eng.list_reaping_shell_steps(), [])
                disp.tick()
                self.assertTrue(disp.wait_idle(timeout=5.0))
                st_final = eng.get_status(rid)
                self.assertEqual(st_final["status"], "completed")
                self.assertEqual(st_final["steps"][0]["attempt"], 2)
                self.assertEqual(len(attempt_log.read_text(encoding="utf-8").splitlines()), 2)
        finally:
            allow_clear["ok"] = True
            disp.stop()

    def test_pr19_http_egress_loopback_default_metadata_block_dns_rebinding_and_allowlist(self) -> None:
        import http.server
        import socket
        import threading

        from workflow_runner.config import ConfigError
        from workflow_runner.executor import _HttpTargetBlockedError, validate_http_target

        class _OkHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def do_GET(self) -> None:
                if self.path == "/redir":
                    self.send_response(302)
                    self.send_header("Location", "http://169.254.169.254/latest/meta-data/")
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"ok": true}')

        srv = http.server.HTTPServer(("127.0.0.1", 0), _OkHandler)
        port = srv.server_address[1]
        t_srv = threading.Thread(target=srv.serve_forever, daemon=True)
        t_srv.start()
        self.addCleanup(lambda: (srv.shutdown(), srv.server_close(), t_srv.join(timeout=2)))

        art = self.tmp / "egress-art"

        # 1. Loopback target succeeds by default
        ok_res = execute_http_step(
            method="GET",
            url=f"http://127.0.0.1:{port}/health",
            artifact_dir=art / "loopback",
        )
        self.assertTrue(ok_res.ok, ok_res.error)

        # 2. Public, private LAN, and link-local / cloud metadata IPs are blocked by default
        for blocked_url in (
            "http://93.184.216.34/api",
            "http://10.0.0.1/internal",
            "http://192.168.1.5/admin",
            "http://169.254.169.254/latest/meta-data/",
            "http://[fe80::1]/meta",
            "http://[fd00:ec2::254]/latest/meta-data/",
            "http://[::ffff:169.254.169.254]/latest/meta-data/",
        ):
            r_blk = execute_http_step(method="GET", url=blocked_url, artifact_dir=art / "blk")
            self.assertFalse(r_blk.ok, f"expected blocked for {blocked_url}")
            self.assertIn("安全策略拦截", r_blk.error)

        # 3. Redirect from loopback to cloud metadata is strictly refused
        r_redir = execute_http_step(method="GET", url=f"http://127.0.0.1:{port}/redir", artifact_dir=art / "redir")
        self.assertFalse(r_redir.ok)
        self.assertIn("重定向", r_redir.error)

        # 4. DNS rebinding: hostname resolves to 127.0.0.1 on pre-check and 169.254.169.254 on connect -> BLOCKED!
        rebind_calls = {"n": 0}

        def _rebinding_resolver(host: str, p: int, type: int = 0) -> List[Any]:
            rebind_calls["n"] += 1
            ip = "127.0.0.1" if rebind_calls["n"] == 1 else "169.254.169.254"
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, p))]

        r_rebind = execute_http_step(
            method="GET",
            url=f"http://rebind.local:{port}/health",
            artifact_dir=art / "rebind",
            resolver=_rebinding_resolver,
        )
        self.assertFalse(r_rebind.ok)
        self.assertIn("安全策略拦截", r_rebind.error)

        # 5. Opt-in allowlist permits explicitly allowlisted host/CIDR, still blocks metadata, and enforces external_send
        def _corp_resolver(host: str, p: int, type: int = 0) -> List[Any]:
            mapping = {
                "api.example.com": "93.184.216.34",
                "meta.example.com": "169.254.169.254",
                "lan.internal": "10.20.3.4",
            }
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (mapping[host], p))]

        v_ok = validate_http_target(
            "https://api.example.com/v1",
            http_allowlist=("api.example.com", "10.20.0.0/16"),
            resolver=_corp_resolver,
        )
        self.assertFalse(v_ok["is_loopback"])
        self.assertEqual(v_ok["resolved_ips"], ["93.184.216.34"])

        v_cidr = validate_http_target(
            "http://lan.internal:8080/check",
            http_allowlist=("10.20.0.0/16",),
            resolver=_corp_resolver,
        )
        self.assertEqual(v_cidr["resolved_ips"], ["10.20.3.4"])

        # Even if allowlisted domain resolves to 169.254.169.254, metadata IP is STILL blocked!
        with self.assertRaises(_HttpTargetBlockedError):
            validate_http_target(
                "http://meta.example.com/latest",
                http_allowlist=("*.example.com",),
                resolver=_corp_resolver,
            )

        # Runtime enforce_safety blocks non-loopback or mutating HTTP without safety: external_send
        r_unsafe_ext = execute_http_step(
            method="GET",
            url="https://api.example.com/v1",
            artifact_dir=art / "unsafe_ext",
            http_allowlist=("api.example.com",),
            step_safety="read_only",
            enforce_safety=True,
            resolver=_corp_resolver,
        )
        self.assertFalse(r_unsafe_ext.ok)
        self.assertIn("external_send", r_unsafe_ext.error)

        # Schema rejects non-loopback HTTP or mutating POST HTTP without safety: external_send
        with self.assertRaises(WorkflowValidationError):
            parse_workflow_yaml(
                """
id: bad-nonloopback
name: Bad Nonloopback
steps:
  - id: h1
    type: http
    method: GET
    url: "https://api.example.com/v1"
"""
            )
        with self.assertRaises(WorkflowValidationError):
            parse_workflow_yaml(
                """
id: bad-mutating-http
name: Bad Mutating HTTP
steps:
  - id: h1
    type: http
    safety: local_write
    method: POST
    url: "http://127.0.0.1:8080/mutate"
"""
            )

        # Config rejects wildcard, metadata CIDRs, and bare link-local/metadata IPs in http_allowlist
        for bad_entry in (
            ["*"],
            ["0.0.0.0/0"],
            ["169.254.0.0/16"],
            ["fe80::/10"],
            ["169.254.169.254"],
            ["fe80::1"],
            ["fd00:ec2::254"],
            ["::ffff:169.254.169.254"],
        ):
            self.paths.config_file.write_text(json.dumps({"http_allowlist": bad_entry}), encoding="utf-8")
            with self.assertRaises(ConfigError, msg=f"expected ConfigError for {bad_entry}"):
                load_config(self.paths)
        self.paths.config_file.write_text(json.dumps({"http_allowlist": "api.example.com, 10.20.0.0/16"}), encoding="utf-8")
        cfg_ok = load_config(self.paths)
        self.assertEqual(cfg_ok.http_allowlist, ("api.example.com", "10.20.0.0/16"))

    def test_pr19_r2_ipv6_literal_and_dualstack_localhost_fallback_preserve_pinned_ip_safety(self) -> None:
        import http.client
        import http.server
        import socket
        import threading

        class _OkHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def do_GET(self) -> None:
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"ok": true, "host": "loopback"}')

        # 1. Dual-stack `localhost` resolving to ["::1", "127.0.0.1"] falls back cleanly to IPv4-only server!
        srv_v4 = http.server.HTTPServer(("127.0.0.1", 0), _OkHandler)
        port_v4 = srv_v4.server_address[1]
        t_v4 = threading.Thread(target=srv_v4.serve_forever, daemon=True)
        t_v4.start()
        self.addCleanup(lambda: (srv_v4.shutdown(), srv_v4.server_close(), t_v4.join(timeout=2)))

        attempted_ips: List[str] = []
        orig_connect = http.client.HTTPConnection.connect

        def _spy_connect(conn_self: http.client.HTTPConnection) -> None:
            attempted_ips.append(str(conn_self.host))
            if conn_self.host == "::1":
                raise ConnectionRefusedError("simulated IPv6 loopback refused on IPv4-only service")
            orig_connect(conn_self)

        def _dualstack_resolver(host: str, p: int, type: int = 0) -> List[Any]:
            return [
                (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("::1", p, 0, 0)),
                (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", p)),
            ]

        art = self.tmp / "r2-http-art"
        with mock.patch.object(http.client.HTTPConnection, "connect", _spy_connect):
            res_dual = execute_http_step(
                method="GET",
                url=f"http://localhost:{port_v4}/health",
                artifact_dir=art / "dualstack",
                resolver=_dualstack_resolver,
            )
        self.assertTrue(res_dual.ok, res_dual.error)
        self.assertEqual(res_dual.output["ok"], True)
        self.assertEqual(attempted_ips, ["::1", "127.0.0.1"])

        # Mixed dual-stack response containing a blocked metadata IP MUST still fail before any connect!
        def _mixed_bad_resolver(host: str, p: int, type: int = 0) -> List[Any]:
            return [
                (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("::1", p, 0, 0)),
                (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("169.254.169.254", p)),
            ]

        res_mixed = execute_http_step(
            method="GET",
            url=f"http://localhost:{port_v4}/health",
            artifact_dir=art / "mixed_bad",
            resolver=_mixed_bad_resolver,
        )
        self.assertFalse(res_mixed.ok)
        self.assertIn("安全策略拦截", res_mixed.error)

        # 2. IPv6 literal URL `http://[::1]:<port>/` MUST bracket self.host inside _resolve_pinned_ips and succeed
        class _IPv6HTTPServer(http.server.HTTPServer):
            address_family = socket.AF_INET6

        ipv6_server_started = False
        try:
            srv_v6 = _IPv6HTTPServer(("::1", 0), _OkHandler)
            ipv6_server_started = True
        except OSError:
            srv_v6 = None

        if ipv6_server_started and srv_v6 is not None:
            port_v6 = srv_v6.server_address[1]
            t_v6 = threading.Thread(target=srv_v6.serve_forever, daemon=True)
            t_v6.start()
            self.addCleanup(lambda: (srv_v6.shutdown(), srv_v6.server_close(), t_v6.join(timeout=2)))

            res_v6 = execute_http_step(
                method="GET",
                url=f"http://[::1]:{port_v6}/health",
                artifact_dir=art / "ipv6_live",
            )
            self.assertTrue(res_v6.ok, res_v6.error)
            self.assertEqual(res_v6.output["ok"], True)
        else:
            # Deterministic fallback verification when host lacks IPv6 loopback interface
            seen_v6_hosts: List[str] = []

            def _mock_v6_connect(conn_self: http.client.HTTPConnection) -> None:
                seen_v6_hosts.append(str(conn_self.host))
                conn_self.host = "127.0.0.1"
                conn_self.port = port_v4
                orig_connect(conn_self)

            with mock.patch.object(http.client.HTTPConnection, "connect", _mock_v6_connect):
                res_v6_mock = execute_http_step(
                    method="GET",
                    url=f"http://[::1]:{port_v4}/health",
                    artifact_dir=art / "ipv6_mock",
                )
            self.assertTrue(res_v6_mock.ok, res_v6_mock.error)
            self.assertEqual(seen_v6_hosts, ["::1"])


if __name__ == "__main__":
    unittest.main()

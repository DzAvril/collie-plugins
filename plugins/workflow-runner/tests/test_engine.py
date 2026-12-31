"""Tests for DAG execution engine: fan-out/fan-in, gate, when-skip, retries, reopen, timeout, SQLite persistence."""

from __future__ import annotations

import json
import os
import shutil
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

from workflow_runner.config import load_config
from workflow_runner.engine import EngineConflictError, EngineError, WorkflowEngine
from workflow_runner.paths import resolve_paths
from workflow_runner.render import render_collie_steps

REPO_ROOT = Path(__file__).resolve().parent.parent
BUILTIN_AUDIT_YAML = REPO_ROOT / "workflows" / "service-health-audit.yaml"


class _FakeClock:
    def __init__(self, start: datetime) -> None:
        self.current = start

    def now(self) -> datetime:
        return self.current

    def advance(self, seconds: int) -> None:
        self.current += timedelta(seconds=seconds)


class TestWorkflowEngine(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="wf-engine-test-"))
        self.home = self.tmp / "home"
        self.collie_dir = self.home / ".collie"
        self.env_patch = mock.patch.dict(
            os.environ,
            {
                "HOME": str(self.home),
                "COLLIE_HOME": str(self.collie_dir),
                "COLLIE_DIR": str(self.collie_dir),
                "COLLIE_WF_STATE_DIR": str(self.collie_dir / "workflow-runner"),
                "COLLIE_WF_WORKFLOWS_DIR": str(self.collie_dir / "workflows"),
            },
            clear=False,
        )
        self.env_patch.start()
        self.paths = resolve_paths(home=self.home)
        self.paths.workflows_dir.mkdir(parents=True, exist_ok=True)
        shutil.copy2(BUILTIN_AUDIT_YAML, self.paths.workflows_dir / "service-health-audit.yaml")
        self.clock = _FakeClock(datetime(2026, 12, 23, 8, 0, 0, tzinfo=timezone.utc))
        self.cfg = load_config(self.paths)
        self.engine = WorkflowEngine(paths=self.paths, config=self.cfg, now_fn=self.clock.now)

    def tearDown(self) -> None:
        self.env_patch.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_full_dag_fanout_fanin_gate_and_conditional_archive(self) -> None:
        started = self.engine.start("service-health-audit", {"service_name": "payments-api"})
        run_id = started["run_id"]
        self.assertEqual(started["status"], "running")

        # Both root steps ready in parallel (fan-out)
        ready_ids = {s["step_id"] for s in started["ready_steps"]}
        self.assertEqual(ready_ids, {"topo_audit", "traffic_host_audit"})

        # Check rendered prompt interpolation + artifact dir exists
        topo_step = next(s for s in started["ready_steps"] if s["step_id"] == "topo_audit")
        self.assertIn("payments-api", topo_step["rendered_prompt"])
        self.assertTrue(Path(topo_step["artifact_path"]).is_dir())

        # Start both in parallel and capture claim_ids
        c_topo = self.engine.step_start(run_id, "topo_audit", worker="w-topo")["claim_id"]
        c_traffic = self.engine.step_start(run_id, "traffic_host_audit", worker="w-traffic")["claim_id"]

        # Complete only topo_audit -> risk_synthesis must NOT be ready yet (fan-in)
        res1 = self.engine.step_done(
            run_id,
            "topo_audit",
            summary="反亲和缺失 1 处",
            output_data={"anti_affinity_ok": False, "findings": ["missing anti-affinity"]},
            claim_id=c_topo,
        )
        self.assertEqual(res1["ready_steps"], [])

        # Write output.json directly into traffic_host_audit artifact_path to test auto-load
        traffic_step = next(s for s in started["ready_steps"] if s["step_id"] == "traffic_host_audit")
        (Path(traffic_step["artifact_path"]) / "output.json").write_text(
            json.dumps({"peak_qps": 4200, "p99_ms": 38.5}), encoding="utf-8"
        )
        res2 = self.engine.step_done(
            run_id, "traffic_host_audit", summary="峰值 4200 QPS", claim_id=c_traffic
        )
        self.assertEqual(res2["ready_steps"], ["risk_synthesis"])

        # Verify fan-in prompt received upstream summaries & artifact paths
        nxt = self.engine.next(run_id)
        synth = nxt["ready_steps"][0]
        self.assertIn("反亲和缺失 1 处", synth["rendered_prompt"])
        self.assertIn("峰值 4200 QPS", synth["rendered_prompt"])

        # Complete risk_synthesis -> automatically enters waiting_gate at delivery_gate
        c_synth = self.engine.step_start(run_id, "risk_synthesis", worker="w-synth")["claim_id"]
        res3 = self.engine.step_done(
            run_id,
            "risk_synthesis",
            summary="P0=1, P1=2",
            output_data={"overall_level": "attention", "p0_count": 1, "p1_count": 2, "p2_count": 0},
            claim_id=c_synth,
        )
        self.assertEqual(res3["run_status"], "waiting_gate")
        self.assertEqual(res3["waiting_gates"], ["delivery_gate"])

        # Persistence reload test: brand-new engine instance reads exact waiting_gate state from SQLite
        reloaded_engine = WorkflowEngine(paths=self.paths, config=self.cfg, now_fn=self.clock.now)
        gate_next = reloaded_engine.next(run_id)
        self.assertEqual(gate_next["status"], "waiting_gate")
        self.assertEqual(len(gate_next["waiting_gates"]), 1)
        gate_info = gate_next["waiting_gates"][0]
        self.assertIn("P0=1", gate_info["prompt"])
        self.assertIn("P1=2", gate_info["prompt"])

        # Invalid choice rejected
        with self.assertRaises(EngineError):
            reloaded_engine.gate_decide(run_id, "delivery_gate", choice="不存在的选项")

        # Approve delivery -> archive_deliver becomes ready
        dec = reloaded_engine.gate_decide(
            run_id,
            "delivery_gate",
            choice="归档并输出告警/配置补齐清单",
            note="仅本地落盘",
        )
        self.assertEqual(dec["run_status"], "running")
        self.assertEqual(dec["ready_steps"], ["archive_deliver"])

        arch_prompt = reloaded_engine.next(run_id)["ready_steps"][0]["rendered_prompt"]
        self.assertIn("归档并输出告警/配置补齐清单", arch_prompt)
        self.assertIn("仅本地落盘", arch_prompt)

        # Finish archive_deliver -> Run completed!
        c_arch = reloaded_engine.step_start(run_id, "archive_deliver", worker="w-arch")["claim_id"]
        done = reloaded_engine.step_done(
            run_id,
            "archive_deliver",
            summary="报告与补齐清单已归档",
            output_data={"files": ["report.md"]},
            claim_id=c_arch,
        )
        self.assertEqual(done["run_status"], "completed")

        # Render Collie native steps block
        st = reloaded_engine.get_status(run_id, include_events=True)
        rendered = render_collie_steps(st, fenced=True)
        self.assertTrue(rendered.startswith("```steps\n"))
        self.assertEqual(rendered.count("[x] "), 5)
        self.assertIn("已拍板：归档并输出告警/配置补齐清单", rendered)
        self.assertTrue(any(e["event_type"] == "run_completed" for e in st["events"]))

    def _run_step(self, run_id: str, step_id: str, *, summary: str = "ok", output_data=None) -> dict:
        claim_id = self.engine.step_start(run_id, step_id, worker=f"w-{step_id}")["claim_id"]
        return self.engine.step_done(
            run_id, step_id, summary=summary, output_data=output_data, claim_id=claim_id
        )

    def test_when_condition_skips_archive_and_completes_run(self) -> None:
        started = self.engine.start("service-health-audit", {"service_name": "demo.svc"})
        run_id = started["run_id"]
        self._run_step(run_id, "topo_audit", summary="ok")
        self._run_step(run_id, "traffic_host_audit", summary="ok")
        self._run_step(run_id, "risk_synthesis", summary="无风险", output_data={"p0_count": 0})

        dec = self.engine.gate_decide(run_id, "delivery_gate", choice="中止不归档")
        self.assertEqual(dec["run_status"], "completed")
        self.assertEqual(dec["ready_steps"], [])

        st = self.engine.get_status(run_id)
        arch = next(s for s in st["steps"] if s["step_id"] == "archive_deliver")
        self.assertEqual(arch["status"], "skipped")
        rendered = render_collie_steps(st, fenced=False)
        self.assertIn("条件不满足，已跳过", rendered)

    def test_retry_and_max_retries_exhaustion(self) -> None:
        started = self.engine.start("service-health-audit", {"service_name": "retry.svc"})
        run_id = started["run_id"]

        # topo_audit has max_retries=1 -> attempt 1 fails -> requeued to pending
        c1 = self.engine.step_start(run_id, "topo_audit", worker="w1")["claim_id"]
        f1 = self.engine.step_fail(run_id, "topo_audit", error="cluster timeout", claim_id=c1)
        self.assertTrue(f1["retry_scheduled"])
        self.assertEqual(f1["step_status"], "pending")
        self.assertEqual(f1["attempt"], 1)

        # Retry succeeds on attempt 2
        s2 = self.engine.step_start(run_id, "topo_audit", worker="w2")
        self.assertEqual(s2["attempt"], 2)
        self.engine.step_done(run_id, "topo_audit", summary="retry succeeded", claim_id=s2["claim_id"])

        # Now fail traffic_host_audit twice (max_retries=1) -> permanently failed -> run fails
        ct1 = self.engine.step_start(run_id, "traffic_host_audit")["claim_id"]
        self.assertTrue(
            self.engine.step_fail(run_id, "traffic_host_audit", error="err1", claim_id=ct1)["retry_scheduled"]
        )
        ct2 = self.engine.step_start(run_id, "traffic_host_audit")["claim_id"]
        f2 = self.engine.step_fail(run_id, "traffic_host_audit", error="err2", claim_id=ct2)
        self.assertFalse(f2["retry_scheduled"])
        self.assertEqual(f2["step_status"], "failed")
        self.assertEqual(f2["run_status"], "failed")

    def test_reopen_cascades_downstream_and_preserves_siblings(self) -> None:
        started = self.engine.start("service-health-audit", {"service_name": "reopen.svc"})
        run_id = started["run_id"]
        self._run_step(run_id, "topo_audit", summary="topo-v1")
        self._run_step(run_id, "traffic_host_audit", summary="traffic-v1")
        self._run_step(run_id, "risk_synthesis", summary="synth-v1", output_data={"p0_count": 0})
        self.engine.gate_decide(run_id, "delivery_gate", choice="仅本地归档报告")
        self._run_step(run_id, "archive_deliver", summary="archived-v1")
        self.assertEqual(self.engine.get_status(run_id)["status"], "completed")

        # Reopen topo_audit -> resets topo_audit + risk_synthesis + delivery_gate + archive_deliver
        # traffic_host_audit MUST remain completed!
        ro = self.engine.reopen(run_id, "topo_audit", reason="补充最新变更")
        self.assertEqual(
            ro["reset_steps"],
            ["topo_audit", "risk_synthesis", "delivery_gate", "archive_deliver"],
        )
        self.assertEqual(ro["run_status"], "running")
        self.assertEqual(ro["ready_steps"], ["topo_audit"])

        st = self.engine.get_status(run_id)
        by_id = {s["step_id"]: s for s in st["steps"]}
        self.assertEqual(by_id["traffic_host_audit"]["status"], "completed")
        self.assertEqual(by_id["topo_audit"]["status"], "pending")
        self.assertEqual(by_id["delivery_gate"]["status"], "pending")
        self.assertIsNone(by_id["delivery_gate"]["choice"])

        # Re-complete topo & synth, then reopen delivery_gate directly -> immediately waiting_gate
        self._run_step(run_id, "topo_audit", summary="topo-v2")
        self._run_step(run_id, "risk_synthesis", summary="synth-v2")
        self.engine.gate_decide(run_id, "delivery_gate", choice="中止不归档")
        self.assertEqual(self.engine.get_status(run_id)["status"], "completed")

        ro_gate = self.engine.reopen(run_id, "delivery_gate", reason="改主意要归档")
        self.assertEqual(ro_gate["run_status"], "waiting_gate")
        self.assertEqual(ro_gate["waiting_gates"], ["delivery_gate"])

    def test_pause_resume_cancel_timeout_and_delete(self) -> None:
        started = self.engine.start("service-health-audit", {"service_name": "ctrl.svc"}, execution_mode="router_managed")
        run_id = started["run_id"]
        self.engine.step_start(run_id, "topo_audit", worker="slow-worker")

        # Advance clock past 600s timeout -> annotated as timed_out
        self.clock.advance(650)
        st = self.engine.get_status(run_id, include_events=True)
        topo = next(s for s in st["steps"] if s["step_id"] == "topo_audit")
        self.assertTrue(topo["timed_out"])
        self.assertTrue(any(e["event_type"] == "step_timed_out" for e in st["events"]))
        self.assertIn("[!] 拓扑与变更核查|执行超时", render_collie_steps(st, fenced=False))

        # Pause & resume
        self.engine.pause(run_id, reason="人工介入")
        self.assertEqual(self.engine.next(run_id)["status"], "paused")
        self.assertEqual(self.engine.next(run_id)["ready_steps"], [])
        self.engine.resume(run_id)
        self.assertEqual(self.engine.get_status(run_id)["status"], "running")

        # Cancel & delete
        self.engine.cancel(run_id, reason="演练结束")
        self.assertEqual(self.engine.get_status(run_id)["status"], "cancelled")
        run_dir = Path(started["run_dir"])
        self.assertTrue(run_dir.is_dir())
        self.engine.delete_run(run_id)
        self.assertFalse(run_dir.exists())
        self.assertEqual(self.engine.list_runs(), [])

    def test_cascade_skip_and_explicit_when_recovery(self) -> None:
        wf_file = self.paths.workflows_dir / "cascade-demo.yaml"
        wf_file.write_text(
            """
id: cascade-demo
name: Cascade Skip Demo
version: "0.1.0"
inputs:
  run_a:
    type: boolean
    default: false
steps:
  - id: step_a
    title: Optional A
    type: auto
    when: "inputs.run_a == true"
    prompt: "do a"
  - id: step_b
    title: Dependent B
    type: auto
    needs: [step_a]
    prompt: "do b"
  - id: step_c
    title: Fallback C
    type: auto
    needs: [step_b]
    when: "steps.step_a.status == 'skipped'"
    prompt: "fallback when a skipped"
""",
            encoding="utf-8",
        )
        started = self.engine.start("cascade-demo", {"run_a": "false"})
        run_id = started["run_id"]
        # step_a skipped -> step_b cascade-skipped -> step_c becomes ready immediately!
        self.assertEqual([s["step_id"] for s in started["ready_steps"]], ["step_c"])
        st = self.engine.get_status(run_id)
        by_id = {s["step_id"]: s for s in st["steps"]}
        self.assertEqual(by_id["step_a"]["status"], "skipped")
        self.assertEqual(by_id["step_b"]["status"], "skipped")
        self.assertEqual(by_id["step_c"]["status"], "pending")
        self._run_step(run_id, "step_c", summary="fallback done")
        self.assertEqual(self.engine.get_status(run_id)["status"], "completed")

    def test_concurrent_double_claim_and_double_decide_are_atomic(self) -> None:
        import threading

        started = self.engine.start("service-health-audit", {"service_name": "race.svc"})
        run_id = started["run_id"]

        barrier = threading.Barrier(2)
        results: list[dict] = []
        errors: list[Exception] = []
        lock = threading.Lock()

        def _claim(worker_name: str) -> None:
            eng = WorkflowEngine(paths=self.paths, config=self.cfg, now_fn=self.clock.now)
            barrier.wait()
            try:
                res = eng.step_start(run_id, "topo_audit", worker=worker_name)
                with lock:
                    results.append(res)
            except Exception as exc:
                with lock:
                    errors.append(exc)

        t1 = threading.Thread(target=_claim, args=("worker-a",))
        t2 = threading.Thread(target=_claim, args=("worker-b",))
        t1.start()
        t2.start()
        t1.join(timeout=5)
        t2.join(timeout=5)

        self.assertEqual(len(results), 1, f"expected 1 winner, got {results} / {errors}")
        self.assertEqual(len(errors), 1)
        self.assertIsInstance(errors[0], EngineConflictError)
        winner_claim = results[0]["claim_id"]
        self.assertTrue(winner_claim)

        st = self.engine.get_status(run_id, include_events=True)
        started_evs = [e for e in st["events"] if e["event_type"] == "step_started" and e["step_id"] == "topo_audit"]
        self.assertEqual(len(started_evs), 1)

        # Stale/wrong claim_id rejected on step_done and step_fail
        with self.assertRaises(EngineConflictError):
            self.engine.step_done(run_id, "topo_audit", summary="stale", claim_id="wrong-claim-id")
        with self.assertRaises(EngineConflictError):
            self.engine.step_fail(run_id, "topo_audit", error="stale", claim_id="wrong-claim-id")

        # Complete steps to reach waiting_gate
        self.engine.step_done(run_id, "topo_audit", summary="ok", claim_id=winner_claim)
        self._run_step(run_id, "traffic_host_audit", summary="ok")
        self._run_step(run_id, "risk_synthesis", summary="ok")

        # Race two concurrent gate_decide calls with different choices
        g_barrier = threading.Barrier(2)
        g_results: list[dict] = []
        g_errors: list[Exception] = []

        def _decide(choice: str, req_id: str) -> None:
            eng = WorkflowEngine(paths=self.paths, config=self.cfg, now_fn=self.clock.now)
            g_barrier.wait()
            try:
                res = eng.gate_decide(run_id, "delivery_gate", choice=choice, request_id=req_id)
                with lock:
                    g_results.append(res)
            except Exception as exc:
                with lock:
                    g_errors.append(exc)

        gt1 = threading.Thread(target=_decide, args=("仅本地归档报告", "req-1"))
        gt2 = threading.Thread(target=_decide, args=("中止不归档", "req-2"))
        gt1.start()
        gt2.start()
        gt1.join(timeout=5)
        gt2.join(timeout=5)

        self.assertEqual(len(g_results), 1)
        self.assertEqual(len(g_errors), 1)
        self.assertIsInstance(g_errors[0], EngineConflictError)
        st2 = self.engine.get_status(run_id, include_events=True)
        gate_evs = [e for e in st2["events"] if e["event_type"] == "gate_decided"]
        self.assertEqual(len(gate_evs), 1)

        # Idempotent replay with same request_id + same choice succeeds without adding another event
        winner_choice = g_results[0]["choice"]
        winner_req = "req-1" if winner_choice == "仅本地归档报告" else "req-2"
        replay = self.engine.gate_decide(run_id, "delivery_gate", choice=winner_choice, request_id=winner_req)
        self.assertTrue(replay["idempotent_replay"])
        st3 = self.engine.get_status(run_id, include_events=True)
        self.assertEqual(len([e for e in st3["events"] if e["event_type"] == "gate_decided"]), 1)

    def test_reopen_isolates_artifacts_and_prevents_dirty_output_reuse(self) -> None:
        started = self.engine.start("service-health-audit", {"service_name": "art.svc"})
        run_id = started["run_id"]
        art1 = Path(next(s for s in started["ready_steps"] if s["step_id"] == "topo_audit")["artifact_path"])

        self._run_step(
            run_id,
            "topo_audit",
            summary="v1",
            output_data={"anti_affinity_ok": True, "findings": ["v1"]},
        )
        self.assertTrue((art1 / "output.json").is_file())

        # Reopen -> switches to a brand-new generation artifact dir while preserving old output.json for audit
        self.engine.reopen(run_id, "topo_audit", reason="re-run clean")
        nxt = self.engine.next(run_id)
        art2 = Path(next(s for s in nxt["ready_steps"] if s["step_id"] == "topo_audit")["artifact_path"])
        self.assertNotEqual(art1, art2)
        self.assertTrue((art1 / "output.json").is_file())  # old audit artifact preserved
        self.assertFalse((art2 / "output.json").exists())

        # Complete attempt without passing output_data -> MUST NOT read stale revision=1!
        self._run_step(run_id, "topo_audit", summary="v2-no-output")
        st = self.engine.get_status(run_id)
        topo = next(s for s in st["steps"] if s["step_id"] == "topo_audit")
        self.assertIsNone(topo["output"])

    def test_reopen_cancelled_run_unblocks_cancelled_siblings_without_deadlock(self) -> None:
        started = self.engine.start(
            "service-health-audit", {"service_name": "cancel-reopen.svc"}, execution_mode="router_managed"
        )
        run_id = started["run_id"]
        self.engine.step_start(run_id, "topo_audit", worker="w1")
        self.engine.step_start(run_id, "traffic_host_audit", worker="w2")
        self.engine.cancel(run_id, reason="abort test")
        self.assertEqual(self.engine.get_status(run_id)["status"], "cancelled")

        # Reopening one branch on a cancelled run must also unblock the cancelled sibling branch
        ro = self.engine.reopen(run_id, "topo_audit", reason="resume after cancel")
        self.assertEqual(ro["run_status"], "running")
        self.assertIn("traffic_host_audit", ro["reset_steps"])
        self.assertEqual(set(ro["ready_steps"]), {"topo_audit", "traffic_host_audit"})

        # Complete full DAG -> completes cleanly (no failed/error=None deadlock)
        self._run_step(run_id, "topo_audit", summary="ok")
        self._run_step(run_id, "traffic_host_audit", summary="ok")
        self._run_step(run_id, "risk_synthesis", summary="ok")
        self.engine.gate_decide(run_id, "delivery_gate", choice="中止不归档")
        self.assertEqual(self.engine.get_status(run_id)["status"], "completed")

    def test_readonly_status_computes_live_timeout_without_db_write(self) -> None:
        started = self.engine.start("service-health-audit", {"service_name": "ro-timeout.svc"})
        run_id = started["run_id"]
        self.engine.step_start(run_id, "topo_audit", worker="slow")
        db_mtime_before = self.paths.db_path.stat().st_mtime_ns

        self.clock.advance(700)
        st = self.engine.get_status(run_id, include_events=True, readonly=True)
        topo = next(s for s in st["steps"] if s["step_id"] == "topo_audit")
        self.assertTrue(topo["timed_out"])
        self.assertTrue(topo["currently_timed_out"])
        self.assertEqual(self.paths.db_path.stat().st_mtime_ns, db_mtime_before)
        self.assertFalse(any(e["event_type"] == "step_timed_out" for e in st["events"]))

    def test_run_id_validation_and_duplicate_conflict(self) -> None:
        for bad_id in ("../escape", "foo..bar", "/abs/path", "a/b", ""):
            with self.assertRaises(EngineError):
                self.engine.start("service-health-audit", {"service_name": "x.svc"}, run_id=bad_id)

        self.engine.start("service-health-audit", {"service_name": "dup.svc"}, run_id="fixed-run-1")
        with self.assertRaises(EngineConflictError):
            self.engine.start("service-health-audit", {"service_name": "dup.svc"}, run_id="fixed-run-1")

    def test_step_fail_rejects_paused_run_and_unmet_deps(self) -> None:
        started = self.engine.start("service-health-audit", {"service_name": "guard.svc"})
        run_id = started["run_id"]
        with self.assertRaises(EngineError):
            self.engine.step_fail(run_id, "risk_synthesis", error="premature")
        self.engine.pause(run_id)
        with self.assertRaises(EngineError):
            self.engine.step_fail(run_id, "topo_audit", error="while paused")

    def test_events_returns_latest_window_when_over_200(self) -> None:
        started = self.engine.start("service-health-audit", {"service_name": "ev.svc"})
        run_id = started["run_id"]
        for i in range(215):
            self.engine.store.append_event(run_id, "custom_tick", payload={"i": i})
        st = self.engine.get_status(run_id, include_events=True, readonly=True)
        self.assertEqual(len(st["events"]), 200)
        self.assertTrue(st["events_has_more"])
        self.assertGreaterEqual(st["events_total"], 216)
        self.assertEqual(st["events"][-1]["payload"]["i"], 214)

    def test_r2_p1_01_claim_id_mandatory_and_output_json_safety(self) -> None:
        started = self.engine.start("service-health-audit", {"service_name": "claim.svc"})
        run_id = started["run_id"]

        # 1. Pending step CANNOT bypass step_start without explicit force=True
        with self.assertRaises(EngineConflictError):
            self.engine.step_done(run_id, "topo_audit", summary="bypass")
        with self.assertRaises(EngineConflictError):
            self.engine.step_fail(run_id, "topo_audit", error="bypass")

        # 2. Claimed running step rejects missing claim_id (cannot omit claim_id to bypass!)
        c1 = self.engine.step_start(run_id, "topo_audit", worker="w1")["claim_id"]
        with self.assertRaises(EngineConflictError):
            self.engine.step_done(run_id, "topo_audit", summary="no-claim")
        with self.assertRaises(EngineConflictError):
            self.engine.step_fail(run_id, "topo_audit", error="no-claim")

        # 3. After reopen: late worker1 fails BOTH with stale c1 AND with claim_id=None
        self.engine.reopen(run_id, "topo_audit", reason="rework")
        with self.assertRaises(EngineConflictError):
            self.engine.step_done(run_id, "topo_audit", summary="late-w1", claim_id=c1)
        with self.assertRaises(EngineConflictError):
            self.engine.step_done(run_id, "topo_audit", summary="late-w1-noclaim")

        # 4. Worker2 claims -> c2; worker1 late receipt still rejected; worker2 with c2 succeeds
        c2 = self.engine.step_start(run_id, "topo_audit", worker="w2")["claim_id"]
        self.assertNotEqual(c1, c2)
        with self.assertRaises(EngineConflictError):
            self.engine.step_done(run_id, "topo_audit", summary="late-w1", claim_id=c1)
        with self.assertRaises(EngineConflictError):
            self.engine.step_done(run_id, "topo_audit", summary="late-w1-noclaim")
        done = self.engine.step_done(run_id, "topo_audit", summary="w2-ok", claim_id=c2)
        self.assertEqual(done["step_status"], "completed")

        # 5. Explicit force=True works and records forced=True in audit events
        forced_done = self.engine.step_done(
            run_id, "traffic_host_audit", summary="manual override", force=True
        )
        self.assertEqual(forced_done["step_status"], "completed")
        st = self.engine.get_status(run_id, include_events=True)
        forced_evs = [
            e
            for e in st["events"]
            if e["event_type"] == "step_completed" and e["step_id"] == "traffic_host_audit"
        ]
        self.assertEqual(len(forced_evs), 1)
        self.assertTrue(forced_evs[0]["payload"].get("forced"))

        # 6. Corrupt / symlink / oversized output.json raises explicit EngineError (no silent swallow)
        c3 = self.engine.step_start(run_id, "risk_synthesis", worker="w3")["claim_id"]
        art_dir = Path(
            next(s for s in self.engine.get_status(run_id)["steps"] if s["step_id"] == "risk_synthesis")[
                "artifact_path"
            ]
        )
        out_file = art_dir / "output.json"
        out_file.write_text("{not valid json", encoding="utf-8")
        with self.assertRaises(EngineError):
            self.engine.step_done(run_id, "risk_synthesis", summary="bad json", claim_id=c3)

        # Symlink output.json rejected
        out_file.unlink()
        outside = self.tmp / "outside.json"
        outside.write_text('{"p0_count": 0}', encoding="utf-8")
        out_file.symlink_to(outside)
        with self.assertRaises(EngineError):
            self.engine.step_done(run_id, "risk_synthesis", summary="symlink", claim_id=c3)
        out_file.unlink()

        # Oversized output.json (>4 MiB) rejected
        out_file.write_text('{"blob": "' + ("a" * (4 * 1024 * 1024 + 64)) + '"}', encoding="utf-8")
        with self.assertRaises(EngineError):
            self.engine.step_done(run_id, "risk_synthesis", summary="huge", claim_id=c3)
        out_file.unlink()

        # Clean completion works after removing bad artifact
        self.engine.step_done(
            run_id, "risk_synthesis", summary="ok", output_data={"p0_count": 0}, claim_id=c3
        )

    def test_r2_p1_02_missing_output_subkey_in_when_does_not_bypass_gate(self) -> None:
        wf_file = self.paths.workflows_dir / "missing-subkey-when.yaml"
        wf_file.write_text(
            """
id: missing-subkey-when
name: Missing Subkey Guard
version: "0.1.0"
steps:
  - id: producer
    title: Producer
    type: auto
    prompt: "produce"
  - id: guarded
    title: Guarded
    type: auto
    needs: [producer]
    when: "{{ steps.producer.output.decision != 'stop' }}"
    prompt: "run only if decision present and not stop"
""",
            encoding="utf-8",
        )
        started = self.engine.start("missing-subkey-when", {})
        run_id = started["run_id"]
        # Producer omits `decision` key from output -> guarded MUST be skipped, NOT falsely executed!
        self._run_step(run_id, "producer", summary="done", output_data={"other_key": "ok"})
        st = self.engine.get_status(run_id)
        by_id = {s["step_id"]: s for s in st["steps"]}
        self.assertEqual(by_id["guarded"]["status"], "skipped")
        self.assertEqual(st["status"], "completed")

    def test_runtime_output_schema_validation_and_escape_hatch(self) -> None:
        wf_file = self.paths.workflows_dir / "schema-check.yaml"
        wf_file.write_text(
            """
id: schema-check
name: Output Schema Enforcement
version: "1.0.0"
steps:
  - id: shorthand_step
    title: Shorthand Schema
    output_schema:
      count: integer
      score: number
      ok: boolean
      level: "low | medium | high"
      items: "list of findings"
      meta: "object (summary)"
    prompt: produce shorthand output
  - id: json_schema_step
    title: JSON Schema Style
    needs: [shorthand_step]
    output_schema:
      type: object
      required: [status, total]
      additionalProperties: false
      properties:
        status:
          type: string
          enum: [pass, fail]
        total:
          type: integer
    prompt: produce json-schema output
""",
            encoding="utf-8",
        )
        started = self.engine.start("schema-check", {})
        run_id = started["run_id"]
        c1 = self.engine.step_start(run_id, "shorthand_step", worker="w1")["claim_id"]

        # Rejects undeclared key and wrong types
        with self.assertRaises(EngineError) as ctx1:
            self.engine.step_done(
                run_id,
                "shorthand_step",
                output_data={"wrong_field": 123, "count": "not_an_int"},
                claim_id=c1,
            )
        self.assertIn("wrong_field", str(ctx1.exception))
        self.assertIn("count", str(ctx1.exception))

        # Rejects bool passed as integer and invalid enum value
        with self.assertRaises(EngineError):
            self.engine.step_done(
                run_id, "shorthand_step", output_data={"count": True}, claim_id=c1
            )
        with self.assertRaises(EngineError):
            self.engine.step_done(
                run_id, "shorthand_step", output_data={"level": "extreme"}, claim_id=c1
            )

        # Also validates output.json written directly on disk when output_data is None
        art1 = Path(next(s for s in started["ready_steps"] if s["step_id"] == "shorthand_step")["artifact_path"])
        (art1 / "output.json").write_text(json.dumps({"count": "bad_disk"}), encoding="utf-8")
        with self.assertRaises(EngineError):
            self.engine.step_done(run_id, "shorthand_step", summary="from disk", claim_id=c1)
        (art1 / "output.json").unlink()

        # Valid output passes cleanly
        self.engine.step_done(
            run_id,
            "shorthand_step",
            summary="valid",
            output_data={
                "count": 2,
                "score": 9.5,
                "ok": True,
                "level": "high",
                "items": ["a"],
                "meta": {"k": "v"},
            },
            claim_id=c1,
        )

        # JSON-Schema style rejects missing required field, wrong type, extra key, and None output
        c2 = self.engine.step_start(run_id, "json_schema_step", worker="w2")["claim_id"]
        with self.assertRaises(EngineError):
            self.engine.step_done(run_id, "json_schema_step", summary="no output", claim_id=c2)
        with self.assertRaises(EngineError):
            self.engine.step_done(
                run_id, "json_schema_step", output_data={"status": "pass"}, claim_id=c2
            )
        with self.assertRaises(EngineError):
            self.engine.step_done(
                run_id,
                "json_schema_step",
                output_data={"status": "pass", "total": 1, "extra": 9},
                claim_id=c2,
            )

        # validate_output=False escape hatch bypasses validation and logs audit flag
        res = self.engine.step_done(
            run_id,
            "json_schema_step",
            output_data={"anything": True},
            claim_id=c2,
            validate_output=False,
        )
        self.assertEqual(res["run_status"], "completed")
        st = self.engine.get_status(run_id, include_events=True)
        ev = next(
            e for e in st["events"] if e["event_type"] == "step_completed" and e["step_id"] == "json_schema_step"
        )
        self.assertTrue(ev["payload"].get("output_validation_skipped"))

    def test_step_timeout_enforcement_blocks_late_done_and_sweeps(self) -> None:
        wf_file = self.paths.workflows_dir / "timeout-strict.yaml"
        wf_file.write_text(
            """
id: timeout-strict
name: Timeout Strict
version: "1.0.0"
execution_mode: router_managed
steps:
  - id: no_retry_step
    title: No Retry
    timeout_sec: 60
    max_retries: 0
    prompt: run fast
  - id: retry_step
    title: With Retry
    timeout_sec: 60
    max_retries: 1
    prompt: run with retry
""",
            encoding="utf-8",
        )
        started = self.engine.start("timeout-strict", {})
        run_id = started["run_id"]
        c_no = self.engine.step_start(run_id, "no_retry_step", worker="w-slow-1")["claim_id"]
        c_re = self.engine.step_start(run_id, "retry_step", worker="w-slow-2")["claim_id"]

        # Advance past 60s timeout
        self.clock.advance(90)

        # 1. Late step_done on overdue step MUST be rejected AND persist the timeout transition
        with self.assertRaises(EngineConflictError) as ctx:
            self.engine.step_done(run_id, "no_retry_step", summary="too late", claim_id=c_no)
        self.assertIn("已超时", str(ctx.exception))

        st = self.engine.get_status(run_id, include_events=True, readonly=True)
        by_id = {s["step_id"]: s for s in st["steps"]}
        self.assertEqual(by_id["no_retry_step"]["status"], "failed")
        self.assertTrue(by_id["no_retry_step"]["timed_out"])
        self.assertIsNone(by_id["no_retry_step"]["claim_id"])
        # retry_step was also swept during advance -> requeued to pending with cleared claim_id!
        self.assertEqual(by_id["retry_step"]["status"], "pending")
        self.assertTrue(by_id["retry_step"]["timed_out"])
        self.assertIsNone(by_id["retry_step"]["claim_id"])

        # Stale worker on retry_step also rejected
        with self.assertRaises(EngineConflictError):
            self.engine.step_done(run_id, "retry_step", summary="stale retry", claim_id=c_re)

        # 2. sweep_timeouts() on a fresh run enforces overdue step automatically
        started2 = self.engine.start("timeout-strict", {})
        run_id2 = started2["run_id"]
        self.engine.step_start(run_id2, "no_retry_step", worker="w-sweep")
        self.clock.advance(75)
        swept = self.engine.sweep_timeouts()
        self.assertEqual(len(swept), 1)
        self.assertEqual(swept[0]["run_id"], run_id2)
        self.assertEqual(swept[0]["step_id"], "no_retry_step")
        self.assertEqual(swept[0]["step_status"], "failed")

    def test_graceful_pause_draining_allows_inflight_and_blocks_new_dispatch(self) -> None:
        started = self.engine.start("service-health-audit", {"service_name": "drain.svc"})
        run_id = started["run_id"]
        c_topo = self.engine.step_start(run_id, "topo_audit", worker="w-topo")["claim_id"]

        # Pause while topo_audit is running and traffic_host_audit is still pending
        p_res = self.engine.pause(run_id, reason="maintenance")
        self.assertEqual(p_res["draining_steps"], ["topo_audit"])

        # next() refuses to dispatch new pending steps while paused
        self.assertEqual(self.engine.next(run_id)["ready_steps"], [])
        # step_start on pending step refused while paused
        with self.assertRaises(EngineError):
            self.engine.step_start(run_id, "traffic_host_audit", worker="w-traffic")
        # step_done on pending step refused even with force=True while paused
        with self.assertRaises(EngineError):
            self.engine.step_done(run_id, "traffic_host_audit", summary="nope", force=True)

        # Already-running topo_audit finishes cleanly while paused and preserves output/artifacts!
        done = self.engine.step_done(
            run_id,
            "topo_audit",
            summary="drained ok",
            output_data={"anti_affinity_ok": True},
            claim_id=c_topo,
        )
        self.assertEqual(done["step_status"], "completed")
        self.assertEqual(done["run_status"], "paused")
        self.assertEqual(done["ready_steps"], [])

        st = self.engine.get_status(run_id, include_events=True, readonly=True)
        topo = next(s for s in st["steps"] if s["step_id"] == "topo_audit")
        self.assertEqual(topo["status"], "completed")
        self.assertEqual(topo["output"], {"anti_affinity_ok": True})

        # Already-running step can also step_fail cleanly while paused
        self.engine.resume(run_id)
        c_tr = self.engine.step_start(run_id, "traffic_host_audit", worker="w-tr")["claim_id"]
        self.engine.pause(run_id, reason="drain fail test")
        fail_res = self.engine.step_fail(run_id, "traffic_host_audit", error="transient", claim_id=c_tr)
        self.assertTrue(fail_res["retry_scheduled"])
        self.assertEqual(fail_res["run_status"], "paused")

        # Resume unblocks traffic_host_audit immediately
        resumed = self.engine.resume(run_id)
        self.assertEqual(resumed["status"], "running")
        self.assertEqual(resumed["ready_steps"], ["traffic_host_audit"])

    def test_dry_run_rerun_artifacts_and_reopen_refresh_spec(self) -> None:
        wf_file = self.paths.workflows_dir / "ops-demo.yaml"
        wf_file.write_text(
            """
id: ops-demo
name: Ops Demo
version: "1.0.0"
inputs:
  repo:
    type: string
    required: true
defaults:
  model: claude-sonnet-4-5
  cwd: "{{ inputs.repo }}"
  machine: remote-node-a
steps:
  - id: step_a
    title: Step A
    prompt: "Check v1 on {{ inputs.repo }}"
  - id: step_b
    title: Step B
    needs: [step_a]
    prompt: "Follow-up {{ steps.step_a.summary }}"
""",
            encoding="utf-8",
        )

        # 1. dry_run_start validates & resolves prompts/cwd/model/machine without creating DB
        self.assertFalse(self.paths.db_path.exists())
        plan = self.engine.dry_run_start("ops-demo", {"repo": "/srv/app"})
        self.assertTrue(plan["dry_run"])
        self.assertFalse(self.paths.db_path.exists())
        self.assertEqual(len(plan["ready_steps"]), 1)
        s0 = plan["ready_steps"][0]
        self.assertEqual(s0["rendered_prompt"], "Check v1 on /srv/app")
        self.assertEqual(s0["model"], "claude-sonnet-4-5")
        self.assertEqual(s0["cwd"], "/srv/app")
        self.assertEqual(s0["machine"], "remote-node-a")

        # 2. Real start + artifact + list_artifacts
        started = self.engine.start("ops-demo", {"repo": "/srv/app"})
        run_id = started["run_id"]
        c_a = self.engine.step_start(run_id, "step_a", worker="w1")["claim_id"]
        art_a = Path(started["ready_steps"][0]["artifact_path"])
        (art_a / "notes.md").write_text("# report\n", encoding="utf-8")
        self.engine.step_done(run_id, "step_a", summary="v1 done", output_data={"ok": True}, claim_id=c_a)

        arts = self.engine.list_artifacts(run_id, step_id="step_a")
        self.assertEqual(len(arts["steps"]), 1)
        names = [f["name"] for f in arts["steps"][0]["files"]]
        self.assertEqual(names, ["notes.md", "output.json"])

        # 3. Edit YAML on disk & reopen with refresh_spec=True
        wf_file.write_text(
            wf_file.read_text(encoding="utf-8")
            .replace('version: "1.0.0"', 'version: "1.1.0"')
            .replace("Check v1 on", "Check v2 on"),
            encoding="utf-8",
        )
        ro = self.engine.reopen(run_id, "step_a", reason="fix prompt", refresh_spec=True)
        self.assertTrue(ro["spec_refreshed"])
        self.assertTrue(ro["spec_drift"]["has_drift"])
        self.assertEqual(ro["spec_drift"]["version"], {"from": "1.0.0", "to": "1.1.0"})
        self.assertEqual(ro["spec_drift"]["modified_steps"][0]["step_id"], "step_a")
        nxt = self.engine.next(run_id)
        self.assertIn("Check v2 on /srv/app", nxt["ready_steps"][0]["rendered_prompt"])

        # 4. rerun launches a brand new run with identical workflow & inputs
        reran = self.engine.rerun(run_id)
        self.assertNotEqual(reran["run_id"], run_id)
        self.assertEqual(reran["rerun_of"], run_id)
        self.assertEqual(reran["inputs"], {"repo": "/srv/app"})

    def test_explicit_home_sandbox_ignores_ambient_collie_env_vars(self) -> None:
        sandbox_home = self.tmp / "isolated-home"
        external = self.tmp / "external-live"
        with mock.patch.dict(
            os.environ,
            {
                "COLLIE_HOME": str(external / ".collie"),
                "COLLIE_DIR": str(external / ".collie"),
                "COLLIE_WF_STATE_DIR": str(external / "state"),
                "COLLIE_WF_WORKFLOWS_DIR": str(external / "workflows"),
            },
            clear=False,
        ):
            p = resolve_paths(home=sandbox_home)
            self.assertEqual(p.collie_dir, (sandbox_home / ".collie").resolve())
            self.assertEqual(p.state_dir, (sandbox_home / ".collie" / "workflow-runner").resolve())
            self.assertEqual(p.workflows_dir, (sandbox_home / ".collie" / "workflows").resolve())
            cfg = load_config(p)
            self.assertEqual(cfg.workflows_dir, p.workflows_dir)
            self.assertFalse(external.exists())

        # Case 2: sandbox default workflows_dir equals COLLIE_WF_WORKFLOWS_DIR,
        # while sandbox config.json specifies another directory -> sandbox config.json MUST win.
        sandbox_cfg_wf = sandbox_home / "custom-wfs"
        sandbox_cfg_wf.mkdir(parents=True, exist_ok=True)
        sandbox_default_wf = (sandbox_home / ".collie" / "workflows").resolve()
        sandbox_state = sandbox_home / ".collie" / "workflow-runner"
        sandbox_state.mkdir(parents=True, exist_ok=True)
        (sandbox_state / "config.json").write_text(
            json.dumps({"workflows_dir": str(sandbox_cfg_wf)}) + "\n",
            encoding="utf-8",
        )
        with mock.patch.dict(
            os.environ,
            {"COLLIE_WF_WORKFLOWS_DIR": str(sandbox_default_wf)},
            clear=False,
        ):
            p2 = resolve_paths(home=sandbox_home)
            self.assertEqual(p2.workflows_dir_source, "sandbox")
            cfg2 = load_config(p2)
            self.assertEqual(cfg2.workflows_dir, sandbox_cfg_wf.resolve())

        # Case 3: ambient COLLIE_WF_WORKFLOWS_DIR points to a circular symlink loop ->
        # explicit sandbox never resolves or fails on the ignored env path.
        loop_a = self.tmp / "sym-loop-a"
        loop_b = self.tmp / "sym-loop-b"
        os.symlink(loop_b, loop_a)
        os.symlink(loop_a, loop_b)
        with mock.patch.dict(
            os.environ,
            {"COLLIE_WF_WORKFLOWS_DIR": str(loop_a)},
            clear=False,
        ):
            p3 = resolve_paths(home=sandbox_home)
            cfg3 = load_config(p3)
            self.assertEqual(cfg3.workflows_dir, sandbox_cfg_wf.resolve())

        # Case 4: explicit workflows_dir=... takes precedence over both config.json and env
        explicit_wf = self.tmp / "explicit-wfs"
        explicit_wf.mkdir(parents=True, exist_ok=True)
        with mock.patch.dict(
            os.environ,
            {"COLLIE_WF_WORKFLOWS_DIR": str(loop_a)},
            clear=False,
        ):
            p4 = resolve_paths(home=sandbox_home, workflows_dir=explicit_wf)
            self.assertEqual(p4.workflows_dir_source, "explicit")
            cfg4 = load_config(p4)
            self.assertEqual(cfg4.workflows_dir, explicit_wf.resolve())

    def test_p2_reopen_refresh_spec_reports_stall_timeout_sec_drift(self) -> None:
        wf_path = self.paths.workflows_dir / "p2-stall-drift.yaml"
        wf_path.write_text(
            """
id: p2-stall-drift
name: Stall Drift Test
version: "1.0.0"
execution_mode: autonomous
steps:
  - id: s1
    title: Step 1
    type: agent
    stall_timeout_sec: 900
    prompt: "do work"
""",
            encoding="utf-8",
        )
        eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        rid = eng.start("p2-stall-drift", {})["run_id"]
        c1 = eng.step_start(rid, "s1", worker="w-1")
        eng.step_done(rid, "s1", summary="done", claim_id=c1["claim_id"])

        # Change ONLY `stall_timeout_sec` in the workflow file
        wf_path.write_text(
            """
id: p2-stall-drift
name: Stall Drift Test
version: "1.0.0"
execution_mode: autonomous
steps:
  - id: s1
    title: Step 1
    type: agent
    stall_timeout_sec: 120
    prompt: "do work"
""",
            encoding="utf-8",
        )
        res = eng.reopen(rid, "s1", reason="tighten stall timeout", refresh_spec=True)
        drift = res["spec_drift"]
        self.assertTrue(drift["has_drift"])
        self.assertEqual(
            drift["modified_steps"],
            [{"step_id": "s1", "changed_fields": ["stall_timeout_sec"]}],
        )


if __name__ == "__main__":
    unittest.main()

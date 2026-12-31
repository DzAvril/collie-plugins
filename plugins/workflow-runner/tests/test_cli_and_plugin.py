"""End-to-end tests for `collie-wf` CLI, `update.py`, and `status.py`."""

from __future__ import annotations

import io
import json
import os
import shutil
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

import status as plugin_status
import update as plugin_update
import wf_cli

REPO_ROOT = Path(__file__).resolve().parent.parent


class TestCLIAndPluginHooks(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="wf-cli-test-"))
        self.home = self.tmp / "home"
        self.home.mkdir(parents=True, exist_ok=True)
        collie_dir = self.home / ".collie"
        self.env_patch = mock.patch.dict(
            os.environ,
            {
                "HOME": str(self.home),
                "COLLIE_HOME": str(collie_dir),
                "COLLIE_DIR": str(collie_dir),
                "COLLIE_WF_STATE_DIR": str(collie_dir / "workflow-runner"),
                "COLLIE_WF_WORKFLOWS_DIR": str(collie_dir / "workflows"),
                "COLLIE_HUB_URL": "",
            },
            clear=False,
        )
        self.env_patch.start()

    def tearDown(self) -> None:
        self.env_patch.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _run_cli(self, *argv: str) -> tuple[int, str, str]:
        out = io.StringIO()
        err = io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            rc = wf_cli.main(list(argv))
        return rc, out.getvalue(), err.getvalue()

    def test_update_installs_wrapper_seeds_workflow_and_preserves_edits(self) -> None:
        res = plugin_update.install_or_update(plugin_dir=REPO_ROOT)
        self.assertTrue(res["ok"])
        cli_bin = Path(res["cli_bin"])
        self.assertTrue(cli_bin.is_file())
        self.assertTrue(os.access(cli_bin, os.X_OK))
        # Ensure CLI wrapper dynamically resolves HOME with zero hardcoded user paths
        wrapper_text = cli_bin.read_text(encoding="utf-8")
        self.assertIn("${HOME}", wrapper_text)
        self.assertNotIn(str(self.home), wrapper_text)
        self.assertNotIn("/Users/", wrapper_text)

        wf_path = self.home / ".collie" / "workflows" / "service-health-audit.yaml"
        self.assertTrue(wf_path.is_file())

        # Edit workflow file and re-run update -> must NOT overwrite
        marker = "# user custom comment\n"
        wf_path.write_text(marker + wf_path.read_text(encoding="utf-8"), encoding="utf-8")
        res2 = plugin_update.install_or_update(plugin_dir=REPO_ROOT)
        self.assertEqual(res2["seeded_workflows"], [])
        self.assertTrue(wf_path.read_text(encoding="utf-8").startswith(marker))

        # status.py reports stopped (exit 3) with valid workflow stats before daemon start
        payload, rc = plugin_status.build_status()
        self.assertEqual(rc, 3)
        self.assertEqual(payload["state"], "stopped")
        self.assertNotIn("web_url", payload)
        self.assertEqual(payload["workflow_count"], 6)
        self.assertIn("6 个工作流", payload["summary"])

    def test_cli_full_lifecycle_all_commands(self) -> None:
        plugin_update.install_or_update(plugin_dir=REPO_ROOT)

        rc, out, _ = self._run_cli("ls", "--json")
        self.assertEqual(rc, 0)
        wf_ids = {w["id"] for w in json.loads(out)["workflows"]}
        self.assertIn("service-health-audit", wf_ids)
        self.assertIn("code-change-review-loop", wf_ids)
        self.assertEqual(len(wf_ids), 6)

        # CLI input & status validation guards
        self.assertEqual(self._run_cli("runs", "--status", "invalid_status_xyz")[0], 1)
        self.assertEqual(self._run_cli("start", "service-health-audit", "service_name=")[0], 1)
        self.assertEqual(
            self._run_cli("start", "service-health-audit", "service_name=a.b", "--run-id", "../escaped")[0], 1
        )

        rc, out, _ = self._run_cli("inspect", "service-health-audit")
        self.assertEqual(rc, 0)
        self.assertIn("delivery_gate", out)

        rc, out, _ = self._run_cli("validate", "--json")
        self.assertEqual(rc, 0)
        self.assertTrue(json.loads(out)["ok"])

        rc, out, _ = self._run_cli("doctor", "--json")
        self.assertEqual(rc, 0)
        self.assertTrue(json.loads(out)["ok"])

        # Start run
        rc, out, _ = self._run_cli(
            "start",
            "service-health-audit",
            "service_name=payments-api",
            "window_days=7",
            "--json",
        )
        self.assertEqual(rc, 0)
        start_data = json.loads(out)
        run_id = start_data["run_id"]
        self.assertEqual(len(start_data["ready_steps"]), 2)

        # Next
        rc, out, _ = self._run_cli("next", run_id, "--json")
        self.assertEqual(rc, 0)
        self.assertEqual(len(json.loads(out)["ready_steps"]), 2)

        # Start + fail once (requeued) + complete (with mandatory --claim-id!)
        rc, out, _ = self._run_cli("step-start", run_id, "topo_audit", "--worker", "w1", "--json")
        self.assertEqual(rc, 0)
        claim1 = json.loads(out)["claim_id"]

        # Omitting --claim-id without --force MUST fail
        self.assertEqual(self._run_cli("step-fail", run_id, "topo_audit", "--error", "no-claim")[0], 1)
        self.assertEqual(self._run_cli("step-done", run_id, "topo_audit", "--summary", "no-claim")[0], 1)

        rc, out, _ = self._run_cli(
            "step-fail", run_id, "topo_audit", "--error", "transient", "--claim-id", claim1, "--json"
        )
        self.assertEqual(rc, 0)
        self.assertTrue(json.loads(out)["retry_scheduled"])

        rc, out, _ = self._run_cli("step-start", run_id, "topo_audit", "--worker", "w2", "--json")
        self.assertEqual(rc, 0)
        claim2 = json.loads(out)["claim_id"]
        # Stale claim1 MUST fail
        self.assertEqual(
            self._run_cli("step-done", run_id, "topo_audit", "--summary", "stale", "--claim-id", claim1)[0],
            1,
        )
        self.assertEqual(
            self._run_cli(
                "step-done",
                run_id,
                "topo_audit",
                "--summary",
                "topo ok",
                "--claim-id",
                claim2,
                "--output-json",
                '{"anti_affinity_ok": true}',
            )[0],
            0,
        )
        # Explicit --force allows manual settlement on pending step and records audit event
        self.assertEqual(
            self._run_cli("step-done", run_id, "traffic_host_audit", "--summary", "traffic ok", "--force")[0],
            0,
        )
        rc, out, _ = self._run_cli("step-start", run_id, "risk_synthesis", "--worker", "w-synth", "--json")
        self.assertEqual(rc, 0)
        claim_synth = json.loads(out)["claim_id"]
        self.assertEqual(
            self._run_cli(
                "step-done",
                run_id,
                "risk_synthesis",
                "--summary",
                "p0=0 p1=1",
                "--claim-id",
                claim_synth,
                "--output-json",
                '{"p0_count": 0, "p1_count": 1}',
            )[0],
            0,
        )

        # status.py now reflects active_runs=1 and waiting_gates=1 (daemon stopped -> exit 3)
        st_payload, st_rc = plugin_status.build_status()
        self.assertEqual(st_rc, 3)
        self.assertEqual(st_payload["active_runs"], 1)
        self.assertEqual(st_payload["waiting_gates"], 1)
        self.assertIn("待拍板卡点 1", st_payload["summary"])

        # Gate decide
        rc, out, _ = self._run_cli(
            "gate-decide",
            run_id,
            "delivery_gate",
            "--choice",
            "仅本地归档报告",
            "--note",
            "验收通过",
            "--json",
        )
        self.assertEqual(rc, 0)
        self.assertEqual(json.loads(out)["ready_steps"], ["archive_deliver"])

        # Complete archive_deliver
        rc, out, _ = self._run_cli("step-start", run_id, "archive_deliver", "--worker", "w-arch", "--json")
        self.assertEqual(rc, 0)
        claim_arch = json.loads(out)["claim_id"]
        rc, out, _ = self._run_cli(
            "step-done",
            run_id,
            "archive_deliver",
            "--summary",
            "归档完成",
            "--claim-id",
            claim_arch,
            "--json",
        )
        self.assertEqual(rc, 0)
        self.assertEqual(json.loads(out)["run_status"], "completed")

        # render-steps
        rc, out, _ = self._run_cli("render-steps", run_id)
        self.assertEqual(rc, 0)
        self.assertIn("```steps", out)
        self.assertIn("[x] 本地归档与交付结案|归档完成", out)

        # reopen + pause + resume + cancel + runs + status --events + rm
        self.assertEqual(self._run_cli("reopen", run_id, "archive_deliver")[0], 0)
        self.assertEqual(self._run_cli("pause", run_id)[0], 0)
        self.assertEqual(self._run_cli("resume", run_id)[0], 0)
        self.assertEqual(self._run_cli("cancel", run_id, "--reason", "cleanup")[0], 0)

        rc, out, _ = self._run_cli("status", run_id, "--events", "--json")
        self.assertEqual(rc, 0)
        self.assertGreaterEqual(len(json.loads(out)["events"]), 10)

        rc, out, _ = self._run_cli("runs", "--status", "cancelled", "--json")
        self.assertEqual(rc, 0)
        self.assertEqual(json.loads(out)["count"], 1)

        rc, out, _ = self._run_cli("rm", run_id, "--json")
        self.assertEqual(rc, 0)
        self.assertTrue(json.loads(out)["deleted"])

    def test_status_reports_error_on_invalid_workflow_yaml(self) -> None:
        plugin_update.install_or_update(plugin_dir=REPO_ROOT)
        bad_wf = self.home / ".collie" / "workflows" / "broken.yaml"
        bad_wf.write_text("id: broken\nname: Broken\nsteps:\n  - id: a\n    needs: [a]\n    prompt: loop\n", encoding="utf-8")
        payload, rc = plugin_status.build_status()
        self.assertEqual(rc, 1)
        self.assertEqual(payload["state"], "error")
        self.assertEqual(payload["invalid_workflow_count"], 1)

    def test_cli_wake_sync_dry_run_rerun_artifacts_refresh_spec_events_doctor_and_state_dir(self) -> None:
        import http.server
        import threading

        plugin_update.install_or_update(plugin_dir=REPO_ROOT)

        # 1. Mock loopback Hub to verify CLI -> Router wake sync & --no-notify
        received: list[tuple[str, dict]] = []

        class _MockHub(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args) -> None:  # noqa: A002
                return

            def do_POST(self) -> None:
                size = int(self.headers.get("Content-Length") or "0")
                raw = self.rfile.read(size) if size > 0 else b"{}"
                received.append((self.path, json.loads(raw.decode("utf-8"))))
                resp = json.dumps({"ok": True, "trigger": f"t{len(received)}"}).encode("utf-8")
                self.send_response(202)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(resp)))
                self.end_headers()
                self.wfile.write(resp)

        hub = http.server.HTTPServer(("127.0.0.1", 0), _MockHub)
        hub_port = int(hub.server_address[1])
        t = threading.Thread(target=hub.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        t.start()
        self.addCleanup(lambda: (hub.shutdown(), hub.server_close(), t.join(timeout=2)))
        (self.home / ".collie" / "addr").write_text(f"127.0.0.1:{hub_port}\n", encoding="utf-8")

        # 2. Isolated sandbox via --state-dir (both before and after subcommand)
        sandbox_state = self.tmp / "isolated-state"
        sandbox_state.mkdir(parents=True, exist_ok=True)
        # doctor MUST fail when config.json is missing in sandbox_state!
        rc, out, _ = self._run_cli("--state-dir", str(sandbox_state), "doctor", "--json")
        self.assertEqual(rc, 1)
        doc_data = json.loads(out)
        self.assertFalse(doc_data["ok"])
        cfg_chk = next(c for c in doc_data["checks"] if c["name"] == "config")
        self.assertFalse(cfg_chk["ok"])
        self.assertIn("missing config.json", cfg_chk["detail"])
        eng_chk = next(c for c in doc_data["checks"] if c["name"] == "engines")
        self.assertTrue(eng_chk["ok"])

        # Write valid config.json in sandbox_state -> doctor passes
        (sandbox_state / "config.json").write_text('{"default_worker_kind": "antigravity"}\n', encoding="utf-8")
        rc, out, _ = self._run_cli("doctor", "--state-dir", str(sandbox_state), "--json")
        self.assertEqual(rc, 0, out)
        self.assertTrue(json.loads(out)["ok"])

        # 3. start --dry-run does NOT create DB or wake Router
        rc, out, _ = self._run_cli(
            "start", "service-health-audit", "service_name=dry.svc", "--dry-run", "--state-dir", str(sandbox_state)
        )
        self.assertEqual(rc, 0)
        self.assertIn("[DRY-RUN]", out)
        self.assertIn("dry.svc", out)
        self.assertFalse((sandbox_state / "state.db").exists())
        self.assertEqual(len(received), 0)

        # 4. start with --no-notify skips Router wake
        rc, out, _ = self._run_cli(
            "start",
            "service-health-audit",
            "service_name=cli.svc",
            "--no-notify",
            "--state-dir",
            str(sandbox_state),
            "--json",
        )
        self.assertEqual(rc, 0, out)
        run1 = json.loads(out)["run_id"]
        self.assertEqual(len(received), 0)

        # 5. start WITHOUT --no-notify wakes Router!
        rc, out, _ = self._run_cli(
            "start", "service-health-audit", "service_name=wake.svc", "--state-dir", str(sandbox_state), "--json"
        )
        self.assertEqual(rc, 0, out)
        s_data = json.loads(out)
        run2 = s_data["run_id"]
        self.assertTrue(s_data["hook"]["dispatched"])
        self.assertEqual(received[-1][1]["meta"]["action"], "start")

        # 6. step-done validates output_schema & supports --no-validate-output
        rc, out, _ = self._run_cli(
            "step-start", run2, "topo_audit", "--worker", "w-cli", "--state-dir", str(sandbox_state), "--json"
        )
        claim = json.loads(out)["claim_id"]
        rc, _, err = self._run_cli(
            "step-done",
            run2,
            "topo_audit",
            "--claim-id",
            claim,
            "--output-json",
            '{"bad_key": 1}',
            "--state-dir",
            str(sandbox_state),
        )
        self.assertEqual(rc, 1)
        self.assertIn("output_schema", err)

        rc, out, _ = self._run_cli(
            "step-done",
            run2,
            "topo_audit",
            "--claim-id",
            claim,
            "--output-json",
            '{"bad_key": 1}',
            "--no-validate-output",
            "--summary",
            "escaped ok",
            "--state-dir",
            str(sandbox_state),
        )
        self.assertEqual(rc, 0)

        # 7. artifacts command lists output.json and path
        rc, out, _ = self._run_cli("artifacts", run2, "topo_audit", "--state-dir", str(sandbox_state))
        self.assertEqual(rc, 0)
        self.assertIn("output.json", out)

        # 8. pause + resume wakes Router; reopen --refresh-spec wakes Router & reports drift; gate-decide wakes Router
        self.assertEqual(
            self._run_cli("pause", run2, "--reason", "check-events", "--state-dir", str(sandbox_state))[0], 0
        )
        rc, out, _ = self._run_cli("resume", run2, "--state-dir", str(sandbox_state), "--json")
        self.assertEqual(rc, 0)
        self.assertTrue(json.loads(out)["hook"]["dispatched"])
        self.assertEqual(received[-1][1]["meta"]["action"], "resume")

        wf_path = self.home / ".collie" / "workflows" / "service-health-audit.yaml"
        wf_path.write_text(
            wf_path.read_text(encoding="utf-8").replace('version: "1.0.0"', 'version: "1.0.1"'),
            encoding="utf-8",
        )
        rc, out, _ = self._run_cli(
            "reopen",
            run2,
            "topo_audit",
            "--reason",
            "reload yaml",
            "--refresh-spec",
            "--state-dir",
            str(sandbox_state),
        )
        self.assertEqual(rc, 0, out)
        self.assertIn("1.0.0 -> 1.0.1", out)
        self.assertEqual(received[-1][1]["meta"]["action"], "reopen")

        # Complete steps to gate & test gate-decide wake + status --events payload details
        self.assertEqual(
            self._run_cli("step-done", run2, "topo_audit", "--force", "--summary", "ok", "--state-dir", str(sandbox_state))[0],
            0,
        )
        self.assertEqual(
            self._run_cli("step-done", run2, "traffic_host_audit", "--force", "--summary", "ok", "--state-dir", str(sandbox_state))[0],
            0,
        )
        self.assertEqual(
            self._run_cli("step-done", run2, "risk_synthesis", "--force", "--summary", "ok", "--state-dir", str(sandbox_state))[0],
            0,
        )
        rc, out, _ = self._run_cli(
            "gate-decide",
            run2,
            "delivery_gate",
            "--choice",
            "中止不归档",
            "--expected-generation",
            "1",
            "--note",
            "cli note",
            "--state-dir",
            str(sandbox_state),
        )
        self.assertEqual(rc, 0, out)
        self.assertEqual(received[-1][1]["meta"]["action"], "gate_decide")

        # status --events text output MUST display payload details (choice, note, reason, worker)
        rc, out, _ = self._run_cli("status", run2, "--events", "--state-dir", str(sandbox_state))
        self.assertEqual(rc, 0)
        self.assertIn("choice='中止不归档'", out)
        self.assertIn("reason='check-events'", out)
        self.assertIn("reason='reload yaml'", out)
        self.assertIn("worker='w-cli'", out)

        # 9. rerun launches new run with same workflow & inputs, respecting --no-notify
        before_hooks = len(received)
        rc, out, _ = self._run_cli("rerun", run1, "--no-notify", "--state-dir", str(sandbox_state), "--json")
        self.assertEqual(rc, 0, out)
        rerun_data = json.loads(out)
        self.assertEqual(rerun_data["rerun_of"], run1)
        self.assertEqual(rerun_data["inputs"]["service_name"], "cli.svc")
        self.assertEqual(len(received), before_hooks)

        # 10. P0 daemon dispatcher verification: CLI suppresses `action=start` for `autonomous`
        # ONLY when a verified live daemon for the SAME state_dir confirms `dispatcher_active=True`.
        import fcntl
        import subprocess
        import sys
        import service as svc_mod
        from workflow_runner.paths import resolve_paths

        (self.home / ".collie" / "workflows" / "manual-demo.yaml").write_text(
            "id: manual-demo\n"
            "name: Manual Demo\n"
            "version: '1.0.0'\n"
            "execution_mode: router_managed\n"
            "steps:\n"
            "  - id: s1\n"
            "    title: Step 1\n"
            "    prompt: do work\n",
            encoding="utf-8",
        )
        # 10a. Only instance.lock held (no verified live daemon) MUST NOT suppress start hook
        lock_file = sandbox_state / "instance.lock"
        lock_fd = os.open(lock_file, os.O_RDWR | os.O_CREAT, 0o600)
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            before_lock_only = len(received)
            rc, out, _ = self._run_cli(
                "start",
                "service-health-audit",
                "service_name=lockonly.svc",
                "--state-dir",
                str(sandbox_state),
                "--json",
            )
            self.assertEqual(rc, 0, out)
            lock_data = json.loads(out)
            self.assertTrue(lock_data["hook"]["dispatched"])
            self.assertEqual(len(received), before_lock_only + 1)
            self.assertEqual(received[-1][1]["meta"]["action"], "start")
        finally:
            fcntl.flock(lock_fd, fcntl.LOCK_UN)
            os.close(lock_fd)

        # Configure a clean isolated daemon state dir on ephemeral port=0 with dummy COLLIE_BIN
        daemon_state = self.tmp / "daemon-state"
        daemon_state.mkdir(parents=True, exist_ok=True)
        (daemon_state / "config.json").write_text(
            json.dumps({"port": 0, "default_worker_kind": "antigravity"}) + "\n",
            encoding="utf-8",
        )
        daemon_env_base = dict(os.environ)
        daemon_env_base["COLLIE_WF_STATE_DIR"] = str(daemon_state)
        daemon_env_base["COLLIE_WF_WORKFLOWS_DIR"] = str(self.home / ".collie" / "workflows")
        daemon_env_base["COLLIE_BIN"] = "/bin/true"

        # 10b. Live daemon started with COLLIE_WF_DISPATCHER=off while CLI has NO env var set:
        # /health reports dispatcher_active=False -> CLI MUST NOT suppress start hook!
        env_off = dict(daemon_env_base)
        env_off["COLLIE_WF_DISPATCHER"] = "off"
        start_off = subprocess.run(
            [sys.executable, str(REPO_ROOT / "service.py"), "start"],
            capture_output=True,
            text=True,
            env=env_off,
            check=False,
        )
        self.assertEqual(start_off.returncode, 0, start_off.stderr or start_off.stdout)
        try:
            st_paths = resolve_paths(
                home=self.home,
                collie_dir=self.home / ".collie",
                state_dir=daemon_state,
                workflows_dir=self.home / ".collie" / "workflows",
            )
            self.assertFalse(svc_mod.is_dispatcher_active(st_paths))
            before_off = len(received)
            rc, out, _ = self._run_cli(
                "start",
                "service-health-audit",
                "service_name=dispoff.svc",
                "--state-dir",
                str(daemon_state),
                "--json",
            )
            self.assertEqual(rc, 0, out)
            off_data = json.loads(out)
            self.assertTrue(off_data["hook"]["dispatched"])
            self.assertEqual(len(received), before_off + 1)
            self.assertEqual(received[-1][1]["meta"]["action"], "start")
        finally:
            subprocess.run(
                [sys.executable, str(REPO_ROOT / "service.py"), "stop"],
                capture_output=True,
                text=True,
                env=env_off,
                check=False,
            )

        # 10c. Live daemon started with Dispatcher ON -> /health reports dispatcher_active=True:
        # CLI suppresses start hook for `autonomous`, while STILL dispatching for `router_managed`.
        daemon_on_state = self.tmp / "daemon-on-state"
        daemon_on_state.mkdir(parents=True, exist_ok=True)
        (daemon_on_state / "config.json").write_text(
            json.dumps({"port": 0, "default_worker_kind": "antigravity"}) + "\n",
            encoding="utf-8",
        )
        env_on = dict(daemon_env_base)
        env_on["COLLIE_WF_STATE_DIR"] = str(daemon_on_state)
        env_on.pop("COLLIE_WF_DISPATCHER", None)
        start_on = subprocess.run(
            [sys.executable, str(REPO_ROOT / "service.py"), "start"],
            capture_output=True,
            text=True,
            env=env_on,
            check=False,
        )
        self.assertEqual(start_on.returncode, 0, start_on.stderr or start_on.stdout)
        try:
            st_paths = resolve_paths(
                home=self.home,
                collie_dir=self.home / ".collie",
                state_dir=daemon_on_state,
                workflows_dir=self.home / ".collie" / "workflows",
            )
            self.assertTrue(svc_mod.is_dispatcher_active(st_paths))
            before_auto = len(received)
            rc, out, _ = self._run_cli(
                "start",
                "service-health-audit",
                "service_name=auto.svc",
                "--state-dir",
                str(daemon_on_state),
                "--json",
            )
            self.assertEqual(rc, 0, out)
            auto_data = json.loads(out)
            self.assertFalse(auto_data["hook"]["dispatched"])
            self.assertTrue(auto_data["hook"]["skipped"])
            self.assertEqual(auto_data["hook"]["reason"], "autonomous_suppressed")
            self.assertFalse(
                any(
                    body.get("meta", {}).get("action") == "start"
                    and body.get("meta", {}).get("run_id") == auto_data["run_id"]
                    for _, body in received[before_auto:]
                )
            )

            # router_managed workflow under the same active daemon still notifies Router on start
            before_man = len(received)
            rc, out, _ = self._run_cli(
                "start",
                "manual-demo",
                "--state-dir",
                str(daemon_on_state),
                "--json",
            )
            self.assertEqual(rc, 0, out)
            man_data = json.loads(out)
            self.assertTrue(man_data["hook"]["dispatched"])
            self.assertTrue(
                any(
                    body.get("meta", {}).get("action") == "start"
                    and body.get("meta", {}).get("run_id") == man_data["run_id"]
                    for _, body in received[before_man:]
                )
            )
        finally:
            subprocess.run(
                [sys.executable, str(REPO_ROOT / "service.py"), "stop"],
                capture_output=True,
                text=True,
                env=env_on,
                check=False,
            )

    def test_cli_gate_decide_expected_generation_and_value_choice_consistency(self) -> None:
        plugin_update.install_or_update(plugin_dir=REPO_ROOT)
        wf_path = self.home / ".collie" / "workflows" / "cli-gate-gen.yaml"
        wf_path.write_text(
            """
id: cli-gate-gen
name: CLI Gate Gen & Value
version: "1.0.0"
execution_mode: router_managed
steps:
  - id: prep
    title: Prep
    type: agent
    prompt: "prep"
  - id: g
    title: Gate
    type: gate
    needs: [prep]
    options:
      - label: 批准交付
        value: approve
      - label: 暂缓搁置
        value: defer
  - id: ship
    title: Ship
    type: agent
    needs: [g]
    when: "{{ steps.g.choice == 'approve' }}"
    prompt: "ship"
""",
            encoding="utf-8",
        )
        rc, out, _ = self._run_cli("start", "cli-gate-gen", "--no-notify", "--json")
        self.assertEqual(rc, 0, out)
        rid = json.loads(out)["run_id"]

        rc, out, _ = self._run_cli("step-start", rid, "prep", "--worker", "w1", "--json")
        self.assertEqual(rc, 0, out)
        c1 = json.loads(out)["claim_id"]
        rc, out, _ = self._run_cli("step-done", rid, "prep", "--claim-id", c1, "--summary", "ok", "--json")
        self.assertEqual(rc, 0, out)

        # Reopen prep -> gate advances to generation 1
        rc, out, _ = self._run_cli("reopen", rid, "prep", "--no-notify", "--json")
        self.assertEqual(rc, 0, out)
        rc, out, _ = self._run_cli("step-start", rid, "prep", "--worker", "w2", "--json")
        c2 = json.loads(out)["claim_id"]
        self._run_cli("step-done", rid, "prep", "--claim-id", c2, "--summary", "ok2", "--json")

        # Stale --expected-generation 0 MUST fail with conflict (exit code != 0)
        rc_stale, out_stale, err_stale = self._run_cli(
            "gate-decide", rid, "g", "--choice", "approve", "--expected-generation", "0", "--no-notify", "--json"
        )
        self.assertNotEqual(rc_stale, 0)
        self.assertIn("代际", out_stale + err_stale)

        # Matching --expected-generation 1 with value `approve` resolves to canonical label & activates `ship`
        rc_ok, out_ok, _ = self._run_cli(
            "gate-decide", rid, "g", "--choice", "approve", "--expected-generation", "1", "--no-notify", "--json"
        )
        self.assertEqual(rc_ok, 0, out_ok)
        dec = json.loads(out_ok)
        self.assertEqual(dec["choice"], "批准交付")
        self.assertEqual(dec["choice_value"], "approve")
        self.assertEqual(dec["generation"], 1)
        self.assertEqual(dec["ready_steps"], ["ship"])

    def test_cli_cancel_routes_through_live_daemon_and_stops_running_shell(self) -> None:
        import subprocess
        import sys
        import time

        plugin_update.install_or_update(plugin_dir=REPO_ROOT)
        started_flag = self.tmp / "daemon_cli_cancel_started.flag"
        wf_path = self.home / ".collie" / "workflows" / "cli-cancel-daemon.yaml"
        wf_path.write_text(
            f"""
id: cli-cancel-daemon
name: CLI Cancel Daemon
version: "1.0.0"
execution_mode: autonomous
steps:
  - id: hold_shell
    title: Hold Shell
    type: shell
    safety: read_only
    argv:
      - {json.dumps(sys.executable)}
      - "-c"
      - {json.dumps(f"import pathlib, time; pathlib.Path({str(started_flag)!r}).write_text('1'); time.sleep(30)")}
""",
            encoding="utf-8",
        )
        daemon_state = self.tmp / "daemon-cancel-state"
        daemon_state.mkdir(parents=True, exist_ok=True)
        (daemon_state / "config.json").write_text(
            json.dumps({"port": 0, "default_worker_kind": "antigravity"}) + "\n",
            encoding="utf-8",
        )
        env_daemon = dict(os.environ)
        env_daemon["COLLIE_WF_STATE_DIR"] = str(daemon_state)
        env_daemon["COLLIE_WF_WORKFLOWS_DIR"] = str(self.home / ".collie" / "workflows")
        env_daemon["COLLIE_BIN"] = "/bin/true"
        env_daemon.pop("COLLIE_WF_DISPATCHER", None)

        st_proc = subprocess.run(
            [sys.executable, str(REPO_ROOT / "service.py"), "start"],
            capture_output=True,
            text=True,
            env=env_daemon,
            check=False,
        )
        self.assertEqual(st_proc.returncode, 0, st_proc.stderr or st_proc.stdout)
        try:
            rc, out, _ = self._run_cli(
                "start", "cli-cancel-daemon", "--state-dir", str(daemon_state), "--no-notify", "--json"
            )
            self.assertEqual(rc, 0, out)
            rid = json.loads(out)["run_id"]

            deadline = time.monotonic() + 8.0
            while not started_flag.exists() and time.monotonic() < deadline:
                time.sleep(0.05)
            self.assertTrue(started_flag.exists(), "daemon should dispatch shell step")

            # CLI cancel routes through live daemon so in-flight shell subprocess stops immediately
            rc_c, out_c, err_c = self._run_cli(
                "cancel", rid, "--state-dir", str(daemon_state), "--reason", "cli-stop", "--json"
            )
            self.assertEqual(rc_c, 0, err_c or out_c)
            cdata = json.loads(out_c)
            self.assertEqual(cdata["status"], "cancelled")
        finally:
            subprocess.run(
                [sys.executable, str(REPO_ROOT / "service.py"), "stop"],
                capture_output=True,
                text=True,
                env=env_daemon,
                check=False,
            )

    def test_p1_10_daemon_cancel_compact_receipt_large_run_and_lost_receipt_reconciliation(self) -> None:
        import service as plugin_service
        from workflow_runner.config import load_config
        from workflow_runner.engine import WorkflowEngine
        from workflow_runner.paths import resolve_paths
        from workflow_runner.server import WorkflowApp

        plugin_update.install_or_update(plugin_dir=REPO_ROOT)
        wf_path = self.home / ".collie" / "workflows" / "large-cancel.yaml"
        wf_path.write_text(
            """
id: large-cancel
name: Large Cancel
version: "1.0.0"
execution_mode: router_managed
steps:
  - id: big_step
    type: agent
    prompt: "big"
  - id: hold_step
    type: agent
    needs: [big_step]
    prompt: "hold"
""",
            encoding="utf-8",
        )
        state_dir = self.tmp / "large-cancel-state"
        paths = resolve_paths(home=self.home, state_dir=state_dir)
        eng = WorkflowEngine(paths=paths, config=load_config(paths))
        rid = eng.start("large-cancel", {})["run_id"]
        c1 = eng.step_start(rid, "big_step", worker="w-big")["claim_id"]
        # Store > 300 KiB output so full Run detail exceeds old 256 KiB read cap
        eng.step_done(rid, "big_step", claim_id=c1, output_data={"blob": "X" * 350_000})
        eng.step_start(rid, "hold_step", worker="w-hold")

        # 1. compact=True cancel receipt stays tiny (does NOT include full >300 KiB run payload)
        app = WorkflowApp(paths=paths)
        compact_res = app.cancel_run(rid, {"reason": "compact test", "compact": True})
        self.assertTrue(compact_res["ok"])
        self.assertNotIn("run", compact_res)
        self.assertLess(len(json.dumps(compact_res)), 16_384)
        self.assertEqual(compact_res["result"]["status"], "cancelled")

        # 2. Lost daemon receipt after daemon already committed cancel MUST reconcile read-only and exit 0
        with mock.patch.object(
            plugin_service,
            "request_daemon_cancel",
            return_value=(0, {"ok": False, "outcome": "unknown", "error": "timed out after send"}),
        ):
            rc, out, err = self._run_cli("cancel", rid, "--state-dir", str(state_dir), "--json")
        self.assertEqual(rc, 0, out + err)
        rec_data = json.loads(out)
        self.assertEqual(rec_data["status"], "cancelled")
        self.assertTrue(rec_data["reconciled_after_lost_receipt"])


if __name__ == "__main__":
    unittest.main()

"""Comprehensive tests for v0.2.0 HTTP API server, DAG layout/YAML codec, security, and daemon lifecycle."""

from __future__ import annotations

import hashlib
import hmac
import http.client
import http.server
import json
import os
import secrets
import shutil
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

import service as plugin_service
import status as plugin_status
import update as plugin_update
from workflow_runner import proxy_guard
from workflow_runner.config import load_config
from workflow_runner.engine import WorkflowEngine
from workflow_runner.hook import HookConfigError, resolve_hub_url
from workflow_runner.paths import resolve_paths
from workflow_runner.schema import (
    compute_dag_layout,
    load_workflow_file,
    parse_workflow_yaml,
    serialize_workflow_yaml,
)
from workflow_runner.server import WorkflowApp, WorkflowHTTPServer

REPO_ROOT = Path(__file__).resolve().parent.parent


class TestYamlCodecAndDagLayout(unittest.TestCase):
    def test_roundtrip_serialize_and_dag_layout(self) -> None:
        spec = load_workflow_file(REPO_ROOT / "workflows" / "service-health-audit.yaml")
        dag = compute_dag_layout(spec)
        self.assertEqual(dag["stats"]["total_steps"], 5)
        self.assertEqual(dag["stats"]["auto_steps"], 4)
        self.assertEqual(dag["stats"]["gate_steps"], 1)
        self.assertEqual(dag["stats"]["parallel_layers"], 1)
        self.assertEqual(dag["stats"]["max_parallelism"], 2)
        self.assertEqual(dag["stats"]["conditional_edges"], 1)
        self.assertEqual(dag["layers"][0], ["topo_audit", "traffic_host_audit"])
        self.assertEqual(dag["layers"][1], ["risk_synthesis"])
        self.assertEqual(dag["layers"][2], ["delivery_gate"])
        self.assertEqual(dag["layers"][3], ["archive_deliver"])

        yaml_text = serialize_workflow_yaml(spec)
        reparsed = parse_workflow_yaml(yaml_text)
        self.assertEqual(reparsed.id, spec.id)
        self.assertEqual(len(reparsed.steps), len(spec.steps))
        self.assertEqual(reparsed.topo_order, spec.topo_order)
        self.assertEqual(reparsed.step_map()["archive_deliver"].when, spec.step_map()["archive_deliver"].when)


class TestWorkflowHttpServer(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="wf-server-test-"))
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
        plugin_update.install_or_update(plugin_dir=REPO_ROOT)

        self.paths = resolve_paths()
        self.instance_id = secrets.token_hex(32)
        self.app = WorkflowApp(paths=self.paths, instance_id=self.instance_id)
        self.httpd = WorkflowHTTPServer(("127.0.0.1", 0), self.app)
        self.port = int(self.httpd.server_address[1])
        self.thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=2)
        self.env_patch.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _req(
        self,
        method: str,
        path: str,
        body: dict | None = None,
        headers: dict | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=3)
        try:
            hdrs = dict(headers or {})
            raw = None
            if body is not None:
                raw = json.dumps(body).encode("utf-8")
                hdrs["Content-Type"] = "application/json"
                hdrs["Content-Length"] = str(len(raw))
            conn.request(method, path, body=raw, headers=hdrs)
            resp = conn.getresponse()
            return resp.status, {k.lower(): v for k, v in resp.getheaders()}, resp.read()
        finally:
            conn.close()

    def test_static_assets_and_security_headers(self) -> None:
        for path, mime in (
            ("/", "text/html"),
            ("/style.css", "text/css"),
            ("/appearance.js", "text/javascript"),
            ("/dag.js", "text/javascript"),
            ("/app.js", "text/javascript"),
            ("/icon.svg", "image/svg+xml"),
        ):
            status, hdrs, raw = self._req("GET", path)
            self.assertEqual(status, 200, path)
            self.assertIn(mime, hdrs["content-type"])
            self.assertEqual(hdrs["x-content-type-options"], "nosniff")
            self.assertEqual(hdrs["referrer-policy"], "no-referrer")
            self.assertEqual(hdrs["cache-control"], "no-store")
            self.assertIn("default-src 'none'", hdrs["content-security-policy"])
            self.assertGreater(len(raw), 50)
        # Ensure zero external CDN references in HTML/CSS/JS
        html = self._req("GET", "/")[2].decode("utf-8")
        self.assertNotIn("https://", html)
        self.assertNotIn("http://", html)
        self.assertIn("Workflow Runner", html)

        # Direct access does not include Hub script hash; proxied access via /plugins/workflow-runner pins exact hash
        _, direct_hdrs, _ = self._req("GET", "/")
        self.assertNotIn("sha256-", direct_hdrs["content-security-policy"])
        _, proxy_hdrs, _ = self._req("GET", "/", headers={"X-Forwarded-Prefix": "/plugins/workflow-runner"})
        self.assertIn("script-src 'self'", proxy_hdrs["content-security-policy"])
        self.assertNotIn("sha256-", proxy_hdrs["content-security-policy"])
        # Opt-in env var COLLIE_WF_HUB_SCRIPT_HASH allows a validated Hub script hash dynamically
        sample_hash = "'sha256-" + ("A" * 43) + "='"
        with mock.patch.dict(os.environ, {"COLLIE_WF_HUB_SCRIPT_HASH": sample_hash}):
            st_h, h_hdrs, _ = self._req("GET", "/", headers={"X-Forwarded-Prefix": "/plugins/workflow-runner"})
            self.assertEqual(st_h, 200)
            self.assertIn(sample_hash, h_hdrs["content-security-policy"])

    def test_health_hmac_challenge(self) -> None:
        ch = secrets.token_hex(16)
        status, _, raw = self._req("GET", f"/health?challenge={ch}")
        self.assertEqual(status, 200)
        payload = json.loads(raw)
        expected = hmac.new(self.instance_id.encode("ascii"), ch.encode("ascii"), hashlib.sha256).hexdigest()
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["proof"], expected)

        bad_status, _, _ = self._req("GET", "/health?challenge=not-hex")
        self.assertEqual(bad_status, 400)

    def test_workflows_list_get_validate_create_save_delete(self) -> None:
        status, _, raw = self._req("GET", "/api/meta")
        self.assertEqual(status, 200)
        meta = json.loads(raw)
        self.assertEqual(meta["workflow_count"], 6)

        status, _, raw = self._req("GET", "/api/workflows")
        self.assertEqual(status, 200)
        wfs = json.loads(raw)["workflows"]
        self.assertEqual(len(wfs), 6)
        audit_wf = next(w for w in wfs if w["id"] == "service-health-audit")
        self.assertEqual(audit_wf["stats"]["gate_steps"], 1)
        self.assertEqual(audit_wf["stats"]["max_parallelism"], 2)

        status, _, raw = self._req("GET", "/api/workflows/service-health-audit")
        self.assertEqual(status, 200)
        detail = json.loads(raw)
        self.assertTrue(detail["valid"])
        self.assertIn("topo_audit", detail["yaml"])
        self.assertEqual(len(detail["dag"]["layers"]), 4)

        # Validate catches cycles
        bad_yaml = "id: cyc\nname: Cyc\nsteps:\n  - id: a\n    needs: [b]\n    prompt: hi\n  - id: b\n    needs: [a]\n    prompt: hi\n"
        status, _, raw = self._req("POST", "/api/workflows/validate", {"yaml": bad_yaml})
        self.assertEqual(status, 200)
        vres = json.loads(raw)
        self.assertFalse(vres["valid"])
        self.assertTrue(any("循环依赖" in e for e in vres["errors"]))

        # Create new starter workflow
        status, _, raw = self._req("POST", "/api/workflows", {"id": "demo-flow", "name": "示例流程"})
        self.assertEqual(status, 201)
        created = json.loads(raw)
        self.assertEqual(created["id"], "demo-flow")
        self.assertTrue((self.paths.workflows_dir / "demo-flow.yaml").is_file())

        # Update via PUT (validate + write back)
        spec = created["spec"]
        spec["name"] = "示例流程（已更新）"
        status, _, raw = self._req("PUT", "/api/workflows/demo-flow", {"workflow": spec})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(raw)["spec"]["name"], "示例流程（已更新）")

        # Reject mismatched ID on PUT
        spec_bad = dict(spec, id="other-id")
        status, _, _ = self._req("PUT", "/api/workflows/demo-flow", {"workflow": spec_bad})
        self.assertEqual(status, 400)

        # Delete
        status, _, raw = self._req("DELETE", "/api/workflows/demo-flow")
        self.assertEqual(status, 200)
        self.assertFalse((self.paths.workflows_dir / "demo-flow.yaml").exists())

    def test_path_traversal_symlink_and_cross_site_defenses(self) -> None:
        # Path traversal URLs
        for bad_path in (
            "/api/workflows/..%2fetc%2fpasswd",
            "/api/workflows/../secret",
            "/../plugin.json",
            "/api/runs/r1/steps/s1/artifacts/..%2fsecret.txt",
        ):
            status, _, _ = self._req("GET", bad_path)
            self.assertIn(status, (400, 404), bad_path)

        # Symlink workflow file refused
        outside = self.tmp / "outside.yaml"
        outside.write_text("id: sym-wf\nname: Sym\nsteps:\n  - id: a\n    prompt: hi\n", encoding="utf-8")
        sym_path = self.paths.workflows_dir / "sym-wf.yaml"
        sym_path.symlink_to(outside)
        status, _, _ = self._req("GET", "/api/workflows/sym-wf")
        self.assertEqual(status, 400)

        # Cross-site mutation blocked
        status, _, _ = self._req(
            "POST",
            "/api/workflows",
            {"id": "csrf-test", "name": "CSRF"},
            headers={"Sec-Fetch-Site": "cross-site"},
        )
        self.assertEqual(status, 403)

    def _complete_step(self, engine: WorkflowEngine, run_id: str, step_id: str, *, summary: str = "ok", output_data=None) -> None:
        claim_id = engine.step_start(run_id, step_id, worker=f"w-{step_id}")["claim_id"]
        engine.step_done(run_id, step_id, summary=summary, output_data=output_data, claim_id=claim_id)

    def test_proxy_origins_allowed_and_malicious_cross_origin_rejected(self) -> None:
        # 1. Verified Hub proxy loopback Origins across arbitrary ports succeed on all mutating endpoints
        with mock.patch.object(proxy_guard, "trusted_hub", return_value=True):
            for origin in (
                "http://127.0.0.1:7788",
                "http://127.0.0.1:17788",
                "http://127.0.0.1:17789",
                "http://127.0.0.1:17800",
                "http://localhost:17789",
                "http://[::1]:7788",
            ):
                with self.subTest(loopback_origin=origin):
                    status, _, raw = self._req(
                        "POST",
                        "/api/workflows/validate",
                        {"yaml": "id: ok-wf\nname: OK\nsteps:\n  - id: a\n    prompt: hi\n"},
                        headers={
                            "Origin": origin,
                            "Sec-Fetch-Site": "same-origin",
                            "X-Forwarded-Prefix": "/plugins/workflow-runner",
                        },
                    )
                    self.assertEqual(status, 200, raw)
                    self.assertTrue(json.loads(raw)["valid"])

            # Create -> Save -> Delete workflow under 17789 loopback Origin via trusted Hub
            proxy_hdrs = {
                "Origin": "http://127.0.0.1:17789",
                "Sec-Fetch-Site": "same-origin",
                "X-Forwarded-Prefix": "/plugins/workflow-runner",
            }
            status, _, raw = self._req(
                "POST",
                "/api/workflows",
                {"id": "proxy-wf", "name": "代理创建"},
                headers=proxy_hdrs,
            )
            self.assertEqual(status, 201, raw)
            spec = json.loads(raw)["spec"]
            spec["name"] = "代理保存"
            status, _, raw = self._req(
                "PUT",
                "/api/workflows/proxy-wf",
                {"workflow": spec},
                headers=proxy_hdrs,
            )
            self.assertEqual(status, 200, raw)
            status, _, _ = self._req("DELETE", "/api/workflows/proxy-wf", headers=proxy_hdrs)
            self.assertEqual(status, 200)

            # Start Run -> Gate Decide -> Reopen under 17789 loopback Origin via trusted Hub
            status, _, raw = self._req(
                "POST",
                "/api/runs",
                {"workflow_id": "service-health-audit", "inputs": {"service_name": "proxy.svc"}},
                headers=proxy_hdrs,
            )
            self.assertEqual(status, 201, raw)
            run_id = json.loads(raw)["started"]["run_id"]
            engine = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
            self._complete_step(engine, run_id, "topo_audit")
            self._complete_step(engine, run_id, "traffic_host_audit")
            self._complete_step(engine, run_id, "risk_synthesis")

            status, _, raw = self._req(
                "POST",
                f"/api/runs/{run_id}/gates/delivery_gate/decide",
                {"choice": "仅本地归档报告"},
                headers=proxy_hdrs,
            )
            self.assertEqual(status, 200, raw)
            status, _, raw = self._req(
                "POST",
                f"/api/runs/{run_id}/reopen",
                {"step_id": "risk_synthesis", "reason": "proxy reopen"},
                headers=proxy_hdrs,
            )
            self.assertEqual(status, 200, raw)

            # 2. X-Forwarded-Host / Forwarded with trusted Hub proxy allowed
            status, _, raw = self._req(
                "POST",
                "/api/workflows/validate",
                {"yaml": "id: fwd-wf\nname: Fwd\nsteps:\n  - id: a\n    prompt: hi\n"},
                headers={
                    "Origin": "https://collie.example.com",
                    "X-Forwarded-Host": "collie.example.com",
                    "Sec-Fetch-Site": "same-origin",
                    "X-Forwarded-Prefix": "/plugins/workflow-runner",
                },
            )
            self.assertEqual(status, 200, raw)

            # 3. Trusted Hub proxy + Sec-Fetch-Site: same-origin allowed for tunnel Origin
            status, _, raw = self._req(
                "POST",
                "/api/workflows/validate",
                {"yaml": "id: tun-wf\nname: Tun\nsteps:\n  - id: a\n    prompt: hi\n"},
                headers={
                    "Origin": "https://tunnel.example.com",
                    "Sec-Fetch-Site": "same-origin",
                    "X-Forwarded-Prefix": "/plugins/workflow-runner",
                },
            )
            self.assertEqual(status, 200, raw)

        # 4. Malicious external cross-site & spoofed proxy headers WITHOUT trusted_hub MUST be rejected (403)
        for bad_headers in (
            {"Origin": "https://evil.example"},
            {"Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site"},
            {"Origin": "https://evil.example", "Sec-Fetch-Site": "same-site"},
            {"Origin": "null", "Sec-Fetch-Site": "same-origin"},
            {"Origin": "http://127.0.0.1:7788", "Referer": "https://evil.example/csrf"},
            {"Referer": "https://evil.example/csrf"},
            # Spoofed X-Forwarded-Host without trusted_hub
            {"Origin": "https://evil.example", "X-Forwarded-Host": "evil.example"},
            # Spoofed X-Forwarded-Prefix + X-Forwarded-Host + Sec-Fetch-Site: same-origin without trusted_hub (R2-P1-03!)
            {
                "Origin": "https://evil.example",
                "X-Forwarded-Host": "evil.example",
                "Sec-Fetch-Site": "same-origin",
                "X-Forwarded-Prefix": "/plugins/workflow-runner",
            },
            # Spoofed X-Forwarded-Prefix + cross-port loopback Origin without trusted_hub
            {
                "Origin": "http://127.0.0.1:17789",
                "Sec-Fetch-Site": "same-origin",
                "X-Forwarded-Prefix": "/plugins/workflow-runner",
            },
            # External Origin with same-origin Sec-Fetch-Site but no matching forwarded host / non-Hub
            {"Origin": "https://evil.example", "Sec-Fetch-Site": "same-origin"},
        ):
            with self.subTest(bad_headers=bad_headers):
                status, _, _ = self._req(
                    "POST",
                    "/api/runs",
                    {"workflow_id": "service-health-audit", "inputs": {"service_name": "evil.svc"}},
                    headers=bad_headers,
                )
                self.assertEqual(status, 403)

        # Non-loopback Host (DNS rebinding) rejected
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=3)
        try:
            conn.request("GET", "/api/meta", headers={"Host": "evil.example"})
            self.assertEqual(conn.getresponse().status, 403)
        finally:
            conn.close()

        # Non-JSON Content-Type on POST with body rejected (blocks HTML <form> CSRF)
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=3)
        try:
            raw_body = b'{"id":"x"}'
            conn.request(
                "POST",
                "/api/workflows",
                body=raw_body,
                headers={"Content-Type": "text/plain", "Content-Length": str(len(raw_body))},
            )
            self.assertEqual(conn.getresponse().status, 415)
        finally:
            conn.close()

        # Frontend fetch omits stale port-forwarder Referer while preserving same-origin mode
        app_js = self._req("GET", "/app.js")[2].decode("utf-8")
        self.assertIn('mode: "same-origin"', app_js)
        self.assertIn('referrer: ""', app_js)

    def test_start_gate_decide_and_reopen_trigger_router_hook_while_gets_stay_readonly(self) -> None:
        received: list[tuple[str, dict[str, str], dict]] = []

        class _MockHubHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args) -> None:  # noqa: A002
                return

            def do_POST(self) -> None:
                size = int(self.headers.get("Content-Length") or "0")
                raw = self.rfile.read(size) if size > 0 else b"{}"
                hdrs = {k.lower(): v for k, v in self.headers.items()}
                received.append((self.path, hdrs, json.loads(raw.decode("utf-8"))))
                resp = json.dumps({"ok": True, "trigger": f"t{len(received)}", "action": "wake"}).encode("utf-8")
                self.send_response(202)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(resp)))
                self.end_headers()
                self.wfile.write(resp)

        mock_hub = http.server.HTTPServer(("127.0.0.1", 0), _MockHubHandler)
        hub_port = int(mock_hub.server_address[1])
        hub_thread = threading.Thread(target=mock_hub.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        hub_thread.start()
        self.addCleanup(lambda: (mock_hub.shutdown(), mock_hub.server_close(), hub_thread.join(timeout=2)))

        # Configure isolated collie_dir addr & token pointing to our loopback mock Hub
        (self.paths.collie_dir / "addr").write_text(f"127.0.0.1:{hub_port}\n", encoding="utf-8")
        (self.paths.collie_dir / "token").write_text("wf-test-secret-token\n", encoding="utf-8")

        # 1. GET browsing & polling endpoints MUST NEVER trigger any hook
        for get_path in ("/api/meta", "/api/workflows", "/api/workflows/service-health-audit", "/api/runs"):
            status, _, _ = self._req("GET", get_path)
            self.assertEqual(status, 200)
        self.assertEqual(len(received), 0)

        # 2. POST /api/runs triggers POST /hooks/workflow-runner with action=start
        status, _, raw = self._req(
            "POST",
            "/api/runs",
            {"workflow_id": "service-health-audit", "inputs": {"service_name": "hook.svc", "window_days": 7}},
        )
        self.assertEqual(status, 201, raw)
        started_resp = json.loads(raw)
        run_id = started_resp["started"]["run_id"]
        self.assertTrue(started_resp["hook"]["dispatched"])
        self.assertEqual(started_resp["hook"]["status"], 202)
        self.assertEqual(len(received), 1)

        path, hdrs, body = received[0]
        self.assertEqual(path, "/hooks/workflow-runner")
        self.assertEqual(hdrs.get("authorization"), "Bearer wf-test-secret-token")
        self.assertEqual(hdrs.get("x-collie-thread"), "chat:main")
        self.assertTrue(hdrs.get("x-idempotency-key", "").startswith(f"workflow-runner:start:{run_id}:"))
        self.assertEqual(body["from"], "workflow-runner")
        self.assertEqual(body["meta"]["action"], "start")
        self.assertEqual(body["meta"]["run_id"], run_id)
        self.assertEqual(body["meta"]["workflow_id"], "service-health-audit")
        ready_ids = [s["step_id"] for s in body["meta"]["ready_steps"]]
        self.assertEqual(ready_ids, ["topo_audit", "traffic_host_audit"])
        self.assertIn(run_id, body["text"])
        self.assertIn("--claim-id", body["text"])

        # Polling GET /api/runs/<id> still triggers ZERO hooks
        self.assertEqual(self._req("GET", f"/api/runs/{run_id}")[0], 200)
        self.assertEqual(len(received), 1)

        # Advance to waiting_gate then trigger gate-decide via HTTP POST
        engine = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        self._complete_step(engine, run_id, "topo_audit")
        self._complete_step(engine, run_id, "traffic_host_audit")
        self._complete_step(engine, run_id, "risk_synthesis")

        status, _, raw = self._req(
            "POST",
            f"/api/runs/{run_id}/gates/delivery_gate/decide",
            {"choice": "仅本地归档报告", "note": "继续归档"},
        )
        self.assertEqual(status, 200, raw)
        gate_resp = json.loads(raw)
        self.assertTrue(gate_resp["hook"]["dispatched"])
        self.assertEqual(len(received), 2)
        _, _, gate_body = received[1]
        self.assertEqual(gate_body["meta"]["action"], "gate_decide")
        self.assertEqual(gate_body["meta"]["choice"], "仅本地归档报告")
        self.assertEqual([s["step_id"] for s in gate_body["meta"]["ready_steps"]], ["archive_deliver"])

        # Reopen via HTTP POST triggers action=reopen
        status, _, raw = self._req(
            "POST",
            f"/api/runs/{run_id}/reopen",
            {"step_id": "risk_synthesis", "reason": "重跑风险汇总"},
        )
        self.assertEqual(status, 200, raw)
        reopen_resp = json.loads(raw)
        self.assertTrue(reopen_resp["hook"]["dispatched"])
        self.assertEqual(len(received), 3)
        _, _, reopen_body = received[2]
        self.assertEqual(reopen_body["meta"]["action"], "reopen")
        self.assertEqual(reopen_body["meta"]["step_id"], "risk_synthesis")
        self.assertEqual(reopen_body["meta"]["reset_steps"], ["risk_synthesis", "delivery_gate", "archive_deliver"])
        self.assertEqual([s["step_id"] for s in reopen_body["meta"]["ready_steps"]], ["risk_synthesis"])

        # Non-loopback COLLIE_HUB_URL is strictly refused (loopback-only invariant)
        with mock.patch.dict(os.environ, {"COLLIE_HUB_URL": "http://evil.example:7788"}):
            with self.assertRaises(HookConfigError):
                resolve_hub_url(self.paths.collie_dir)
            status, _, raw = self._req(
                "POST",
                "/api/runs",
                {"workflow_id": "service-health-audit", "inputs": {"service_name": "safe.svc"}},
            )
            # DB write still succeeds, hook reports failure without outbound call
            self.assertEqual(status, 201)
            resp_data = json.loads(raw)
            self.assertFalse(resp_data["hook"]["dispatched"])
            self.assertIn("回环地址", resp_data["hook"]["error"])
            self.assertEqual(len(received), 3)

    def test_run_lifecycle_readonly_polling_gate_decide_reopen_and_artifacts(self) -> None:
        # Start run via HTTP POST /api/runs
        status, _, raw = self._req(
            "POST",
            "/api/runs",
            {"workflow_id": "service-health-audit", "inputs": {"service_name": "demo.svc", "window_days": 7}},
        )
        self.assertEqual(status, 201)
        run_id = json.loads(raw)["started"]["run_id"]

        # Read-only GET /api/runs & GET /api/runs/<id> must NOT mutate DB mtime or events
        db_mtime_before = self.paths.db_path.stat().st_mtime_ns
        status, _, raw = self._req("GET", "/api/runs")
        self.assertEqual(status, 200)
        runs = json.loads(raw)["runs"]
        self.assertEqual(len(runs), 1)
        self.assertEqual(runs[0]["run_id"], run_id)

        status, _, raw = self._req("GET", f"/api/runs/{run_id}")
        self.assertEqual(status, 200)
        detail = json.loads(raw)
        self.assertEqual(detail["run_id"], run_id)
        self.assertEqual(detail["status"], "running")
        self.assertEqual(self.paths.db_path.stat().st_mtime_ns, db_mtime_before)

        # Advance steps to waiting_gate via engine (simulating worker completions + artifact file)
        engine = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        self._complete_step(engine, run_id, "topo_audit", summary="topo ok", output_data={"anti_affinity_ok": True})
        self._complete_step(engine, run_id, "traffic_host_audit", summary="traffic ok", output_data={"peak_qps": 1200})
        self._complete_step(engine, run_id, "risk_synthesis", summary="0 P0, 1 P1", output_data={"p0_count": 0, "p1_count": 1})

        # Verify waiting_gate detail & artifact preview via HTTP GET
        status, _, raw = self._req("GET", f"/api/runs/{run_id}")
        self.assertEqual(status, 200)
        detail = json.loads(raw)
        self.assertEqual(detail["status"], "waiting_gate")
        gate_step = next(s for s in detail["steps"] if s["step_id"] == "delivery_gate")
        self.assertEqual(gate_step["status"], "waiting_gate")
        self.assertIn("demo.svc", gate_step["rendered_prompt"])

        status, _, raw = self._req("GET", f"/api/runs/{run_id}/steps/risk_synthesis/artifacts/output.json")
        self.assertEqual(status, 200)
        art = json.loads(raw)
        self.assertEqual(art["json"]["p1_count"], 1)

        # One-click gate-decide via HTTP POST
        status, _, raw = self._req(
            "POST",
            f"/api/runs/{run_id}/gates/delivery_gate/decide",
            {"choice": "仅本地归档报告", "note": "UI 拍板通过"},
        )
        self.assertEqual(status, 200)
        decided = json.loads(raw)
        self.assertEqual(decided["result"]["choice"], "仅本地归档报告")
        self.assertEqual(decided["result"]["ready_steps"], ["archive_deliver"])

        # Complete archive_deliver via HTTP API: missing claim_id -> 400; start -> done with claim_id -> 200
        status, _, raw = self._req(
            "POST",
            f"/api/runs/{run_id}/steps/archive_deliver/done",
            {"summary": "归档完成"},
        )
        self.assertEqual(status, 400, raw)
        self.assertEqual(json.loads(raw).get("code"), "claim_id_required")

        status, _, raw = self._req(
            "POST",
            f"/api/runs/{run_id}/steps/archive_deliver/start",
            {"worker": "w-arch"},
        )
        self.assertEqual(status, 200, raw)
        arch_claim = json.loads(raw)["result"]["claim_id"]

        # Wrong claim_id -> 409
        status, _, _ = self._req(
            "POST",
            f"/api/runs/{run_id}/steps/archive_deliver/done",
            {"summary": "归档完成", "claim_id": "wrong-claim"},
        )
        self.assertEqual(status, 409)

        # Matching claim_id -> 200 -> run completed
        status, _, raw = self._req(
            "POST",
            f"/api/runs/{run_id}/steps/archive_deliver/done",
            {"summary": "归档完成", "claim_id": arch_claim},
        )
        self.assertEqual(status, 200, raw)
        self.assertEqual(json.loads(raw)["run"]["status"], "completed")

        # Reopen and test HTTP step fail missing claim_id -> 400 and force=true -> 200
        self.assertEqual(
            self._req("POST", f"/api/runs/{run_id}/reopen", {"step_id": "archive_deliver"})[0],
            200,
        )
        status, _, raw = self._req(
            "POST",
            f"/api/runs/{run_id}/steps/archive_deliver/fail",
            {"error": "missing claim"},
        )
        self.assertEqual(status, 400, raw)
        self.assertEqual(json.loads(raw).get("code"), "claim_id_required")
        status, _, raw = self._req(
            "POST",
            f"/api/runs/{run_id}/steps/archive_deliver/fail",
            {"error": "forced fail", "force": True},
        )
        self.assertEqual(status, 200, raw)
        self.assertEqual(json.loads(raw)["result"]["step_status"], "failed")

        # Reopen from risk_synthesis cascades to delivery_gate & archive_deliver
        status, _, raw = self._req(
            "POST",
            f"/api/runs/{run_id}/reopen",
            {"step_id": "risk_synthesis", "reason": "补充检查"},
        )
        self.assertEqual(status, 200)
        ro = json.loads(raw)
        self.assertEqual(ro["result"]["reset_steps"], ["risk_synthesis", "delivery_gate", "archive_deliver"])
        self.assertEqual(ro["run"]["status"], "running")

        # Pause -> Resume -> Cancel
        self.assertEqual(self._req("POST", f"/api/runs/{run_id}/pause", {})[0], 200)
        self.assertEqual(self._req("POST", f"/api/runs/{run_id}/resume", {})[0], 200)
        self.assertEqual(self._req("POST", f"/api/runs/{run_id}/cancel", {"reason": "test"})[0], 200)

    def test_list_runs_supports_workflow_id_filter_and_validation(self) -> None:
        # Create a second workflow so we have runs across 2 distinct workflow_ids
        alt_yaml = (
            "id: alt-triage-wf\n"
            "name: 备用排查流\n"
            "version: '1.0.0'\n"
            "steps:\n"
            "  - id: s1\n"
            "    title: 检查\n"
            "    prompt: check\n"
        )
        st, _, raw = self._req("POST", "/api/workflows", {"yaml": alt_yaml})
        self.assertEqual(st, 201, raw)

        st1, _, r1 = self._req(
            "POST",
            "/api/runs",
            {"workflow_id": "service-health-audit", "inputs": {"service_name": "svc.one"}, "notify_router": False},
        )
        self.assertEqual(st1, 201, r1)
        rid1 = json.loads(r1)["started"]["run_id"]

        st2, _, r2 = self._req(
            "POST",
            "/api/runs",
            {"workflow_id": "alt-triage-wf", "inputs": {}, "notify_router": False},
        )
        self.assertEqual(st2, 201, r2)
        rid2 = json.loads(r2)["started"]["run_id"]

        # Cancel rid2 so status filter + workflow_id filter can also be verified together
        self.assertEqual(self._req("POST", f"/api/runs/{rid2}/cancel", {"reason": "done"})[0], 200)

        # Filter by workflow_id=alt-triage-wf
        st_f1, _, raw_f1 = self._req("GET", "/api/runs?workflow_id=alt-triage-wf&limit=50")
        self.assertEqual(st_f1, 200, raw_f1)
        d1 = json.loads(raw_f1)
        self.assertEqual([r["run_id"] for r in d1["runs"]], [rid2])
        self.assertEqual(d1["count"], 1)

        # Filter by workflow_id=service-health-audit & status=running
        st_f2, _, raw_f2 = self._req("GET", "/api/runs?workflow_id=service-health-audit&status=running&limit=50")
        self.assertEqual(st_f2, 200, raw_f2)
        d2 = json.loads(raw_f2)
        self.assertEqual([r["run_id"] for r in d2["runs"]], [rid1])

        # Filter by workflow_id=alt-triage-wf & status=running -> empty
        st_f3, _, raw_f3 = self._req("GET", "/api/runs?workflow_id=alt-triage-wf&status=running&limit=50")
        self.assertEqual(st_f3, 200, raw_f3)
        self.assertEqual(json.loads(raw_f3)["runs"], [])

        # Invalid workflow_id -> 400
        st_bad, _, _ = self._req("GET", "/api/runs?workflow_id=../evil")
        self.assertEqual(st_bad, 400)

    def test_v030_resume_hook_run_id_409_double_decide_and_new_endpoints(self) -> None:
        received: list[tuple[str, dict]] = []

        class _MockHub(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args) -> None:  # noqa: A002
                return

            def do_POST(self) -> None:
                size = int(self.headers.get("Content-Length") or "0")
                raw = self.rfile.read(size) if size > 0 else b"{}"
                received.append((self.path, json.loads(raw.decode("utf-8"))))
                resp = json.dumps({"ok": True, "trigger": f"t{len(received)}", "action": "wake"}).encode("utf-8")
                self.send_response(202)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(resp)))
                self.end_headers()
                self.wfile.write(resp)

        mock_hub = http.server.HTTPServer(("127.0.0.1", 0), _MockHub)
        hub_port = int(mock_hub.server_address[1])
        hub_thread = threading.Thread(target=mock_hub.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        hub_thread.start()
        self.addCleanup(lambda: (mock_hub.shutdown(), mock_hub.server_close(), hub_thread.join(timeout=2)))
        (self.paths.collie_dir / "addr").write_text(f"127.0.0.1:{hub_port}\n", encoding="utf-8")

        # 1. Duplicate run_id returns 409 (not 500), traversal returns 400
        status, _, _ = self._req(
            "POST",
            "/api/runs",
            {"workflow_id": "service-health-audit", "inputs": {"service_name": "s.svc"}, "run_id": "../bad"},
        )
        self.assertEqual(status, 400)
        status, _, _ = self._req(
            "POST",
            "/api/runs",
            {"workflow_id": "service-health-audit", "inputs": {"service_name": "s.svc"}, "run_id": "dup-run-01"},
        )
        self.assertEqual(status, 201)
        status, _, raw = self._req(
            "POST",
            "/api/runs",
            {"workflow_id": "service-health-audit", "inputs": {"service_name": "s.svc"}, "run_id": "dup-run-01"},
        )
        self.assertEqual(status, 409, raw)

        # 2. Pause -> Resume wakes Router with action="resume"
        self.assertEqual(self._req("POST", "/api/runs/dup-run-01/pause", {})[0], 200)
        before_hooks = len(received)
        status, _, raw = self._req("POST", "/api/runs/dup-run-01/resume", {})
        self.assertEqual(status, 200, raw)
        resumed = json.loads(raw)
        self.assertTrue(resumed["hook"]["dispatched"])
        self.assertEqual(len(received), before_hooks + 1)
        self.assertEqual(received[-1][1]["meta"]["action"], "resume")

        # 3. Double gate-decide returns 409, idempotent replay returns 200 without extra hook
        engine = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        self._complete_step(engine, "dup-run-01", "topo_audit")
        self._complete_step(engine, "dup-run-01", "traffic_host_audit")
        self._complete_step(engine, "dup-run-01", "risk_synthesis", output_data={"p0_count": 0})

        status, _, raw = self._req(
            "POST",
            "/api/runs/dup-run-01/gates/delivery_gate/decide",
            {"choice": "仅本地归档报告", "note": "first", "request_id": "idem-1"},
        )
        self.assertEqual(status, 200, raw)
        hooks_after_first = len(received)

        # Conflicting second decision -> 409
        status, _, _ = self._req(
            "POST",
            "/api/runs/dup-run-01/gates/delivery_gate/decide",
            {"choice": "中止不归档", "request_id": "idem-2"},
        )
        self.assertEqual(status, 409)

        # Idempotent replay -> 200, zero duplicate hook
        status, _, raw = self._req(
            "POST",
            "/api/runs/dup-run-01/gates/delivery_gate/decide",
            {"choice": "仅本地归档报告", "request_id": "idem-1"},
        )
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(raw)["result"]["idempotent_replay"])
        self.assertEqual(len(received), hooks_after_first)

        # 4. render-steps endpoint, artifact download, templates & DELETE run
        status, _, raw = self._req("GET", "/api/runs/dup-run-01/render-steps")
        self.assertEqual(status, 200)
        self.assertIn("```steps", json.loads(raw)["steps_markdown"])

        status, hdrs, raw = self._req(
            "GET", "/api/runs/dup-run-01/steps/risk_synthesis/artifacts/output.json?download=1"
        )
        self.assertEqual(status, 200)
        self.assertIn("attachment", hdrs.get("content-disposition", ""))
        self.assertEqual(json.loads(raw)["p0_count"], 0)

        status, _, raw = self._req("GET", "/api/templates")
        self.assertEqual(status, 200)
        tpl_ids = {t["id"] for t in json.loads(raw)["templates"]}
        self.assertIn("pr-code-review", tpl_ids)
        self.assertIn("incident-rca", tpl_ids)

        status, _, raw = self._req(
            "POST",
            "/api/workflows",
            {"id": "my-pr-flow", "name": "定制 PR 审查", "template": "pr-code-review"},
        )
        self.assertEqual(status, 201, raw)
        created = json.loads(raw)
        # ETag conflict on PUT -> 409
        status, _, _ = self._req(
            "PUT",
            "/api/workflows/my-pr-flow",
            {"workflow": created["spec"], "expected_etag": "stale-etag-000"},
        )
        self.assertEqual(status, 409)

        # Delete active run requires force, then force=1 deletes cleanly
        self.assertEqual(self._req("DELETE", "/api/runs/dup-run-01", {})[0], 400)
        self.assertEqual(self._req("DELETE", "/api/runs/dup-run-01?force=1", {"force": True})[0], 200)
        self.assertEqual(self._req("GET", "/api/runs/dup-run-01")[0], 404)

        # OPTIONS returns clean JSON 405
        status, _, raw = self._req("OPTIONS", "/api/meta")
        self.assertEqual(status, 405)
        self.assertFalse(json.loads(raw)["ok"])

    def test_direct_auth_cross_port_origin_and_hook_redirect_security(self) -> None:
        # 1. Cross-port direct loopback Origin WITHOUT Hub prefix must be rejected (403)
        status, _, _ = self._req(
            "POST",
            "/api/workflows/validate",
            {"yaml": "id: x\nname: X\nsteps:\n  - id: a\n    prompt: hi\n"},
            headers={"Origin": "http://127.0.0.1:9999"},
        )
        self.assertEqual(status, 403)

        # 2. Direct API auth enforcement when require_direct_auth=True
        auth_token = secrets.token_hex(16)
        auth_app = WorkflowApp(
            paths=self.paths,
            instance_id=self.instance_id,
            api_token=auth_token,
            require_direct_auth=True,
        )
        auth_httpd = WorkflowHTTPServer(("127.0.0.1", 0), auth_app)
        auth_port = int(auth_httpd.server_address[1])
        auth_thread = threading.Thread(target=auth_httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        auth_thread.start()
        self.addCleanup(lambda: (auth_httpd.shutdown(), auth_httpd.server_close(), auth_thread.join(timeout=2)))

        def _auth_req(method: str, path: str, headers: dict | None = None) -> int:
            conn = http.client.HTTPConnection("127.0.0.1", auth_port, timeout=3)
            try:
                conn.request(method, path, headers=headers or {})
                resp = conn.getresponse()
                resp.read()
                return resp.status
            finally:
                conn.close()

        # /health still accessible, /api/* rejected with 401 without token
        self.assertEqual(_auth_req("GET", f"/health?challenge={secrets.token_hex(16)}"), 200)
        self.assertEqual(_auth_req("GET", "/api/runs"), 401)
        self.assertEqual(_auth_req("GET", "/api/runs", {"X-Workflow-Token": "wrong"}), 401)
        self.assertEqual(_auth_req("GET", "/api/runs", {"X-Workflow-Token": auth_token}), 200)
        self.assertEqual(_auth_req("GET", "/api/runs", {"Authorization": f"Bearer {auth_token}"}), 200)
        with mock.patch.object(proxy_guard, "trusted_hub", return_value=True):
            self.assertEqual(
                _auth_req("GET", "/api/runs", {"X-Forwarded-Prefix": "/plugins/workflow-runner"}),
                200,
            )

        # 3. Hook refuses HTTP 302 redirect (prevents Bearer token cross-origin leak) & handles ignored/bad port
        class _RedirectHub(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args) -> None:  # noqa: A002
                return

            def do_POST(self) -> None:
                self.send_response(302)
                self.send_header("Location", "http://evil.example/steal")
                self.end_headers()

        redir_hub = http.server.HTTPServer(("127.0.0.1", 0), _RedirectHub)
        redir_port = int(redir_hub.server_address[1])
        redir_thread = threading.Thread(target=redir_hub.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        redir_thread.start()
        self.addCleanup(lambda: (redir_hub.shutdown(), redir_hub.server_close(), redir_thread.join(timeout=2)))

        (self.paths.collie_dir / "addr").write_text(f"127.0.0.1:{redir_port}\n", encoding="utf-8")
        (self.paths.collie_dir / "token").write_text("secret-bearer-token\n", encoding="utf-8")
        status, _, raw = self._req(
            "POST",
            "/api/runs",
            {"workflow_id": "service-health-audit", "inputs": {"service_name": "redir.svc"}},
        )
        self.assertEqual(status, 201)
        hook_res = json.loads(raw)["hook"]
        self.assertFalse(hook_res["dispatched"])
        self.assertIn("重定向", hook_res["error"])

        # Bad port in COLLIE_HUB_URL returns 201 with hook error (NOT 500!)
        with mock.patch.dict(os.environ, {"COLLIE_HUB_URL": "http://127.0.0.1:99999"}):
            status, _, raw = self._req(
                "POST",
                "/api/runs",
                {"workflow_id": "service-health-audit", "inputs": {"service_name": "badport.svc"}},
            )
            self.assertEqual(status, 201)
            self.assertFalse(json.loads(raw)["hook"]["dispatched"])

    def test_managed_workflow_identity_consistent_on_filename_mismatch(self) -> None:
        # alpha.yaml defines id=beta, beta.yaml defines id=alpha
        (self.paths.workflows_dir / "alpha.yaml").write_text(
            "id: beta\nname: Beta Inside Alpha\nsteps:\n  - id: a\n    prompt: hi\n",
            encoding="utf-8",
        )
        (self.paths.workflows_dir / "beta.yaml").write_text(
            "id: alpha\nname: Alpha Inside Beta\nsteps:\n  - id: a\n    prompt: hi\n",
            encoding="utf-8",
        )
        status, _, raw = self._req("GET", "/api/workflows/alpha")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(raw)["spec"]["name"], "Alpha Inside Beta")

        status, _, _ = self._req("DELETE", "/api/workflows/alpha")
        self.assertEqual(status, 200)
        self.assertFalse((self.paths.workflows_dir / "beta.yaml").exists())
        self.assertTrue((self.paths.workflows_dir / "alpha.yaml").exists())

    def test_frontend_csp_zero_inline_styles_dark_coats_and_mobile_css(self) -> None:
        app_js = (REPO_ROOT / "static" / "app.js").read_text(encoding="utf-8")
        dag_js = (REPO_ROOT / "static" / "dag.js").read_text(encoding="utf-8")
        index_html = (REPO_ROOT / "static" / "index.html").read_text(encoding="utf-8")
        style_css = (REPO_ROOT / "static" / "style.css").read_text(encoding="utf-8")

        # Zero inline style attributes or .innerHTML assignments
        self.assertNotIn("style:", app_js)
        self.assertNotIn("style:", dag_js)
        self.assertNotIn('setAttribute("style"', app_js)
        self.assertNotIn('setAttribute("style"', dag_js)
        self.assertNotIn(".innerHTML", app_js)
        self.assertNotIn(".innerHTML", dag_js)
        self.assertNotIn(' style="', index_html)

        # Interactive DAG editor controls (Undo/Redo, Ports, Edge Wiring & Dragging)
        self.assertIn('id="btn-undo"', index_html)
        self.assertIn('id="btn-redo"', index_html)
        self.assertIn("dag-port-", dag_js)
        self.assertIn(".dag-port-out", style_css)
        self.assertIn(".dag-port-in", style_css)
        self.assertIn("dag-edge-delete-btn", dag_js)
        self.assertIn("EditHistory", app_js)

        # All 5 non-default Collie Coats have explicit dark-mode overrides
        for coat in ("shiba", "husky", "russian-blue", "ragdoll", "black-cat"):
            self.assertIn(f':root[data-theme="dark"][data-coat="{coat}"]', style_css)
            self.assertIn(f':root:not([data-theme="light"])[data-coat="{coat}"]', style_css)

        # Mobile responsive layout & touch pointer events
        self.assertIn("@media (max-width: 860px)", style_css)
        self.assertIn("touch-action: none", style_css)
        self.assertIn("pointerdown", dag_js)

        # R2-P1-03: Download uses authenticated fetch+Blob (not unauthenticated <a href=...download=1>) & scrubs URL token
        self.assertIn("URL.createObjectURL", app_js)
        self.assertIn("history.replaceState", app_js)
        self.assertNotIn("href: downloadUrl", app_js)

        # R3 UX invariants: zero window.confirm(), Collie native black-cat amber gold, working data-text scaling, iOS safe area
        self.assertNotIn("window.confirm", app_js)
        self.assertIn("#8f6008", style_css)
        self.assertIn("#dda642", style_css)
        self.assertIn("--collie-fs-base", style_css)
        self.assertIn("safe-area-inset-bottom", style_css)
        appearance_js = (REPO_ROOT / "static" / "appearance.js").read_text(encoding="utf-8")
        self.assertIn("pageshow", appearance_js)
        self.assertIn("visibilitychange", appearance_js)
        self.assertIn('meta[name="theme-color"]', appearance_js)

    def test_r3_h2_draft_yaml_and_m3_event_log_sanitization(self) -> None:
        # 1. H2: Validating an invalid workflow dict returns best-effort draft_yaml preserving edits
        invalid_wf = {
            "id": "draft-test",
            "name": "草稿同步测试",
            "inputs": {},
            "steps": [
                {
                    "id": "step_a",
                    "title": "最新修改标题",
                    "type": "auto",
                    "needs": ["step_b"],
                    "safety": "read_only",
                    "prompt": "引用未声明入参 {{ inputs.removed_key }}",
                },
                {
                    "id": "step_b",
                    "title": "环形依赖节点",
                    "type": "auto",
                    "needs": ["step_a"],
                    "safety": "read_only",
                    "prompt": "do b",
                },
            ],
        }
        status, _, raw = self._req("POST", "/api/workflows/validate", {"workflow": invalid_wf})
        self.assertEqual(status, 200)
        vres = json.loads(raw)
        self.assertFalse(vres["valid"])
        self.assertGreaterEqual(len(vres["errors"]), 1)
        self.assertIsInstance(vres.get("draft_yaml"), str)
        self.assertIn("最新修改标题", vres["draft_yaml"])
        self.assertIn("removed_key", vres["draft_yaml"])

        # 2. M3: HTTP GET /api/runs/<id> sanitizes claim_id / provided_claim_id / request_id from events
        engine = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        started = engine.start("service-health-audit", {"service_name": "sanitize.svc"}, run_id="r3-sanitize-run")
        run_id = started["run_id"]
        c_topo = engine.step_start(run_id, "topo_audit", worker="w-topo")["claim_id"]
        self.assertTrue(c_topo)
        engine.step_done(run_id, "topo_audit", summary="ok", claim_id=c_topo)

        status, _, raw = self._req("GET", f"/api/runs/{run_id}")
        self.assertEqual(status, 200)
        detail = json.loads(raw)
        self.assertGreaterEqual(len(detail["events"]), 2)
        for ev in detail["events"]:
            payload = ev.get("payload") or {}
            self.assertNotIn("claim_id", payload)
            self.assertNotIn("provided_claim_id", payload)
            self.assertNotIn("request_id", payload)
            self.assertNotIn(c_topo, json.dumps(payload, ensure_ascii=False))

    def test_r3_m5_builtin_templates_consistent_conventions(self) -> None:
        for tpl_id in ("pr-code-review", "rfc-design-review", "release-preflight"):
            spec = load_workflow_file(REPO_ROOT / "workflows" / f"{tpl_id}.yaml")
            self.assertIn("repo_path", spec.inputs, tpl_id)
            self.assertTrue(spec.inputs["repo_path"].has_default, tpl_id)
            self.assertEqual(spec.inputs["repo_path"].default, ".", tpl_id)
        for tpl_id in ("pr-code-review", "incident-rca", "rfc-design-review", "release-preflight", "service-health-audit"):
            spec = load_workflow_file(REPO_ROOT / "workflows" / f"{tpl_id}.yaml")
            self.assertNotIn("(", spec.name, f"{tpl_id} name should not have English parenthetical suffix")

    def test_dag_editor_coordinates_http_roundtrip_and_run_compatibility(self) -> None:
        wf_obj = {
            "id": "dag-coords-flow",
            "name": "自定义布局测试流",
            "version": "0.1.0",
            "steps": [
                {"id": "step_a", "title": "步骤 A", "type": "auto", "needs": [], "prompt": "run a", "x": 80, "y": 60},
                {"id": "step_b", "title": "步骤 B", "type": "auto", "needs": ["step_a"], "prompt": "run b", "x": 420, "y": 140},
            ],
        }
        status, _, raw = self._req("POST", "/api/workflows", {"workflow": wf_obj})
        self.assertEqual(status, 201, raw)
        created = json.loads(raw)
        self.assertEqual(created["spec"]["steps"][0]["x"], 80)
        self.assertEqual(created["spec"]["steps"][1]["x"], 420)
        self.assertIn("x: 420", created["yaml"])

        # Update coordinates & remove dependency via PUT
        updated_spec = created["spec"]
        updated_spec["steps"][1]["needs"] = []
        updated_spec["steps"][1]["x"] = 512
        updated_spec["steps"][1]["y"] = 280
        status, _, raw = self._req(
            "PUT",
            "/api/workflows/dag-coords-flow",
            {"workflow": updated_spec, "expected_etag": created["etag"]},
        )
        self.assertEqual(status, 200, raw)
        saved = json.loads(raw)
        self.assertEqual(saved["spec"]["steps"][1]["needs"], [])
        self.assertEqual(saved["spec"]["steps"][1]["x"], 512)
        self.assertEqual(saved["spec"]["steps"][1]["y"], 280)

        # Starting and querying a run on a coordinate-bearing workflow works seamlessly
        status, _, raw = self._req("POST", "/api/runs", {"workflow_id": "dag-coords-flow", "inputs": {}})
        self.assertEqual(status, 201, raw)
        run_id = json.loads(raw)["started"]["run_id"]
        status, _, raw = self._req("GET", f"/api/runs/{run_id}")
        self.assertEqual(status, 200, raw)
        run_detail = json.loads(raw)
        self.assertEqual(run_detail["workflow_snapshot"]["steps"][1]["x"], 512)
        self.assertIsNotNone(run_detail["dag"])

    def test_r2_p1_03_macos_direct_auth_default_and_authenticated_download(self) -> None:
        from workflow_runner import server as wf_server

        # 1. serve() MUST keep require_direct_auth=True even when /proc does not exist (macOS)
        captured: dict = {}

        class _DummyServer:
            server_address = ("127.0.0.1", 19999)

            def __init__(self, addr, app):
                captured["app"] = app

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def serve_forever(self, poll_interval=0.25):
                return None

        with mock.patch.object(Path, "is_dir", return_value=False), mock.patch.object(
            wf_server, "WorkflowHTTPServer", _DummyServer
        ):
            wf_server.serve(paths=self.paths, port=0)
        self.assertTrue(captured["app"].require_direct_auth)

        # 2. Direct-auth server rejects unauthenticated ?download=1 with 401, succeeds with X-Workflow-Token
        engine = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        started = engine.start("service-health-audit", {"service_name": "dl-auth.svc"}, run_id="dl-auth-run")
        art_dir = Path(next(s for s in started["ready_steps"] if s["step_id"] == "topo_audit")["artifact_path"])
        raw_payload = b"\x89PNG\r\n\x1a\n" + os.urandom(128)
        (art_dir / "sample.bin").write_bytes(raw_payload)

        auth_token = secrets.token_hex(16)
        auth_app = WorkflowApp(
            paths=self.paths,
            instance_id=self.instance_id,
            api_token=auth_token,
            require_direct_auth=True,
        )
        auth_httpd = WorkflowHTTPServer(("127.0.0.1", 0), auth_app)
        auth_port = int(auth_httpd.server_address[1])
        auth_thread = threading.Thread(target=auth_httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        auth_thread.start()
        self.addCleanup(lambda: (auth_httpd.shutdown(), auth_httpd.server_close(), auth_thread.join(timeout=2)))

        dl_path = "/api/runs/dl-auth-run/steps/topo_audit/artifacts/sample.bin?download=1"
        conn = http.client.HTTPConnection("127.0.0.1", auth_port, timeout=3)
        try:
            conn.request("GET", dl_path)
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 401)
        finally:
            conn.close()

        conn2 = http.client.HTTPConnection("127.0.0.1", auth_port, timeout=3)
        try:
            conn2.request("GET", dl_path, headers={"X-Workflow-Token": auth_token})
            resp2 = conn2.getresponse()
            body = resp2.read()
            self.assertEqual(resp2.status, 200)
            self.assertEqual(body, raw_payload)
        finally:
            conn2.close()

        # 3. Darwin proxy_guard verification: succeeds when lsof confirms binary + db + listener + outbound, fails closed otherwise
        import socket as _socket
        import subprocess as _subprocess

        fake_collie_bin = self.tmp / "fake-collie"
        fake_collie_bin.write_text("#!/bin/sh\n", encoding="utf-8")
        fake_collie_bin.chmod(0o755)
        (self.paths.collie_dir / "addr").write_text("127.0.0.1:7788\n", encoding="utf-8")
        (self.paths.collie_dir / "hub.pid").write_text("4242\n", encoding="utf-8")
        db_file = self.paths.collie_dir / "herd.db"
        db_file.write_bytes(b"sqlite")

        fake_conn = mock.Mock()
        fake_conn.family = _socket.AF_INET
        fake_conn.type = _socket.SOCK_STREAM
        fake_conn.getsockname.return_value = ("127.0.0.1", 17810)
        fake_conn.getpeername.return_value = ("127.0.0.1", 54321)

        good_lsof_out = "\n".join(
            [
                "p4242",
                "ftxt",
                "tREG",
                f"n{fake_collie_bin}",
                "f5",
                "tREG",
                f"n{db_file}",
                "f6",
                "tIPv4",
                "n127.0.0.1:7788",
                "TST=LISTEN",
                "TQR=0",
                "TQS=0",
                "f7",
                "tIPv4",
                "n127.0.0.1:54321->127.0.0.1:17810",
                "TST=ESTABLISHED",
                "TQR=0",
                "TQS=0",
            ]
        )
        # Missing TST=LISTEN (e.g. only old non-field '(LISTEN)' text without T state) MUST fail closed
        fake_n_only_lsof_out = "\n".join(
            [
                "p4242",
                "ftxt",
                "tREG",
                f"n{fake_collie_bin}",
                "f5",
                "tREG",
                f"n{db_file}",
                "f6",
                "tIPv4",
                "n127.0.0.1:7788 (LISTEN)",
                "f7",
                "tIPv4",
                "n127.0.0.1:54321->127.0.0.1:17810",
            ]
        )
        bad_lsof_out = "p4242\nf7\ntIPv4\nn127.0.0.1:99999->127.0.0.1:17810\nTST=ESTABLISHED\n"

        with mock.patch.object(proxy_guard, "_binaries", return_value=[fake_collie_bin.stat()]), mock.patch.object(
            _subprocess,
            "run",
            return_value=_subprocess.CompletedProcess(["lsof"], 0, stdout=good_lsof_out, stderr=""),
        ) as run_mock:
            self.assertTrue(proxy_guard._trusted_hub_darwin(self.paths.collie_dir, fake_conn))
            called_argv = run_mock.call_args[0][0]
            self.assertIn("-F", called_argv)
            self.assertIn("fntT", called_argv)

        with mock.patch.object(proxy_guard, "_binaries", return_value=[fake_collie_bin.stat()]), mock.patch.object(
            _subprocess,
            "run",
            return_value=_subprocess.CompletedProcess(["lsof"], 0, stdout=fake_n_only_lsof_out, stderr=""),
        ):
            self.assertFalse(proxy_guard._trusted_hub_darwin(self.paths.collie_dir, fake_conn))

        with mock.patch.object(proxy_guard, "_binaries", return_value=[fake_collie_bin.stat()]), mock.patch.object(
            _subprocess,
            "run",
            return_value=_subprocess.CompletedProcess(["lsof"], 0, stdout=bad_lsof_out, stderr=""),
        ):
            self.assertFalse(proxy_guard._trusted_hub_darwin(self.paths.collie_dir, fake_conn))

    def test_r2_p1_04_broken_yaml_cannot_hijack_id_and_deleted_etag_cannot_resurrect(self) -> None:
        # 1. Broken YAML file CANNOT hijack an existing workflow ID (`service-health-audit`)
        broken_path = self.paths.workflows_dir / "broken_dup.yaml"
        broken_path.write_text("id: broken\nsteps: [invalid\n", encoding="utf-8")

        hijack_yaml = (
            "id: service-health-audit\n"
            "name: Hijacked Audit\n"
            "version: '9.9.9'\n"
            "steps:\n"
            "  - id: only_step\n"
            "    prompt: hijacked\n"
        )
        status, _, raw = self._req("PUT", "/api/workflows/broken_dup.yaml", {"yaml": hijack_yaml})
        self.assertEqual(status, 409, raw)
        self.assertEqual(json.loads(raw).get("code"), "id_conflict")

        # Original `service-health-audit` remains intact and runnable
        status, _, raw = self._req("GET", "/api/workflows/service-health-audit")
        self.assertEqual(status, 200)
        self.assertNotEqual(json.loads(raw)["spec"]["name"], "Hijacked Audit")

        # Fixing broken_dup.yaml to a unique ID succeeds
        clean_fix_yaml = (
            "id: fixed-unique-wf\n"
            "name: Fixed Unique\n"
            "version: '0.1.0'\n"
            "steps:\n"
            "  - id: a\n"
            "    prompt: ok\n"
        )
        status, _, raw = self._req("PUT", "/api/workflows/broken_dup.yaml", {"yaml": clean_fix_yaml})
        self.assertEqual(status, 200, raw)
        self.assertEqual(json.loads(raw)["id"], "fixed-unique-wf")

        # 2. Deleted workflow CANNOT be resurrected with a stale expected_etag
        status, _, raw = self._req("POST", "/api/workflows", {"id": "ephem-wf", "name": "临时工作流"})
        self.assertEqual(status, 201)
        ephem = json.loads(raw)
        old_etag = ephem["etag"]

        status, _, _ = self._req("DELETE", "/api/workflows/ephem-wf")
        self.assertEqual(status, 200)
        self.assertFalse((self.paths.workflows_dir / "ephem-wf.yaml").exists())

        status, _, raw = self._req(
            "PUT",
            "/api/workflows/ephem-wf",
            {"workflow": ephem["spec"], "expected_etag": old_etag},
        )
        self.assertEqual(status, 409, raw)
        self.assertEqual(json.loads(raw).get("code"), "deleted_conflict")
        self.assertFalse((self.paths.workflows_dir / "ephem-wf.yaml").exists())

        # 3. DELETE supports optional expected_etag CAS
        status, _, raw = self._req("POST", "/api/workflows", {"id": "cas-del-wf", "name": "CAS 删除测试"})
        self.assertEqual(status, 201)
        cas_wf = json.loads(raw)
        etag_v1 = cas_wf["etag"]
        spec_v2 = dict(cas_wf["spec"], name="CAS 删除测试 v2")
        status, _, raw = self._req("PUT", "/api/workflows/cas-del-wf", {"workflow": spec_v2})
        self.assertEqual(status, 200)
        etag_v2 = json.loads(raw)["etag"]

        # Stale ETag on DELETE -> 409 and file preserved
        status, _, raw = self._req("DELETE", "/api/workflows/cas-del-wf", {"expected_etag": etag_v1})
        self.assertEqual(status, 409, raw)
        self.assertTrue((self.paths.workflows_dir / "cas-del-wf.yaml").is_file())
        # Matching ETag on DELETE -> 200 and file removed
        status, _, _ = self._req("DELETE", "/api/workflows/cas-del-wf", {"expected_etag": etag_v2})
        self.assertEqual(status, 200)
        self.assertFalse((self.paths.workflows_dir / "cas-del-wf.yaml").exists())

    def test_r2_p1_05_cross_run_symlink_blocked_and_oversized_download_returns_413(self) -> None:
        engine = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        run_a = engine.start("service-health-audit", {"service_name": "a.svc"}, run_id="run-a-sym")
        run_b = engine.start("service-health-audit", {"service_name": "b.svc"}, run_id="run-b-sym")

        art_a = Path(next(s for s in run_a["ready_steps"] if s["step_id"] == "topo_audit")["artifact_path"])
        art_b = Path(next(s for s in run_b["ready_steps"] if s["step_id"] == "topo_audit")["artifact_path"])

        # Place secret in run-b, then replace run-a's attempt dir with symlink pointing to run-b's attempt dir
        (art_b / "secret.txt").write_text("TOP_SECRET_FROM_RUN_B\n", encoding="utf-8")
        shutil.rmtree(art_a)
        art_a.symlink_to(art_b)

        # 1. Cross-Run symlink MUST be blocked for preview, download, and listing!
        status, _, raw = self._req("GET", "/api/runs/run-a-sym/steps/topo_audit/artifacts/secret.txt")
        self.assertEqual(status, 400, raw)
        self.assertNotIn(b"TOP_SECRET_FROM_RUN_B", raw)

        status, _, raw = self._req("GET", "/api/runs/run-a-sym/steps/topo_audit/artifacts/secret.txt?download=1")
        self.assertEqual(status, 400, raw)
        self.assertNotIn(b"TOP_SECRET_FROM_RUN_B", raw)

        status, _, raw = self._req("GET", "/api/runs/run-a-sym")
        self.assertEqual(status, 200)
        topo_a = next(s for s in json.loads(raw)["steps"] if s["step_id"] == "topo_audit")
        self.assertEqual(topo_a["artifacts"], [])

        # 2. >16 MiB file download MUST return 413 Payload Too Large (NEVER silently truncate with 200!)
        big_file = art_b / "big.bin"
        with big_file.open("wb") as fh:
            fh.truncate(16 * 1024 * 1024 + 1024)
        status, _, raw = self._req("GET", "/api/runs/run-b-sym/steps/topo_audit/artifacts/big.bin?download=1")
        self.assertEqual(status, 413, raw)
        self.assertEqual(json.loads(raw).get("code"), "payload_too_large")

        # 3. Non-UTF8 multi-chunk binary file (>64 KiB, <=16 MiB) streams intact byte-for-byte
        raw_bin = (b"\x00\xff\xfe\x80\x01\x02\x03\x04") * 20000  # 160 KiB
        (art_b / "stream.bin").write_bytes(raw_bin)
        status, hdrs, body = self._req("GET", "/api/runs/run-b-sym/steps/topo_audit/artifacts/stream.bin?download=1")
        self.assertEqual(status, 200)
        self.assertEqual(hdrs.get("content-type"), "application/octet-stream")
        self.assertEqual(body, raw_bin)

    def test_engines_endpoint_output_validation_and_reopen_refresh_spec(self) -> None:
        from workflow_runner import engines as wf_engines

        # 1. GET /api/engines returns exact frontend contract
        wf_engines.clear_engine_cache()
        status, _, raw = self._req("GET", "/api/engines")
        self.assertEqual(status, 200, raw)
        eng_data = json.loads(raw)
        self.assertIn("current", eng_data)
        self.assertEqual(eng_data["default_worker_kind"], "claude")
        self.assertIsInstance(eng_data["engines"], list)
        self.assertGreaterEqual(len(eng_data["engines"]), 3)
        for item in eng_data["engines"]:
            self.assertIn("kind", item)
            self.assertIn("label", item)
            self.assertIn("installed", item)

        # 2. Direct auth protects GET /api/engines too
        auth_tok = secrets.token_hex(12)
        auth_app = WorkflowApp(paths=self.paths, instance_id=self.instance_id, api_token=auth_tok, require_direct_auth=True)
        auth_srv = WorkflowHTTPServer(("127.0.0.1", 0), auth_app)
        auth_port = int(auth_srv.server_address[1])
        t = threading.Thread(target=auth_srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        t.start()
        self.addCleanup(lambda: (auth_srv.shutdown(), auth_srv.server_close(), t.join(timeout=2)))
        conn = http.client.HTTPConnection("127.0.0.1", auth_port, timeout=3)
        try:
            conn.request("GET", "/api/engines")
            r1 = conn.getresponse()
            r1.read()
            self.assertEqual(r1.status, 401)
            conn.request("GET", "/api/engines", headers={"X-Workflow-Token": auth_tok})
            r2 = conn.getresponse()
            r2.read()
            self.assertEqual(r2.status, 200)
        finally:
            conn.close()

        # 3. HTTP step done enforces output_schema and supports validate_output=False escape hatch
        status, _, raw = self._req(
            "POST",
            "/api/runs",
            {"workflow_id": "service-health-audit", "inputs": {"service_name": "api-schema.svc"}},
        )
        self.assertEqual(status, 201)
        run_id = json.loads(raw)["started"]["run_id"]
        status, _, raw = self._req("POST", f"/api/runs/{run_id}/steps/topo_audit/start", {"worker": "w1"})
        claim_id = json.loads(raw)["result"]["claim_id"]

        status, _, raw = self._req(
            "POST",
            f"/api/runs/{run_id}/steps/topo_audit/done",
            {"claim_id": claim_id, "output": {"wrong_key": 123, "anti_affinity_ok": "not-bool"}},
        )
        self.assertEqual(status, 400, raw)
        self.assertIn("output_schema", json.loads(raw)["error"])

        status, _, raw = self._req(
            "POST",
            f"/api/runs/{run_id}/steps/topo_audit/done",
            {"claim_id": claim_id, "output": {"wrong_key": 123}, "validate_output": False},
        )
        self.assertEqual(status, 200, raw)

        # 4. HTTP reopen supports refresh_spec=True
        status, _, raw = self._req(
            "POST",
            f"/api/runs/{run_id}/reopen",
            {"step_id": "topo_audit", "refresh_spec": True},
        )
        self.assertEqual(status, 200, raw)
        self.assertTrue(json.loads(raw)["result"]["spec_refreshed"])

    def test_daemon_background_timeout_sweep_enforces_overdue_steps(self) -> None:
        import time
        from datetime import datetime, timedelta, timezone

        from workflow_runner import server as wf_server

        wf_file = self.paths.workflows_dir / "bg-timeout.yaml"
        wf_file.write_text(
            """
id: bg-timeout
name: Background Timeout Sweep
version: "1.0.0"
execution_mode: router_managed
steps:
  - id: slow_step
    title: Slow Step
    timeout_sec: 10
    max_retries: 0
    prompt: slow task
""",
            encoding="utf-8",
        )
        past = datetime.now(timezone.utc) - timedelta(seconds=120)
        eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths), now_fn=lambda: past)
        started = eng.start("bg-timeout", {})
        run_id = started["run_id"]
        eng.step_start(run_id, "slow_step", worker="w-bg")

        stop_ev = threading.Event()
        t = wf_server._start_timeout_sweep_thread(self.paths, stop_ev, interval_sec=0.05)
        self.assertIsNotNone(t)
        try:
            deadline = time.monotonic() + 2.0
            final_status = None
            while time.monotonic() < deadline:
                st = WorkflowEngine(paths=self.paths, config=load_config(self.paths)).get_status(
                    run_id, readonly=True
                )
                step = st["steps"][0]
                if step["status"] == "failed" and step["timed_out"]:
                    final_status = st["status"]
                    break
                time.sleep(0.05)
            self.assertEqual(final_status, "failed")
        finally:
            stop_ev.set()
            if t is not None:
                t.join(timeout=1.0)

    def test_p1_dispatcher_off_still_confirms_overdue_autonomous_timeout_and_reap_without_dispatching(self) -> None:
        import time
        from datetime import datetime, timedelta, timezone

        from workflow_runner import server as wf_server
        from workflow_runner.executor import CommandResult

        wf_file = self.paths.workflows_dir / "auto-disp-off.yaml"
        wf_file.write_text(
            """
id: auto-disp-off
name: Autonomous Dispatcher Off Recovery
version: "1.0.0"
execution_mode: autonomous
steps:
  - id: slow_agent
    title: Slow Agent
    type: agent
    timeout_sec: 30
    max_retries: 0
    prompt: slow autonomous agent
""",
            encoding="utf-8",
        )
        past = datetime.now(timezone.utc) - timedelta(seconds=120)
        past_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths), now_fn=lambda: past)

        # Run 1: already-claimed autonomous agent step that is overdue on wall-clock timeout
        rid_overdue = past_eng.start("auto-disp-off", {})["run_id"]
        past_eng.step_start(rid_overdue, "slow_agent", worker="wf-off-slow-g0a1")

        # Run 2: ready autonomous step that MUST NOT be auto-dispatched when COLLIE_WF_DISPATCHER=off!
        rid_ready = past_eng.start("auto-disp-off", {})["run_id"]

        stop_calls: List[str] = []
        spawn_calls: List[List[str]] = []

        def fake_cli(argv: List[str], stdin_text: Any, timeout_sec: float) -> CommandResult:
            if len(argv) >= 2 and argv[1] == "show":
                return CommandResult(
                    returncode=0,
                    stdout="worker wf-off-slow-g0a1 (claude)\nstatus: working  pane: w1HR:p1\nlast active: 12-30 19:00 (2m ago)\n",
                )
            if len(argv) >= 3 and argv[1] == "stop":
                stop_calls.append(argv[2])
                return CommandResult(returncode=0, stdout='{"ok": true, "pane": "w1HR:p1", "stopped": true}')
            if len(argv) >= 2 and argv[1] == "spawn":
                spawn_calls.append(list(argv))
                return CommandResult(returncode=0, stdout="spawned")
            return CommandResult(returncode=0, stdout="ok")

        stop_ev = threading.Event()
        t = wf_server._start_timeout_sweep_thread(
            self.paths,
            stop_ev,
            interval_sec=0.05,
            cli_runner=fake_cli,
            reap_min_age_sec=0.0,
        )
        self.assertIsNotNone(t)
        try:
            deadline = time.monotonic() + 2.5
            settled = False
            while time.monotonic() < deadline:
                cur_eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
                st = cur_eng.get_status(rid_overdue, readonly=True)
                if st["status"] == "failed" and st["steps"][0]["timed_out"]:
                    settled = True
                    break
                time.sleep(0.05)
            self.assertTrue(settled, "overdue autonomous agent step must be stopped & settled with dispatcher=off")
            self.assertIn("wf-off-slow-g0a1", stop_calls)
            # Ready Run 2 MUST remain pending and never spawn!
            self.assertEqual(spawn_calls, [])
            st_ready = WorkflowEngine(paths=self.paths, config=load_config(self.paths)).get_status(
                rid_ready, readonly=True
            )
            self.assertEqual(st_ready["steps"][0]["status"], "pending")
        finally:
            stop_ev.set()
            if t is not None:
                t.join(timeout=1.0)


class TestDaemonServiceLifecycle(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="wf-daemon-test-"))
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
        plugin_update.install_or_update(plugin_dir=REPO_ROOT)
        self.paths = resolve_paths()
        # Use ephemeral port 0 so test never collides with live ports
        cfg = json.loads(self.paths.config_file.read_text(encoding="utf-8"))
        cfg["port"] = 0
        self.paths.config_file.write_text(json.dumps(cfg), encoding="utf-8")

    def tearDown(self) -> None:
        try:
            plugin_service.control(self.paths, "stop")
        except Exception:
            pass
        self.env_patch.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_start_status_web_url_and_stop(self) -> None:
        payload0, rc0 = plugin_status.build_status()
        self.assertEqual(rc0, 3)
        self.assertEqual(payload0["state"], "stopped")
        self.assertNotIn("web_url", payload0)

        rec = plugin_service.control(self.paths, "start")
        self.assertIsNotNone(rec)
        assert rec is not None
        self.assertGreaterEqual(rec["port"], 1024)

        payload1, rc1 = plugin_status.build_status()
        self.assertEqual(rc1, 0)
        self.assertEqual(payload1["state"], "running")
        self.assertEqual(payload1["web_url"], f"http://127.0.0.1:{rec['port']}/")
        self.assertEqual(payload1["pid"], rec["pid"])

        # Live HTTP request to started daemon: direct unauthenticated /api/* returns 401,
        # authenticated with per-instance api_token from 0600 runtime.json returns 200!
        conn = http.client.HTTPConnection("127.0.0.1", rec["port"], timeout=2)
        try:
            conn.request("GET", "/api/workflows")
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 401)
        finally:
            conn.close()

        conn2 = http.client.HTTPConnection("127.0.0.1", rec["port"], timeout=2)
        try:
            conn2.request("GET", "/api/workflows", headers={"X-Workflow-Token": rec["api_token"]})
            resp2 = conn2.getresponse()
            self.assertEqual(resp2.status, 200)
            data = json.loads(resp2.read())
            self.assertEqual(len(data["workflows"]), 6)
            self.assertIn("service-health-audit", {w["id"] for w in data["workflows"]})
        finally:
            conn2.close()

        # Restart rollback / preservation on port conflict: occupy another port, set config to it,
        # restart MUST fail cleanly while preserving the original healthy daemon!
        import socket as _socket

        blocker = _socket.socket(_socket.AF_INET, _socket.SOCK_STREAM)
        blocker.bind(("127.0.0.1", 0))
        blocker.listen(1)
        busy_port = int(blocker.getsockname()[1])
        try:
            cfg_data = json.loads(self.paths.config_file.read_text(encoding="utf-8"))
            cfg_data["port"] = busy_port
            self.paths.config_file.write_text(json.dumps(cfg_data), encoding="utf-8")
            with self.assertRaises(plugin_service.ServiceError):
                plugin_service.control(self.paths, "restart")

            # Original daemon MUST still be running and passing HMAC health proof!
            payload_after, rc_after = plugin_status.build_status()
            self.assertEqual(rc_after, 0)
            self.assertEqual(payload_after["state"], "running")
            self.assertEqual(payload_after["port"], rec["port"])
        finally:
            blocker.close()
            cfg_data = json.loads(self.paths.config_file.read_text(encoding="utf-8"))
            cfg_data["port"] = 0
            self.paths.config_file.write_text(json.dumps(cfg_data), encoding="utf-8")

        plugin_service.control(self.paths, "stop")
        payload2, rc2 = plugin_status.build_status()
        self.assertEqual(rc2, 3)
        self.assertEqual(payload2["state"], "stopped")
        self.assertNotIn("web_url", payload2)

    def test_http_gate_decide_rejects_stale_expected_generation_with_409(self) -> None:
        from workflow_runner.server import RequestError

        app = WorkflowApp(paths=self.paths, hook_notifier=lambda *a, **kw: {"dispatched": True})
        eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        rid = eng.start("service-health-audit", {"service_name": "http-gen.svc"})["run_id"]
        for sid in ("topo_audit", "traffic_host_audit", "risk_synthesis"):
            cid = eng.step_start(rid, sid, worker="w")["claim_id"]
            eng.step_done(rid, sid, summary="ok", claim_id=cid)

        # Reopen upstream -> delivery_gate moves to generation=1
        eng.reopen(rid, "risk_synthesis", reason="new evidence")
        cid2 = eng.step_start(rid, "risk_synthesis", worker="w2")["claim_id"]
        eng.step_done(rid, "risk_synthesis", summary="ok2", claim_id=cid2)

        with self.assertRaises(RequestError) as cm:
            app.gate_decide(
                rid,
                "delivery_gate",
                {"choice": "中止不归档", "expected_generation": 0, "request_id": "stale-req"},
            )
        self.assertEqual(cm.exception.status, 409)
        self.assertEqual(cm.exception.code, "conflict")

        ok = app.gate_decide(
            rid,
            "delivery_gate",
            {"choice": "中止不归档", "expected_generation": 1, "request_id": "fresh-req"},
        )
        self.assertTrue(ok["ok"])
        self.assertEqual(ok["result"]["generation"], 1)

    def test_p1_11_get_workflow_single_read_etag_spec_consistency_and_id_check(self) -> None:
        from workflow_runner import server as server_mod
        from workflow_runner.server import RequestError

        app = WorkflowApp(paths=self.paths)
        wf_path = self.paths.workflows_dir / "race-wf.yaml"
        v1_yaml = (
            "id: race-wf\n"
            "name: Version One\n"
            "version: '1.0.0'\n"
            "steps:\n"
            "  - id: s1\n"
            "    type: agent\n"
            "    prompt: 'v1'\n"
        )
        v2_yaml = (
            "id: race-wf\n"
            "name: Version Two\n"
            "version: '2.0.0'\n"
            "steps:\n"
            "  - id: s1\n"
            "    type: agent\n"
            "    prompt: 'v2'\n"
        )
        wf_path.write_text(v1_yaml, encoding="utf-8")

        orig_resolve = server_mod._resolve_managed_workflow

        def _swap_during_resolve(wf_dir, wf_ref, cfg):
            res = orig_resolve(wf_dir, wf_ref, cfg)
            # Simulate concurrent write replacing file content right after discovery
            wf_path.write_text(v2_yaml, encoding="utf-8")
            return res

        with mock.patch.object(server_mod, "_resolve_managed_workflow", side_effect=_swap_during_resolve):
            got = app.get_workflow("race-wf")
        # YAML, ETag, spec, and DAG MUST all come from v2 (never old v1 spec + new v2 ETag!)
        self.assertEqual(got["spec"]["name"], "Version Two")
        self.assertEqual(got["spec"]["version"], "2.0.0")
        self.assertEqual(got["yaml"], v2_yaml)
        self.assertEqual(got["etag"], server_mod._content_etag(v2_yaml))

        # Concurrent ID replacement inside the file MUST NOT return another workflow under requested ID
        def _rename_during_resolve(wf_dir, wf_ref, cfg):
            res = orig_resolve(wf_dir, wf_ref, cfg)
            wf_path.write_text(v2_yaml.replace("id: race-wf", "id: other-wf"), encoding="utf-8")
            return res

        with mock.patch.object(server_mod, "_resolve_managed_workflow", side_effect=_rename_during_resolve):
            with self.assertRaises(RequestError) as cm:
                app.get_workflow("race-wf")
            self.assertEqual(cm.exception.status, 404)

    def test_p1_12_approve_draft_validates_inputs_before_promote_and_reports_start_failure(self) -> None:
        from workflow_runner.server import RequestError

        app = WorkflowApp(paths=self.paths, hook_notifier=lambda *a, **kw: {"dispatched": False})
        draft_yaml = (
            "id: int-input-wf\n"
            "name: Int Input WF\n"
            "version: '1.0.0'\n"
            "inputs:\n"
            "  count:\n"
            "    type: integer\n"
            "    required: true\n"
            "steps:\n"
            "  - id: s1\n"
            "    type: agent\n"
            "    prompt: 'count={{ inputs.count }}'\n"
        )
        app.create_draft({"id": "int-input-wf", "yaml": draft_yaml})
        draft_file = self.paths.drafts_dir / "int-input-wf.yaml"
        active_file = self.paths.workflows_dir / "int-input-wf.yaml"
        self.assertTrue(draft_file.exists())
        self.assertFalse(active_file.exists())

        # Missing required integer input -> 400 BEFORE promoting or deleting draft!
        with self.assertRaises(RequestError) as cm:
            app.approve_draft("int-input-wf", {"start_after": True, "inputs": {}})
        self.assertEqual(cm.exception.status, 400)
        self.assertTrue(draft_file.exists(), "draft MUST remain intact when input pre-validation fails")
        self.assertFalse(active_file.exists(), "active workflow MUST NOT be promoted on invalid start inputs")

        # Post-promotion start failure MUST report explicit approved=True & start_failed=True
        with mock.patch.object(app, "start_run", side_effect=RuntimeError("simulated sqlite disk full")):
            res = app.approve_draft("int-input-wf", {"start_after": True, "inputs": {"count": 3}})
        self.assertTrue(res["ok"])
        self.assertTrue(res["approved"])
        self.assertTrue(res["start_failed"])
        self.assertIn("simulated sqlite disk full", res["start_error"])
        self.assertTrue(active_file.exists())
        self.assertFalse(draft_file.exists())

    def test_p1_14_http_gate_preview_endpoint_and_generation_conflict(self) -> None:
        from workflow_runner.server import RequestError

        app = WorkflowApp(paths=self.paths, hook_notifier=lambda *a, **kw: {"dispatched": False})
        eng = WorkflowEngine(paths=self.paths, config=load_config(self.paths))
        rid = eng.start("service-health-audit", {"service_name": "pv.svc"})["run_id"]
        for sid in ("topo_audit", "traffic_host_audit", "risk_synthesis"):
            cid = eng.step_start(rid, sid, worker="w")["claim_id"]
            eng.step_done(rid, sid, summary="ok", claim_id=cid)

        data = app.gate_preview(
            rid,
            "delivery_gate",
            {"choice": "仅本地归档报告", "expected_generation": 0},
        )
        self.assertTrue(data["ok"])
        self.assertEqual([s["id"] for s in data["preview"]["will_run"]], ["archive_deliver"])
        self.assertEqual(data["preview"]["generation"], 0)

        with self.assertRaises(RequestError) as cm:
            app.gate_preview(
                rid,
                "delivery_gate",
                {"choice": "仅本地归档报告", "expected_generation": 9},
            )
        self.assertEqual(cm.exception.status, 409)

    def test_p1_18_proxy_guard_accepts_collie_bin_dir_and_rejects_writable(self) -> None:
        custom_dir = self.tmp / "custom-collie-bin"
        custom_dir.mkdir(mode=0o755)
        custom_bin = custom_dir / "collie"
        custom_bin.write_text("#!/bin/sh\n", encoding="utf-8")
        custom_bin.chmod(0o755)

        with mock.patch.dict(os.environ, {"COLLIE_BIN_DIR": str(custom_dir)}):
            bins = proxy_guard._binaries(self.paths.collie_dir)
        self.assertTrue(any(os.path.samestat(b, custom_bin.stat()) for b in bins))

        # World-writable binary MUST be rejected even when pointed to by COLLIE_BIN_DIR
        custom_bin.chmod(0o777)
        with mock.patch.dict(os.environ, {"COLLIE_BIN_DIR": str(custom_dir)}):
            bins_unsafe = proxy_guard._binaries(self.paths.collie_dir)
        self.assertFalse(any(os.path.samestat(b, custom_bin.stat()) for b in bins_unsafe))

    def test_p1_2_http_gate_preview_forwards_note_and_p1_3_start_run_expected_etag_prevents_overwrite_race(self) -> None:
        from workflow_runner.server import RequestError

        app = WorkflowApp(paths=self.paths, hook_notifier=lambda *a, **kw: {"dispatched": False})

        # Part A (P1-3): Client A saves v1 -> gets etag_v1; Client B concurrently overwrites to v2;
        # Client A's start_run carrying expected_etag=etag_v1 MUST fail with 409 etag_mismatch!
        v1_yaml = (
            "id: etag-launch-wf\n"
            "name: ETag Launch v1\n"
            "version: '1.0.0'\n"
            "execution_mode: router_managed\n"
            "steps:\n"
            "  - id: s1\n"
            "    type: shell\n"
            "    safety: read_only\n"
            "    command: 'echo from-v1'\n"
        )
        v2_yaml = v1_yaml.replace("ETag Launch v1", "ETag Launch v2").replace("echo from-v1", "echo from-v2")
        created = app.create_workflow({"yaml": v1_yaml})
        etag_v1 = created["etag"]

        # Simulate Client B saving v2 between Client A's PUT and POST /api/runs
        saved_v2 = app.save_workflow("etag-launch-wf", {"yaml": v2_yaml, "expected_etag": etag_v1})
        etag_v2 = saved_v2["etag"]
        self.assertNotEqual(etag_v1, etag_v2)

        with self.assertRaises(RequestError) as cm_etag:
            app.start_run({"workflow_id": "etag-launch-wf", "inputs": {}, "expected_etag": etag_v1})
        self.assertEqual(cm_etag.exception.status, 409)
        self.assertEqual(cm_etag.exception.code, "etag_mismatch")

        # Starting with the matching etag_v2 succeeds and snapshots v2
        started_v2 = app.start_run({"workflow_id": "etag-launch-wf", "inputs": {}, "expected_etag": etag_v2})
        self.assertEqual(started_v2["run"]["workflow_snapshot"]["steps"][0]["command"], "echo from-v2")

        # Part B (P1-2): HTTP gate_preview forwards `note` so note-dependent write steps are accurately reported
        note_yaml = (
            "id: http-note-preview\n"
            "name: HTTP Note Preview\n"
            "version: '1.0.0'\n"
            "execution_mode: router_managed\n"
            "steps:\n"
            "  - id: g\n"
            "    type: gate\n"
            "    options:\n"
            "      - label: 批准\n"
            "        value: approve\n"
            "      - label: 拒绝\n"
            "        value: reject\n"
            "  - id: note_write\n"
            "    type: shell\n"
            "    needs: [g]\n"
            "    safety: local_write\n"
            "    when: \"{{ steps.g.note != '' }}\"\n"
            "    command: 'echo write'\n"
        )
        app.create_workflow({"yaml": note_yaml})
        rid = app.start_run({"workflow_id": "http-note-preview", "inputs": {}})["started"]["run_id"]
        pv_no_note = app.gate_preview(rid, "g", {"choice": "approve", "note": "", "expected_generation": 0})
        self.assertEqual(pv_no_note["preview"]["will_run"], [])
        self.assertFalse(pv_no_note["preview"]["has_write"])

        pv_with_note = app.gate_preview(rid, "g", {"choice": "approve", "note": "approved-reason", "expected_generation": 0})
        self.assertEqual([s["id"] for s in pv_with_note["preview"]["will_run"]], ["note_write"])
        self.assertTrue(pv_with_note["preview"]["has_write"])

    def test_pr19_macos_process_ticks_verifies_uid_lstart_cmdline_and_rejects_pid_reuse(self) -> None:
        import subprocess

        uid = os.getuid()
        state_dir_str = str(self.paths.state_dir.expanduser().resolve())
        valid_cmd = f"/usr/bin/python3 -EB {plugin_service.ENTRY} _serve --state-dir {state_dir_str}"

        def _fake_ps_output(stdout_text: str, rc: int = 0) -> subprocess.CompletedProcess[str]:
            return subprocess.CompletedProcess(["ps"], rc, stdout=stdout_text, stderr="")

        # Force non-/proc (macOS) branch in process_ticks
        with mock.patch.object(Path, "is_dir", return_value=False):
            # 1. Exact matching UID + daemon cmdline + lstart -> returns deterministic positive timestamp
            with mock.patch.object(
                subprocess,
                "run",
                return_value=_fake_ps_output(f"  {uid} Thu Dec 31 16:53:28 2026 {valid_cmd}\n"),
            ):
                t1 = plugin_service.process_ticks(42424, self.paths)
                t1_again = plugin_service.process_ticks(42424, self.paths)
            self.assertIsInstance(t1, int)
            assert t1 is not None
            self.assertGreater(t1, 1)
            self.assertEqual(t1, t1_again)

            # 2. PID reused by an unrelated process -> returns None (refuses to signal)
            with mock.patch.object(
                subprocess,
                "run",
                return_value=_fake_ps_output(f"  {uid} Thu Dec 31 16:55:00 2026 /bin/sleep 999\n"),
            ):
                self.assertIsNone(plugin_service.process_ticks(42424, self.paths))

            # 3. PID reused by a different user -> returns None
            with mock.patch.object(
                subprocess,
                "run",
                return_value=_fake_ps_output(f"  {uid + 1} Thu Dec 31 16:53:28 2026 {valid_cmd}\n"),
            ):
                self.assertIsNone(plugin_service.process_ticks(42424, self.paths))

            # 4. Same command started at a later timestamp -> different ticks token (verified_record rejects stale PID)
            with mock.patch.object(
                subprocess,
                "run",
                return_value=_fake_ps_output(f"  {uid} Thu Dec 31 17:10:00 2026 {valid_cmd}\n"),
            ):
                t2 = plugin_service.process_ticks(42424, self.paths)
            self.assertIsInstance(t2, int)
            self.assertNotEqual(t1, t2)

    def test_pr19_uninstall_removes_owned_cli_wrapper_only_and_manifest_declares_uninstall_cmd(self) -> None:
        manifest = json.loads((REPO_ROOT / "plugin.json").read_text(encoding="utf-8"))
        self.assertEqual(
            manifest.get("uninstall_cmd"),
            ["python3", "-EB", "${PLUGIN_DIR}/service.py", "uninstall"],
        )

        # Owned wrapper installed by update.py is cleanly removed on uninstall
        self.assertTrue(self.paths.cli_bin.is_file())
        res = plugin_service.control(self.paths, "uninstall")
        self.assertIsNotNone(res)
        assert res is not None
        self.assertTrue(res["cli_removed"])
        self.assertFalse(self.paths.cli_bin.exists())

        # Unrelated user script at the same path MUST NOT be deleted
        self.paths.cli_bin.parent.mkdir(parents=True, exist_ok=True)
        self.paths.cli_bin.write_text("#!/bin/sh\necho custom-user-tool\n", encoding="utf-8")
        self.paths.cli_bin.chmod(0o755)
        res2 = plugin_service.control(self.paths, "uninstall")
        self.assertIsNotNone(res2)
        assert res2 is not None
        self.assertFalse(res2["cli_removed"])
        self.assertTrue(self.paths.cli_bin.exists())


if __name__ == "__main__":
    unittest.main()

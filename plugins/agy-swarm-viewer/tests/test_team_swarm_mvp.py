#!/usr/bin/env python3
"""Comprehensive isolated unit, concurrency, resilience, CLI, and Mock-Hub E2E
tests for the Team Agent / Swarm Plugin MVP.

Strict isolation guarantees:
- Uses only temporary directories and ephemeral loopback ports.
- NEVER touches `~/.gemini/`, `~/.collie/`, or any live Hub on `:7788`.
"""

from __future__ import annotations

import http.client
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote, urlsplit

PLUGIN_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PLUGIN_DIR))

from hub_client import CollieHubClient, HubAPIError, validate_web_base_url  # noqa: E402
from prompts import REMOTE_BOOTSTRAP_CMD, build_agent_initial_prompt, build_agent_wake_prompt, build_remote_bootstrap_cmd, compute_ctl_sha256  # noqa: E402
from server import (  # noqa: E402
    BridgeServer,
    UpstreamSwarmBoard,
    find_node_bin,
    find_sidecar_sdk_loader,
    find_swarm_board_dir,
    pick_free_loopback_port,
)
from swarm_store import (  # noqa: E402
    ManagedSwarmStore,
    derive_member_token,
    derive_ui_token,
    discover_available_agent_kinds,
    managed_conv_id,
    normalize_machine,
    validate_agent_kind,
)
from wake_engine import WakeEngine, parse_mentions  # noqa: E402


class MockCollieHubState:
    """Stateful mock of Collie Hub v0.5.1/v0.5.2 `/api/super/*` endpoints."""

    def __init__(self, expected_token: str = "mock-hub-token") -> None:
        self.expected_token = expected_token
        self.lock = threading.Lock()
        self.workers: Dict[str, Dict[str, Any]] = {}
        self.events: List[Dict[str, Any]] = []
        # Inject transient failures: worker_name -> list of status codes to return before normal handling
        self.send_faults: Dict[str, List[int]] = {}
        self.spawn_faults: Dict[str, List[int]] = {}
        self.reply_faults: List[int] = []
        self.reply_seq: int = 9000
        self.hook_faults: List[int] = []
        self.hook_seq: int = 8000
        self.hook_seen_keys: set[str] = set()
        self.hook_base_url: str = "http://192.0.2.10:7788"
        self.send_delay_sec: float = 0.0
        self.spawn_delay_sec: float = 0.0
        self.stop_faults: Dict[str, List[int]] = {}
        self.spawn_drop_response: set[str] = set()
        self.stop_truncate_response: Dict[str, int] = {}
        self.worker_delay_sec: float = 0.0
        self.active_sends: Dict[str, int] = {}
        self.max_concurrent_sends: Dict[str, int] = {}
        self.machines: List[Dict[str, Any]] = [
            {
                "id": "",
                "name": "hub-node",
                "os": "linux/amd64",
                "home": "/home/demo",
                "local": True,
                "online": True,
                "agents": ["claude", "codex", "agy"],
                "plugin_agents": ["custom-claude-bridge"],
            },
            {
                "id": "worker-linux-1",
                "name": "worker-linux-1",
                "os": "linux/amd64",
                "home": "/home/demo",
                "local": False,
                "online": True,
                "agents": ["claude", "codex", "agy"],
            },
            {
                "id": "mac-node-1",
                "name": "mac-node-1",
                "os": "darwin/arm64",
                "home": "/Users/demo",
                "local": False,
                "online": True,
                "agents": ["claude", "codex", "agy"],
            },
        ]
        self.machine_tokens: Dict[str, str] = {
            "mock-node-linux-token": "worker-linux-1",
            "mock-node-mac-token": "mac-node-1",
        }
        self.browser_tokens: set[str] = {"mock-mac-ui-token"}
        self.proxy_plugin_port: int = 0
        self.local_session_exchanges: int = 0
        self.reject_unknown_no_turn_end_wake: bool = False

    def hibernate_worker(self, name: str, *, with_session: bool = True) -> None:
        with self.lock:
            w = self.workers.get(name)
            if w is not None:
                w["status"] = "gone"
                w["ended"] = True
                w["stopped"] = False
                w["session"] = f"sess-{name}" if with_session else ""


class MockCollieHubServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, addr: Tuple[str, int], state: MockCollieHubState) -> None:
        super().__init__(addr, MockCollieHubHandler)
        self.hub_state = state


class MockCollieHubHandler(BaseHTTPRequestHandler):
    server: MockCollieHubServer

    def log_message(self, fmt: str, *args: Any) -> None:
        pass

    def _send(self, status: int, obj: Dict[str, Any]) -> None:
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _extract_bearer(self) -> str:
        auth = (self.headers.get("Authorization") or "").strip()
        if auth.lower().startswith("bearer "):
            return auth[7:].strip()
        return ""

    def _check_auth(self) -> bool:
        tok = self._extract_bearer()
        if tok != self.server.hub_state.expected_token:
            self._send(401, {"error": "unauthorized"})
            return False
        return True

    def _proxy_plugin_request(self, method: str, raw_body: Optional[bytes] = None) -> None:
        st = self.server.hub_state
        tok = self._extract_bearer()
        # Mirrors Collie Hub pluginAuth: accepts master token OR browser ui_token, rejects raw machine tokens!
        if tok != st.expected_token and tok not in st.browser_tokens:
            self._send(401, {"error": "unauthorized"})
            return
        if not st.proxy_plugin_port:
            self._send(503, {"error": "plugin proxy target not configured"})
            return
        prefix = "/plugins/agy-swarm-viewer"
        parsed = urlsplit(self.path)
        sub_path = parsed.path[len(prefix) :] or "/"
        if parsed.query:
            sub_path = f"{sub_path}?{parsed.query}"
        fwd_headers: Dict[str, str] = {
            "Accept": self.headers.get("Accept") or "*/*",
            "X-Forwarded-Prefix": prefix,
        }
        for passthrough in ("X-Swarm-Member-Token", "X-Swarm-UI-Token", "X-Swarm-Token", "X-Collie-Web-Origin"):
            val = self.headers.get(passthrough)
            if val:
                fwd_headers[passthrough] = val
        if raw_body is not None:
            fwd_headers["Content-Type"] = self.headers.get("Content-Type") or "application/json"
        conn = http.client.HTTPConnection("127.0.0.1", st.proxy_plugin_port, timeout=10.0)
        try:
            conn.request(method, sub_path, body=raw_body, headers=fwd_headers)
            resp = conn.getresponse()
            body_out = resp.read()
            ctype = resp.getheader("Content-Type") or "application/octet-stream"
            self.send_response(resp.status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body_out)))
            self.end_headers()
            self.wfile.write(body_out)
        finally:
            conn.close()

    def _read_body(self) -> Dict[str, Any]:
        length = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(length) if length > 0 else b"{}"
        return json.loads(raw.decode("utf-8"))

    def do_GET(self) -> None:
        path = urlsplit(self.path).path
        if path.startswith("/plugins/agy-swarm-viewer/"):
            self._proxy_plugin_request("GET")
            return
        if not self._check_auth():
            return
        if path == "/api/state":
            self._send(200, {"ok": True, "machines": list(self.server.hub_state.machines)})
            return
        if path == "/api/super/integrations":
            self._send(200, {"hook_base_url": self.server.hub_state.hook_base_url, "integrations": []})
            return
        prefix = "/api/super/worker/"
        if path.startswith(prefix):
            wname = path[len(prefix) :].strip("/")
            if self.server.hub_state.worker_delay_sec > 0:
                time.sleep(self.server.hub_state.worker_delay_sec)
            with self.server.hub_state.lock:
                self.server.hub_state.events.append({"op": "get_worker", "worker": wname})
                wk = self.server.hub_state.workers.get(wname)
                if wk is None:
                    self._send(404, {"error": "unknown worker"})
                    return
                self._send(200, {"worker": dict(wk)})
            return
        self._send(404, {"error": "not found"})

    def do_POST(self) -> None:
        path = urlsplit(self.path).path
        st = self.server.hub_state
        if path.startswith("/plugins/agy-swarm-viewer/"):
            length = int(self.headers.get("Content-Length") or "0")
            raw = self.rfile.read(length) if length > 0 else b""
            self._proxy_plugin_request("POST", raw_body=raw)
            return
        if path == "/api/node/local-session":
            tok = self._extract_bearer()
            if tok not in st.machine_tokens:
                self._send(401, {"error": "node identity required"})
                return
            body = self._read_body()
            with st.lock:
                st.local_session_exchanges += 1
                existing = str(body.get("ui_token") or "").strip()
                if existing and existing in st.browser_tokens:
                    minted = existing
                else:
                    minted = f"mock-exchanged-ui-{st.machine_tokens[tok]}"
                    st.browser_tokens.add(minted)
            self._send(200, {"token": minted, "id": f"local-ui-{st.machine_tokens[tok]}"})
            return
        if not self._check_auth():
            return
        body = self._read_body()

        if path == "/api/super/spawn":
            if st.reject_unknown_no_turn_end_wake and "no_turn_end_wake" in body:
                with st.lock:
                    st.events.append({"op": "spawn_unknown_field_400", "worker": str(body.get("resume") or body.get("name") or "")})
                self._send(400, {"error": 'json: unknown field "no_turn_end_wake"'})
                return
            if st.spawn_delay_sec > 0:
                time.sleep(st.spawn_delay_sec)
            resume = str(body.get("resume") or "").strip()
            wname = resume or str(body.get("name") or "").strip()
            with st.lock:
                faults = st.spawn_faults.get(wname)
                if faults:
                    code = faults.pop(0)
                    st.events.append({"op": "spawn_fault", "worker": wname, "status": code})
                    self._send(code, {"error": f"injected spawn {code}"})
                    return
                if resume:
                    old = st.workers.get(resume)
                    if old is None:
                        self._send(400, {"error": f"unknown worker {resume}"})
                        return
                    if not old.get("session"):
                        self._send(400, {"error": f"worker {resume} has no resumable session"})
                        return
                    old["status"] = "working"
                    old["ended"] = False
                    old["stopped"] = False
                    old["last_task"] = body.get("task", "")
                    if "no_turn_end_wake" in body:
                        old["no_turn_end_wake"] = bool(body.get("no_turn_end_wake"))
                    st.events.append({
                        "op": "resume",
                        "worker": resume,
                        "or_send": bool(body.get("or_send")),
                        "no_turn_end_wake": body.get("no_turn_end_wake"),
                        "has_no_turn_end_wake": "no_turn_end_wake" in body,
                        "task": body.get("task", ""),
                    })
                    resp_obj: Dict[str, Any] = {"worker": resume, "action": "resume", "status": "started"}
                    if old.get("no_turn_end_wake"):
                        resp_obj["no_turn_end_wake"] = True
                    self._send(202, resp_obj)
                    return

                st.workers[wname] = {
                    "name": wname,
                    "kind": body.get("kind", "claude"),
                    "cwd": body.get("cwd", ""),
                    "has_cwd": "cwd" in body,
                    "machine": body.get("machine", ""),
                    "has_machine": "machine" in body,
                    "no_turn_end_wake": bool(body.get("no_turn_end_wake", False)),
                    "has_no_turn_end_wake": "no_turn_end_wake" in body,
                    "model": body.get("model", ""),
                    "status": "working",
                    "ended": False,
                    "stopped": False,
                    "session": f"sess-{wname}",
                    "task": body.get("task", ""),
                }
                st.events.append({
                    "op": "spawn",
                    "worker": wname,
                    "kind": body.get("kind", "claude"),
                    "cwd": body.get("cwd", ""),
                    "has_cwd": "cwd" in body,
                    "machine": body.get("machine", ""),
                    "has_machine": "machine" in body,
                    "no_turn_end_wake": body.get("no_turn_end_wake"),
                    "has_no_turn_end_wake": "no_turn_end_wake" in body,
                    "model": body.get("model", ""),
                    "task": body.get("task", ""),
                })
            resp_spawn: Dict[str, Any] = {"worker": wname, "kind": body.get("kind", "claude"), "status": "started"}
            req_m = str(body.get("machine") or "").strip()
            if req_m == "auto":
                resp_spawn["machine"] = "worker-linux-1"
            elif req_m:
                resp_spawn["machine"] = req_m
            else:
                resp_spawn["machine"] = "hub"
            if body.get("no_turn_end_wake"):
                resp_spawn["no_turn_end_wake"] = True
            with st.lock:
                drop_resp = wname in st.spawn_drop_response
            if drop_resp:
                # Worker IS already started on Hub, but HTTP response is dropped/truncated before reaching client!
                self.close_connection = True
                return
            self._send(202, resp_spawn)
            return

        if path == "/api/super/send":
            to = str(body.get("to") or "").strip()
            with st.lock:
                cur = st.active_sends.get(to, 0) + 1
                st.active_sends[to] = cur
                st.max_concurrent_sends[to] = max(st.max_concurrent_sends.get(to, 0), cur)
            try:
                if st.send_delay_sec > 0:
                    time.sleep(st.send_delay_sec)
                with st.lock:
                    faults = st.send_faults.get(to)
                    if faults:
                        code = faults.pop(0)
                        st.events.append({"op": "send_fault", "worker": to, "status": code})
                        self._send(code, {"error": f"worker is hibernating, retry in a moment ({code})"})
                        return
                    wk = st.workers.get(to)
                    if wk is None or wk.get("ended") or wk.get("stopped"):
                        st.events.append({"op": "send_404", "worker": to})
                        self._send(404, {"error": f"no running worker named {to}"})
                        return
                    wk["status"] = "working"
                    wk["last_send"] = body.get("text", "")
                    st.events.append({"op": "send", "worker": to, "text": body.get("text", ""), "if_busy": body.get("if_busy", "")})
                self._send(202, {"trigger": "t1", "status": "queued", "worker_status": "working", "queued": 1})
            finally:
                with st.lock:
                    st.active_sends[to] = max(0, st.active_sends.get(to, 1) - 1)
            return

        if path == "/api/super/stop":
            wname = str(body.get("worker") or "").strip()
            with st.lock:
                trunc_left = st.stop_truncate_response.get(wname, 0)
                if trunc_left > 0:
                    st.stop_truncate_response[wname] = trunc_left - 1
                    st.events.append({"op": "stop_truncated", "worker": wname})
                    # Send HTTP 200 with truncated/malformed JSON body
                    bad = b'{"ok": tru'
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(bad)))
                    self.end_headers()
                    self.wfile.write(bad)
                    return
                faults = st.stop_faults.get(wname)
                if faults:
                    code = faults.pop(0)
                    st.events.append({"op": "stop_fault", "worker": wname, "status": code})
                    self._send(code, {"error": f"injected stop failure {code}"})
                    return
                wk = st.workers.get(wname)
                if wk is None:
                    self._send(404, {"error": "unknown worker"})
                    return
                wk["status"] = "gone"
                wk["stopped"] = True
                wk["ended"] = True
                st.events.append({"op": "stop", "worker": wname, "force": bool(body.get("force"))})
            self._send(200, {"ok": True, "worker": wname, "stopped": True})
            return

        if path == "/api/super/reply":
            with st.lock:
                if st.reply_faults:
                    code = st.reply_faults.pop(0)
                    st.events.append({"op": "reply_fault", "status": code, "topic": body.get("topic", "")})
                    self._send(code, {"error": f"injected reply error {code}"})
                    return
                st.reply_seq += 1
                eid = f"e{st.reply_seq}"
                st.events.append({
                    "op": "reply",
                    "entry": eid,
                    "text": body.get("text", ""),
                    "topic": body.get("topic", ""),
                    "thread": body.get("thread", ""),
                    "pane": body.get("pane", ""),
                    "source_label": body.get("source_label", ""),
                    "source_url": body.get("source_url", ""),
                    "summary": body.get("summary", ""),
                })
            self._send(200, {"ok": True, "entry": eid, "topic": body.get("topic", "")})
            return

        if path.startswith("/hooks/"):
            src = path[len("/hooks/") :].strip("/")
            with st.lock:
                if st.hook_faults:
                    code = st.hook_faults.pop(0)
                    st.events.append({"op": "hook_fault", "source": src, "status": code})
                    self._send(code, {"error": f"injected hook error {code}"})
                    return
                idem = (self.headers.get("X-Idempotency-Key") or str(body.get("id") or "")).strip()
                thread = (self.headers.get("X-Collie-Thread") or str(body.get("thread") or "")).strip()
                topic_hdr = (self.headers.get("X-Collie-Topic") or "").strip()
                if idem and idem in st.hook_seen_keys:
                    st.events.append({"op": "hook_duplicate", "source": src, "idempotency_key": idem})
                    self._send(202, {"ok": True, "duplicate": True})
                    return
                if idem:
                    st.hook_seen_keys.add(idem)
                st.hook_seq += 1
                tid = f"t{st.hook_seq}"
                st.events.append({
                    "op": "hook",
                    "source": src,
                    "trigger": tid,
                    "action": "candidate",
                    "thread": thread,
                    "from": str(body.get("from") or ""),
                    "topic": str(body.get("topic") or ""),
                    "topic_header": topic_hdr,
                    "idempotency_key": idem,
                    "text": str(body.get("text") or ""),
                    "meta": body.get("meta") if isinstance(body.get("meta"), dict) else {},
                })
            self._send(202, {"ok": True, "trigger": tid, "action": "candidate"})
            return

        self._send(404, {"error": "unknown endpoint"})


class TestTeamSwarmUnits(unittest.TestCase):
    """Pure unit & concurrency tests for store, mentions, wake engine, and hub client."""

    def test_01_store_crud_validation_and_concurrent_appends(self) -> None:
        with tempfile.TemporaryDirectory(prefix="swarm-store-unit-") as tdir:
            store = ManagedSwarmStore(Path(tdir) / "managed")
            created = store.create_swarm(
                title="Payment Refactor",
                goal="Refactor payment service with unit tests",
                template="coord-dev-verify",
                cwd="/tmp/repo",
                default_kind="claude",
            )
            slug = created["meta"]["slug"]
            self.assertEqual(created["meta"]["id"], managed_conv_id(slug))
            self.assertEqual(set(created["members"].keys()), {"coordinator", "builder", "verifier"})
            self.assertEqual(created["first_message"]["seq"], 1)

            # Native swarm_board files exist on disk
            sdir = store.managed_base / slug / ".system_generated" / "swarm"
            for fname in ("meta.json", "members.json", "board.jsonl", "plan.json"):
                self.assertTrue((sdir / fname).is_file(), fname)
            plan = json.loads((sdir / "plan.json").read_text(encoding="utf-8"))
            self.assertEqual({t["tasks"][0] for t in plan["threads"]}, {"builder", "verifier"})

            # Validation guards
            with self.assertRaises(ValueError):
                store.create_swarm(title="Bad Slug", slug="../escape")
            with self.assertRaises(ValueError):
                store.add_member(slug, name="all", role="worker")
            with self.assertRaises(ValueError):
                store.add_member(slug, name="coordinator", role="worker")
            with self.assertRaises(ValueError):
                store.add_member(slug, name="BadName!", role="worker")

            # Concurrent appends: 12 threads * 5 messages = 60 messages -> seq 2..61 strictly contiguous
            errors: List[Exception] = []

            def worker_post(tid: int) -> None:
                try:
                    for i in range(5):
                        store.append_message(slug, agent="builder", text=f"thread-{tid}-msg-{i}")
                except Exception as exc:
                    errors.append(exc)

            threads = [threading.Thread(target=worker_post, args=(i,)) for i in range(12)]
            for th in threads:
                th.start()
            for th in threads:
                th.join()
            self.assertEqual(errors, [])
            msgs, head_seq = store.read_board(slug, after_seq=0, limit=500)
            self.assertEqual(head_seq, 61)
            self.assertEqual([m["seq"] for m in msgs], list(range(1, 62)))

            # Archive blocks subsequent posts
            closed = store.close_swarm(slug, summary="Done")
            self.assertFalse(closed["already_archived"])
            with self.assertRaises(RuntimeError):
                store.append_message(slug, agent="human", text="after close")

    def test_02_mention_parser_edge_cases(self) -> None:
        members = {
            "coordinator": {"killed": False},
            "builder": {"killed": False},
            "verifier": {"killed": False},
            "retired-1": {"killed": True},
        }
        text = (
            "Hi @builder and @verifier! Ignore email test@builder.com and "
            "inline `@coordinator` and code:\n```\n@coordinator @all\n```\n"
            "Also ignore @unknown and @retired-1 and duplicate @builder."
        )
        self.assertEqual(parse_mentions(text, members, sender="human"), ["builder", "verifier"])

        # Anti-self-trigger
        self.assertEqual(parse_mentions("@builder @verifier check", members, sender="builder"), ["verifier"])

        # @all expands to all non-killed except sender
        self.assertEqual(parse_mentions("@all sync up", members, sender="coordinator"), ["builder", "verifier"])

    def test_03_hub_client_409_retry_and_v051_hibernation_resume_fallback(self) -> None:
        hub_state = MockCollieHubState("tok-resilience")
        hub_port = pick_free_loopback_port()
        hub_srv = MockCollieHubServer(("127.0.0.1", hub_port), hub_state)
        th = threading.Thread(target=hub_srv.serve_forever, daemon=True)
        th.start()
        try:
            slept: List[float] = []
            client = CollieHubClient(
                hub_url=f"http://127.0.0.1:{hub_port}",
                hub_token="tok-resilience",
                retry_delays=(0.01, 0.02, 0.03),
                sleep_fn=lambda d: slept.append(d),
            )
            client.spawn_agent(name="w-retry", task="init", kind="claude")

            # 1. Transient 409 twice + 503 once -> succeeds on 4th attempt
            hub_state.send_faults["w-retry"] = [409, 409, 503]
            res = client.send_or_resume_agent(worker_name="w-retry", text="hello after 409")
            self.assertEqual(res["_delivery"], "send")
            self.assertEqual(res["_attempts"], 4)
            self.assertEqual(slept, [0.01, 0.02, 0.03])

            # 2. v0.5.1 hibernation fallback: worker hibernates -> send returns 404 -> falls back to spawn(resume, or_send) with 409 retry!
            hub_state.hibernate_worker("w-retry", with_session=True)
            hub_state.spawn_faults["w-retry"] = [409]
            res2 = client.send_or_resume_agent(worker_name="w-retry", text="wake from hibernation")
            self.assertEqual(res2["_delivery"], "resume")
            self.assertEqual(res2["_attempts"], 2)
            self.assertTrue(any(e["op"] == "resume" and e["or_send"] for e in hub_state.events))

            # 3. Worker hibernated without session -> resume 400 -> respawns via fallback_spawn
            hub_state.hibernate_worker("w-retry", with_session=False)
            res3 = client.send_or_resume_agent(
                worker_name="w-retry",
                text="wake fresh",
                fallback_spawn={"name": "w-retry", "task": "fresh init", "kind": "claude"},
            )
            self.assertEqual(res3["_delivery"], "respawn")
        finally:
            hub_srv.shutdown()
            hub_srv.server_close()

    def test_04_wake_engine_coalescing_reentrancy_and_loop_guard(self) -> None:
        hub_state = MockCollieHubState("tok-wake")
        hub_state.send_delay_sec = 0.06
        hub_port = pick_free_loopback_port()
        hub_srv = MockCollieHubServer(("127.0.0.1", hub_port), hub_state)
        th = threading.Thread(target=hub_srv.serve_forever, daemon=True)
        th.start()
        try:
            with tempfile.TemporaryDirectory(prefix="swarm-wake-unit-") as tdir:
                store = ManagedSwarmStore(Path(tdir) / "managed")
                client = CollieHubClient(
                    hub_url=f"http://127.0.0.1:{hub_port}",
                    hub_token="tok-wake",
                    retry_delays=(0.01, 0.01),
                )
                engine = WakeEngine(
                    store=store,
                    hub=client,
                    swarm_url_provider=lambda: "http://127.0.0.1:17814",
                    auto_wake_window_sec=60.0,
                    max_auto_wakes_per_window=3,
                )
                created = store.create_swarm(title="Coalesce Test", goal="Test coalescing", template="coord-dev-verify")
                slug = created["meta"]["slug"]
                # Pre-spawn builder so subsequent posts use `/api/super/send`
                r_init = engine.schedule_wake(slug, "builder", sender="human", reason="manual", manual=True, sync=True)
                self.assertTrue(r_init["ok"])
                b_worker = store.get_swarm(slug)["members"]["builder"]["collie_worker"]

                # Burst 5 human mentions while send is slow -> strictly 1 concurrent send at a time, coalesced
                for i in range(5):
                    p = store.append_message(slug, agent="human", text=f"@builder burst item {i}")
                    engine.dispatch_for_post(slug, sender="human", text=p["message"]["text"], seq=p["message"]["seq"])

                self.assertTrue(engine.wait_idle(timeout=5.0))
                self.assertEqual(hub_state.max_concurrent_sends.get(b_worker, 0), 1)
                sends = [e for e in hub_state.events if e["op"] == "send" and e["worker"] == b_worker]
                self.assertLessEqual(len(sends), 2, f"expected coalesced sends <=2, got {len(sends)}")
                # Latest burst message must be covered by last_wake_seq
                snap = store.get_swarm(slug)
                self.assertEqual(snap["members"]["builder"]["last_wake_seq"], snap["head_seq"])

                # Loop guard: non-human Agent-to-Agent rapid wakes capped at 3, 4th blocked with loop_guard
                hub_state.send_delay_sec = 0.0
                for i in range(3):
                    p = store.append_message(slug, agent="coordinator", text=f"@verifier ping {i}")
                    d = engine.dispatch_for_post(slug, sender="coordinator", text=p["message"]["text"], seq=p["message"]["seq"], sync=True)
                    self.assertEqual(d["scheduled"], ["verifier"])
                p4 = store.append_message(slug, agent="coordinator", text="@verifier ping 4 should trip breaker")
                d4 = engine.dispatch_for_post(slug, sender="coordinator", text=p4["message"]["text"], seq=p4["message"]["seq"], sync=True)
                self.assertEqual(d4["scheduled"], [])
                self.assertEqual(d4["skipped"][0]["reason"], "loop_guard")

                # Human message bypasses auto-loop guard
                ph = store.append_message(slug, agent="human", text="@verifier human override")
                dh = engine.dispatch_for_post(slug, sender="human", text=ph["message"]["text"], seq=ph["message"]["seq"], sync=True)
                self.assertEqual(dh["scheduled"], ["verifier"])
                engine.shutdown()
        finally:
            hub_srv.shutdown()
            hub_srv.server_close()

    def test_05_prompts_forbid_collie_report_and_enforce_zero_router_wake(self) -> None:
        meta = {"slug": "sw-demo-01", "title": "演示蜂群", "goal": "验证零唤醒主 Router 协议"}
        members = {
            "coordinator": {"role": "coordinator", "state": "working", "brief": "统筹协调"},
            "builder": {"role": "worker", "state": "waiting", "brief": "开发实现"},
            "verifier": {"role": "verifier", "state": "waiting", "brief": "独立验收"},
            "researcher": {"role": "researcher", "state": "waiting", "brief": "代码调研"},
        }
        msgs = [{"seq": 1, "agent": "collie-router", "time": "2026-12-28 16:00:00", "text": "@coordinator 请启动"}]
        for mname, minfo in members.items():
            prompt = build_agent_initial_prompt(
                meta=meta,
                members=members,
                member_name=mname,
                member_info=minfo,
                recent_messages=msgs,
                swarm_url="http://127.0.0.1:17814",
            )
            self.assertIn("严禁调用 `collie report`", prompt, mname)
            self.assertIn("swarm_ctl.py post", prompt, mname)
            self.assertIn("0 唤醒主 Router", prompt, mname)
            self.assertIn("@collie-router", prompt, mname)
            self.assertNotIn("@human", prompt, mname)

        wake = build_agent_wake_prompt(
            meta=meta,
            member_name="builder",
            unread_messages=msgs,
            swarm_url="http://127.0.0.1:17814",
            reason="mention",
        )
        self.assertIn("严禁调用 `collie report`", wake)
        self.assertIn("0 唤醒主 Router", wake)
        self.assertIn("@collie-router", wake)
        self.assertNotIn("@human", wake)
        self.assertIn("post", wake)

    def test_06_bridge_plugin_kinds_validation_and_discovery(self) -> None:
        # Built-ins and Collie bridge plugin kinds are accepted
        for valid_kind in ("claude", "codex", "antigravity", "custom-claude-bridge", "custom-codex-bridge", "demo-bridge", "custom_bridge-2"):
            self.assertEqual(validate_agent_kind(valid_kind), valid_kind)
        self.assertEqual(validate_agent_kind("  Custom-Claude-Bridge  "), "custom-claude-bridge")

        # Reserved and malformed kinds are strictly rejected
        for bad_kind in ("shell", "collie", "dream", "default", "none", "all", "../evil", "bad kind!", "a/b", "x" * 33, "-leading"):
            with self.assertRaises(ValueError, msg=f"should reject {bad_kind!r}"):
                validate_agent_kind(bad_kind)

        # Dynamic discovery finds bridge plugins under collie_dir/plugins/*/plugin.json
        with tempfile.TemporaryDirectory(prefix="swarm-bridge-disc-") as tdir:
            cdir = Path(tdir)
            (cdir / "plugins" / "custom-claude-bridge").mkdir(parents=True)
            (cdir / "plugins" / "custom-claude-bridge" / "plugin.json").write_text(
                json.dumps({"id": "custom-claude-bridge", "name": "Claude Code · Custom", "kind": "bridge"}),
                encoding="utf-8",
            )
            (cdir / "plugins" / "some-service").mkdir(parents=True)
            (cdir / "plugins" / "some-service" / "plugin.json").write_text(
                json.dumps({"id": "some-service", "name": "Service", "kind": "service"}),
                encoding="utf-8",
            )
            found = discover_available_agent_kinds(cdir)
            ids = [x["id"] for x in found]
            self.assertEqual(ids[:3], ["claude", "codex", "antigravity"])
            self.assertIn("custom-claude-bridge", ids)
            self.assertNotIn("some-service", ids)

            # Store accepts bridge plugin kind on create_swarm and add_member
            store = ManagedSwarmStore(cdir / "managed")
            created = store.create_swarm(
                title="Custom Bridge Swarm",
                goal="Test bridge plugin kind",
                default_kind="custom-claude-bridge",
                default_model="example-model-lite",
            )
            slug = created["meta"]["slug"]
            self.assertEqual(created["meta"]["default_kind"], "custom-claude-bridge")
            self.assertEqual(created["members"]["coordinator"]["kind"], "custom-claude-bridge")
            self.assertEqual(created["members"]["coordinator"]["raw_model"], "example-model-lite")

            added = store.add_member(slug, name="codex-dev", role="worker", kind="custom-codex-bridge", model="example-codex-model")
            self.assertEqual(added["member"]["kind"], "custom-codex-bridge")
            self.assertEqual(added["member"]["raw_model"], "example-codex-model")

            with self.assertRaises(ValueError):
                store.create_swarm(title="Bad Kind", default_kind="bad/kind!")
            with self.assertRaises(ValueError):
                store.add_member(slug, name="bad-dev", role="worker", kind="shell")

    def test_07_web_base_url_validation(self) -> None:
        self.assertEqual(validate_web_base_url("http://192.0.2.10:7788/"), "http://192.0.2.10:7788")
        self.assertEqual(validate_web_base_url("https://collie.example.com"), "https://collie.example.com")
        self.assertEqual(validate_web_base_url("http://127.0.0.1:7788"), "http://127.0.0.1:7788")
        for bad in (
            "",
            "/plugins/agy-swarm-viewer/",
            "javascript:alert(1)",
            "data:text/html,hi",
            "http://user:pass@evil.com",
            "http://0.0.0.0:7788",
            "http://evil.com/path?a=1",
            "http://evil.com/path#frag",
            "ftp://example.com",
            "http://bad host:7788",
        ):
            self.assertEqual(validate_web_base_url(bad), "", f"should reject {bad!r}")


class TestTeamSwarmEndToEnd(unittest.TestCase):
    """Full end-to-end test: HTTP API + Auth + Mock Hub + swarm_ctl.py CLI + real swarm_board UI."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = tempfile.TemporaryDirectory(prefix="team-swarm-e2e-")
        cls.tmp_path = Path(cls.tmp.name)
        cls.app_data = cls.tmp_path / "antigravity-cli"
        (cls.app_data / "brain").mkdir(parents=True)
        cls.managed_root = cls.tmp_path / "managed"
        cls.proj_root = cls.tmp_path / "projections"
        (cls.proj_root / "brain").mkdir(parents=True)
        cls.herd_db = cls.tmp_path / "herd.db"
        cls.api_token = "e2e-secret-swarm-token-123456"

        cls.hub_state = MockCollieHubState("e2e-mock-hub-token")
        cls.hub_port = pick_free_loopback_port()
        cls.hub_srv = MockCollieHubServer(("127.0.0.1", cls.hub_port), cls.hub_state)
        cls.hub_thread = threading.Thread(target=cls.hub_srv.serve_forever, daemon=True)
        cls.hub_thread.start()

        node_bin = find_node_bin()
        board_dir = find_swarm_board_dir()
        loader = find_sidecar_sdk_loader()

        cls.store = ManagedSwarmStore(cls.managed_root)
        cls.upstream = UpstreamSwarmBoard(
            swarm_board_dir=board_dir,
            sidecar_loader=loader,
            node_bin=node_bin,
            app_data_dir_override=str(cls.app_data),
        )
        cls.upstream.start(wait_timeout=10.0)

        cls.managed_upstream = UpstreamSwarmBoard(
            swarm_board_dir=board_dir,
            sidecar_loader=loader,
            node_bin=node_bin,
            app_data_dir_override=str(cls.managed_root),
        )
        cls.managed_upstream.start(wait_timeout=10.0)

        cls.collie_dir = cls.tmp_path / "collie"
        cls.collie_dir.mkdir(parents=True, exist_ok=True)
        (cls.collie_dir / "hub.lock").write_text(
            f"pid={os.getpid()} addr=127.0.0.1:{cls.hub_port} started=2026-12-28T00:00:00Z\n",
            encoding="utf-8",
        )
        cls.hub_client = CollieHubClient(
            hub_url=f"http://127.0.0.1:{cls.hub_port}",
            hub_token="e2e-mock-hub-token",
            collie_dir=cls.collie_dir,
            retry_delays=(0.01, 0.02),
        )
        cls.bridge_port = pick_free_loopback_port()
        cls.hub_state.proxy_plugin_port = cls.bridge_port
        cls.bridge = BridgeServer(
            ("127.0.0.1", cls.bridge_port),
            upstream=cls.upstream,
            managed_upstream=cls.managed_upstream,
            managed_store=cls.store,
            hub_client=cls.hub_client,
            api_token=cls.api_token,
            projection_root=cls.proj_root,
            enable_collie_projection=False,
            instance_id="e2e-team-mvp",
            app_data_dirs=[cls.app_data],
            herd_db_path=cls.herd_db,
        )
        cls.bridge_thread = threading.Thread(target=cls.bridge.serve_forever, daemon=True)
        cls.bridge_thread.start()

        # Write isolated runtime.json to test CLI auto-discovery
        cls.runtime_file = cls.tmp_path / "runtime.json"
        cls.runtime_file.write_text(
            json.dumps({"port": cls.bridge_port, "api_token": cls.api_token}),
            encoding="utf-8",
        )
        os.chmod(cls.runtime_file, 0o600)

    @classmethod
    def tearDownClass(cls) -> None:
        if getattr(cls, "bridge", None) is not None:
            cls.bridge.shutdown_event.set()
            if cls.bridge.wake_engine is not None:
                cls.bridge.wake_engine.shutdown()
            cls.bridge.shutdown()
            cls.bridge.server_close()
        if getattr(cls, "managed_upstream", None) is not None:
            cls.managed_upstream.stop()
        if getattr(cls, "upstream", None) is not None:
            cls.upstream.stop()
        if getattr(cls, "hub_srv", None) is not None:
            cls.hub_srv.shutdown()
            cls.hub_srv.server_close()
        if getattr(cls, "tmp", None) is not None:
            cls.tmp.cleanup()

    def _req(
        self,
        method: str,
        path: str,
        *,
        body: Optional[Dict[str, Any]] = None,
        headers: Optional[Dict[str, str]] = None,
    ) -> Tuple[int, Dict[str, Any]]:
        conn = http.client.HTTPConnection("127.0.0.1", self.bridge_port, timeout=10)
        hdrs = dict(headers or {})
        raw_body = None
        if body is not None:
            raw_body = json.dumps(body, ensure_ascii=False).encode("utf-8")
            hdrs["Content-Type"] = "application/json"
        try:
            conn.request(method, path, body=raw_body, headers=hdrs)
            resp = conn.getresponse()
            raw = resp.read()
            try:
                data = json.loads(raw.decode("utf-8")) if raw else {}
            except ValueError:
                data = {"raw": raw.decode("utf-8", errors="replace")}
            return (resp.status, data)
        finally:
            conn.close()

    def _run_ctl(self, args: List[str], *, slug: str, member: str, use_runtime_discovery: bool = True) -> subprocess.CompletedProcess[str]:
        env = dict(os.environ)
        env["COLLIE_SWARM_URL"] = f"http://127.0.0.1:{self.bridge_port}"
        env["COLLIE_SWARM_ID"] = slug
        env["COLLIE_SWARM_MEMBER"] = member
        if use_runtime_discovery:
            env.pop("COLLIE_SWARM_TOKEN", None)
            env["COLLIE_SWARM_RUNTIME_FILE"] = str(self.runtime_file)
        else:
            env["COLLIE_SWARM_TOKEN"] = self.api_token
        return subprocess.run(
            [sys.executable, "-EB", str(PLUGIN_DIR / "swarm_ctl.py"), *args],
            env=env,
            capture_output=True,
            text=True,
            timeout=15,
        )

    def test_01_auth_and_security_boundaries(self) -> None:
        # 1. Unauthenticated write -> 401
        st, _ = self._req("POST", "/api/managed/swarms", body={"title": "Unauth"})
        self.assertEqual(st, 401)

        # 2. Wrong token -> 401
        st, _ = self._req("POST", "/api/managed/swarms", body={"title": "Bad"}, headers={"X-Swarm-Token": "wrong"})
        self.assertEqual(st, 401)

        # 3. Proxy prefix with cross-origin evil Origin -> 401
        st, _ = self._req(
            "POST",
            "/api/managed/swarms",
            body={"title": "Evil Origin"},
            headers={"X-Forwarded-Prefix": "/plugins/agy-swarm-viewer", "Origin": "https://evil.example"},
        )
        self.assertEqual(st, 401)

        # 4. Sidecar & non-managed read-only routes stay strictly blocked
        st_sc_get, _ = self._req("GET", "/_sidecar/send-message")
        self.assertEqual(st_sc_get, 403)
        st_sc_post, _ = self._req("POST", "/_sidecar/send-message", body={})
        self.assertEqual(st_sc_post, 405)
        st_ro_post, _ = self._req("POST", "/api/swarms", body={})
        self.assertEqual(st_ro_post, 405)

        # 5. GET templates & health succeed without token
        st_tpl, tpl_data = self._req("GET", "/api/managed/templates")
        self.assertEqual(st_tpl, 200)
        self.assertGreaterEqual(len(tpl_data["templates"]), 3)
        st_h, h_data = self._req("GET", "/api/health")
        self.assertEqual(st_h, 200)
        self.assertTrue(h_data["ok"])
        self.assertTrue(h_data["managed_enabled"])
        self.assertTrue(h_data["managed_upstream_ok"])

    def test_02_full_closed_loop_team_swarm_workflow(self) -> None:
        # Step 1: Browser UI creates Managed Swarm via verified Collie Hub proxy headers + UI session token
        ui_token = derive_ui_token(self.api_token)
        st, created = self._req(
            "POST",
            "/api/managed/swarms",
            body={
                "title": "登录接口重构",
                "goal": "实现登录限流并补齐回归单测",
                "template": "coord-dev-verify",
                "default_kind": "claude",
                "cwd": "/tmp/demo-repo",
                "web_base_url": "https://collie.demo.local/",
                "auto_start": True,
                "sync": True,
            },
            headers={
                "X-Forwarded-Prefix": "/plugins/agy-swarm-viewer",
                "X-Swarm-UI-Token": ui_token,
                "Origin": f"http://127.0.0.1:{self.bridge_port}",
            },
        )
        self.assertEqual(st, 201, created)
        slug = created["slug"]
        conv_id = created["id"]
        self.assertTrue(created["startup"]["coordinator"]["ok"])
        # Verify create anchor card uses absolute HTTP(S) URL matching Collie Markdown link regex & cleanSourceURL
        collie_md_link_re = re.compile(r'\[([^\]\n]+)\]\((https?://(?:[^()\s"]|\([^()\s"]*\))+)\)')
        expected_url = f"https://collie.demo.local/plugins/agy-swarm-viewer/?swarm={slug}"
        self.assertTrue(created["anchor"]["ok"], created["anchor"])
        create_entry_id = created["anchor"]["entry"]
        self.assertTrue(create_entry_id.startswith("e"))
        self.assertEqual(created["meta"].get("anchor_entry_id"), create_entry_id)
        self.assertEqual(created["meta"].get("web_base_url"), "https://collie.demo.local")
        create_reply = next(e for e in self.hub_state.events if e["op"] == "reply" and e["entry"] == create_entry_id)
        self.assertEqual(create_reply["pane"], "")
        self.assertEqual(create_reply["topic"], "登录接口重构")
        self.assertEqual(create_reply["source_label"], "Swarm 协作台")
        self.assertEqual(create_reply["source_url"], expected_url)
        self.assertIn(f"[打开 Swarm 协作台]({expected_url})", create_reply["text"])
        self.assertIsNotNone(collie_md_link_re.search(create_reply["text"]))
        self.assertIn("@coordinator", create_reply["text"])
        self.assertIn("@builder", create_reply["text"])
        self.assertIn("实现登录限流并补齐回归单测", create_reply["text"])

        # Verify `/topic-swarm` message_actions matches this managed swarm by anchor entry ID
        st_ts, ts_sum = self._req("GET", f"/topic-swarm?view=summary&topic_id={create_entry_id}")
        self.assertEqual(st_ts, 200)
        self.assertIn(create_entry_id, ts_sum.get("badges", {}))
        st_td, ts_det = self._req("GET", f"/topic-swarm?view=detail&topic_id={create_entry_id}&lang=zh")
        self.assertEqual(st_td, 200)
        self.assertTrue(any(g["title"] == "登录接口重构" for g in ts_det.get("groups", [])))

        coord_worker = created["members"]["coordinator"]["collie_worker"]
        builder_worker = created["members"]["builder"]["collie_worker"]
        verifier_worker = created["members"]["verifier"]["collie_worker"]

        # Verify Coordinator prompt includes CLI, env contract, and strict no-collie-report rule
        coord_spawn = next(e for e in self.hub_state.events if e["op"] == "spawn" and e["worker"] == coord_worker)
        self.assertEqual(created["first_message"]["agent"], "collie-router")
        self.assertIn(f"COLLIE_SWARM_ID={slug}", coord_spawn["task"])
        self.assertIn("COLLIE_SWARM_MEMBER=coordinator", coord_spawn["task"])
        self.assertIn("swarm_ctl.py", coord_spawn["task"])
        self.assertIn("严禁调用 `collie report`", coord_spawn["task"])
        self.assertIn("@collie-router", coord_spawn["task"])
        self.assertNotIn("@human", coord_spawn["task"])

        # Step 2: Coordinator uses swarm_ctl.py (auto-discovering token from runtime.json) to delegate to @builder
        r_status = self._run_ctl(["status"], slug=slug, member="coordinator")
        self.assertEqual(r_status.returncode, 0, r_status.stderr)
        self.assertIn("@coordinator", r_status.stdout)
        self.assertIn("@builder", r_status.stdout)

        r_post1 = self._run_ctl(
            ["--json", "post", "@builder 请实现登录限流模块并补齐单元测试，完成后再通知 `@verifier` 验收。"],
            slug=slug,
            member="coordinator",
        )
        self.assertEqual(r_post1.returncode, 0, r_post1.stderr)
        p1_data = json.loads(r_post1.stdout)
        self.assertEqual(p1_data["wake"]["scheduled"], ["builder"])
        self.assertTrue(self.bridge.wake_engine.wait_idle(timeout=5.0))

        # Deferred builder should now be spawned on Mock Hub!
        self.assertIn(builder_worker, self.hub_state.workers)

        # Step 3: Builder reads board, implements, and posts @verifier (inject 409 on builder follow-up later)
        r_read = self._run_ctl(["read", "--after", "1"], slug=slug, member="builder")
        self.assertEqual(r_read.returncode, 0, r_read.stderr)
        self.assertIn("实现登录限流模块", r_read.stdout)

        r_post2 = self._run_ctl(
            ["post", "@verifier 已完成登录限流实现与 12 个单测，请独立验收。"],
            slug=slug,
            member="builder",
        )
        self.assertEqual(r_post2.returncode, 0, r_post2.stderr)
        self.assertTrue(self.bridge.wake_engine.wait_idle(timeout=5.0))
        self.assertIn(verifier_worker, self.hub_state.workers)

        # Step 4: Coordinator dynamically adds & later kills an extra Agent via CLI
        r_add = self._run_ctl(
            ["add", "auditor", "--role", "verifier", "--brief", "安全审计", "--no-start"],
            slug=slug,
            member="coordinator",
        )
        self.assertEqual(r_add.returncode, 0, r_add.stderr)
        r_kill = self._run_ctl(["kill", "auditor"], slug=slug, member="coordinator")
        self.assertEqual(r_kill.returncode, 0, r_kill.stderr)

        # Step 5: Coordinator hibernated (zero-token standby on v0.5.1); Verifier posts approval @coordinator -> triggers resume!
        self.hub_state.hibernate_worker(coord_worker, with_session=True)
        self.hub_state.spawn_faults[coord_worker] = [409]  # Also verify 409 retry during resume!
        r_post3 = self._run_ctl(
            ["post", "@coordinator 独立验收全部通过，边界与回归无异常，可结束归档。"],
            slug=slug,
            member="verifier",
        )
        self.assertEqual(r_post3.returncode, 0, r_post3.stderr)
        self.assertTrue(self.bridge.wake_engine.wait_idle(timeout=5.0))
        self.assertTrue(
            any(e["op"] == "resume" and e["worker"] == coord_worker for e in self.hub_state.events),
            f"expected hibernated coordinator to wake via resume; events={self.hub_state.events}",
        )

        # Step 6: Sync Hub states & verify native swarm_board renders the managed Swarm cleanly!
        st_sync, sync_data = self._req(
            "POST",
            f"/api/managed/swarms/{slug}/sync",
            body={},
            headers={"Authorization": f"Bearer {self.api_token}"},
        )
        self.assertEqual(st_sync, 200, sync_data)

        st_swarms, disc = self._req("GET", "/api/swarms?refresh=1")
        self.assertEqual(st_swarms, 200)
        self.assertGreaterEqual(disc["managed_count"], 1)
        managed_item = next(s for s in disc["swarms"] if s["id"] == conv_id)
        self.assertEqual(managed_item["source_type"], "managed")
        self.assertEqual(managed_item["title"], "登录接口重构")

        q_conv = quote(conv_id, safe="")
        st_sb, sb_snap = self._req("GET", f"/api/swarm?conversationId={q_conv}")
        self.assertEqual(st_sb, 200, sb_snap)
        self.assertEqual(sb_snap["title"], "登录接口重构")
        self.assertGreaterEqual(len(sb_snap["messages"]), 4)
        self.assertEqual({m["name"] for m in sb_snap["members"]}, {"coordinator", "builder", "verifier", "auditor"})
        # Critical swarm_board invariant: verifier/researcher members MUST NOT be hidden as roleWorker!
        for m in sb_snap["members"]:
            self.assertFalse(m.get("roleWorker"), f"member {m['name']} must not be hidden as roleWorker")

        # Member detail drawer API preserves semantic swarm_role (e.g., verifier) while swarm_board sees worker
        st_md, md = self._req("GET", f"/api/member-detail?swarm={q_conv}&member=builder")
        self.assertEqual(st_md, 200, md)
        self.assertEqual(md["source_type"], "managed")
        self.assertEqual(md["member"]["name"], "builder")
        self.assertEqual(md["collie"]["worker_name"], builder_worker)
        st_md_v, md_v = self._req("GET", f"/api/member-detail?swarm={q_conv}&member=verifier")
        self.assertEqual(st_md_v, 200, md_v)
        self.assertEqual(md_v["member"]["role"], "verifier")

        # Step 7: Coordinator closes & archives the Swarm via CLI -> all live Agents stopped on Mock Hub, close anchor card posted & Router woken once
        r_close = self._run_ctl(["--json", "close", "--summary", "登录接口重构已完成并通过验收"], slug=slug, member="coordinator")
        self.assertEqual(r_close.returncode, 0, r_close.stderr)
        close_payload = json.loads(r_close.stdout)
        self.assertTrue(close_payload["anchor"]["ok"], close_payload["anchor"])
        self.assertTrue(close_payload["router_wake"]["ok"], close_payload["router_wake"])
        self.assertTrue(close_payload["router_wake"]["dispatched"], close_payload["router_wake"])
        close_entry_id = close_payload["anchor"]["entry"]
        close_reply = next(e for e in self.hub_state.events if e["op"] == "reply" and e["entry"] == close_entry_id)
        self.assertEqual(close_reply["pane"], "")
        self.assertEqual(close_reply["topic"], "登录接口重构")
        self.assertEqual(close_reply["source_url"], expected_url)
        self.assertIn("登录接口重构已完成并通过验收", close_reply["text"])
        self.assertIn(f"[查看归档蜂群]({expected_url})", close_reply["text"])
        self.assertIsNotNone(collie_md_link_re.search(close_reply["text"]))

        # Verify native swarm_board sees archived swarm as finished (`coordinator` `[done]` closing post, 0 working, 0 unread)
        st_sb_done, sb_done = self._req("GET", f"/api/swarm?conversationId={q_conv}")
        self.assertEqual(st_sb_done, 200, sb_done)
        last_msg = sb_done["messages"][-1]
        self.assertEqual(last_msg["agent"], "coordinator")
        self.assertTrue(last_msg["text"].startswith("[done]"), last_msg["text"])
        for m in sb_done["members"]:
            self.assertFalse(m.get("roleWorker"), m["name"])
            self.assertNotEqual(m.get("status"), "working", m["name"])
            self.assertEqual(int(m.get("unread") or 0), 0, m["name"])

        # Repeated close must NOT emit duplicate close anchor card OR duplicate Router wake
        replies_before_dup = len([e for e in self.hub_state.events if e["op"] == "reply"])
        hooks_before_dup = len([e for e in self.hub_state.events if e["op"] == "hook"])
        r_close_dup = self._run_ctl(["close", "--summary", "duplicate close"], slug=slug, member="coordinator")
        self.assertEqual(r_close_dup.returncode, 0, r_close_dup.stderr)
        replies_after_dup = len([e for e in self.hub_state.events if e["op"] == "reply"])
        hooks_after_dup = len([e for e in self.hub_state.events if e["op"] == "hook"])
        self.assertEqual(replies_before_dup, replies_after_dup)
        self.assertEqual(hooks_before_dup, hooks_after_dup)

        stopped_workers = {e["worker"] for e in self.hub_state.events if e["op"] == "stop"}
        self.assertTrue({coord_worker, builder_worker, verifier_worker}.issubset(stopped_workers))

        # Posting to archived swarm returns error (409)
        r_after = self._run_ctl(["post", "@builder late post"], slug=slug, member="coordinator")
        self.assertNotEqual(r_after.returncode, 0)
        self.assertIn("409", r_after.stderr)

    def test_03_frontend_contracts_and_strict_manifest_validate(self) -> None:
        # 1. JS syntax checks
        node_bin = find_node_bin()
        for js_name in ("shell.js", "i18n.js"):
            res = subprocess.run([node_bin, "--check", str(PLUGIN_DIR / "static" / js_name)], capture_output=True, text=True)
            self.assertEqual(res.returncode, 0, res.stderr)

        # 2. Shell HTML contains interactive Managed Swarm UI & strict read-only separation hooks
        html = (PLUGIN_DIR / "static" / "shell.html").read_text(encoding="utf-8")
        for marker in (
            'data-mode="managed"',
            'id="btn-create-swarm"',
            'id="btn-manage-members"',
            'id="btn-close-swarm"',
            'id="board-composer"',
            'id="composer-input"',
            'id="create-swarm-modal"',
            'id="cs-machine"',
            'id="managed-members-drawer"',
            'id="mm-add-form"',
            'id="mm-add-machine"',
            'id="mm-add-cwd"',
        ):
            self.assertIn(marker, html)

        js = (PLUGIN_DIR / "static" / "shell.js").read_text(encoding="utf-8")
        for marker in ("findSwarmByRef", "updateManagedControls", "submitCreateSwarm", "submitComposerPost", "openManagedMembersDrawer", "availableMachines", "renderMachineOptions", "/api/managed/swarms"):
            self.assertIn(marker, js)

        # 3. `collie plugin validate --strict` passes when collie CLI is present on PATH (or COLLIE_BIN)
        collie_bin = os.environ.get("COLLIE_BIN", "").strip() or (shutil.which("collie") or "")
        if collie_bin and Path(collie_bin).is_file():
            val = subprocess.run(
                [collie_bin, "plugin", "validate", "--strict", "--json", str(PLUGIN_DIR)],
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(val.returncode, 0, val.stdout + val.stderr)
            parsed = json.loads(val.stdout)
            self.assertTrue(parsed[0]["valid"])
            self.assertTrue(parsed[0]["strict"])

    def test_04_anchor_card_fault_tolerance_never_blocks_lifecycle(self) -> None:
        # 1. Hub returns 503 on create anchor and 409 (dreaming) on close anchor -> create & close STILL succeed!
        self.hub_state.reply_faults.extend([503, 409])
        st_c, created = self._req(
            "POST",
            "/api/managed/swarms",
            body={
                "title": "容错测试蜂群",
                "goal": "验证 Hub 发锚点失败不阻断主流程",
                "template": "coord-only",
                "auto_start": False,
            },
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_c, 201, created)
        self.assertFalse(created["anchor"]["ok"])
        self.assertEqual(created["anchor"]["status"], 503)
        slug = created["slug"]

        st_cl, closed = self._req(
            "POST",
            f"/api/managed/swarms/{slug}/close",
            body={"summary": "容错归档", "stop_agents": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_cl, 200, closed)
        self.assertFalse(closed["anchor"]["ok"])
        self.assertEqual(closed["anchor"]["status"], 409)

        # 2. Unreachable Hub -> create & close STILL succeed gracefully
        orig_url = self.bridge.hub_client.hub_url_override
        dead_port = pick_free_loopback_port()
        self.bridge.hub_client.hub_url_override = f"http://127.0.0.1:{dead_port}"
        try:
            st_c2, created2 = self._req(
                "POST",
                "/api/managed/swarms",
                body={
                    "title": "断网容错蜂群",
                    "goal": "Hub 不可达时照常建群归档",
                    "template": "coord-only",
                    "auto_start": False,
                },
                headers={"X-Swarm-Token": self.api_token},
            )
            self.assertEqual(st_c2, 201, created2)
            self.assertFalse(created2["anchor"]["ok"])
            st_cl2, closed2 = self._req(
                "POST",
                f"/api/managed/swarms/{created2['slug']}/close",
                body={"summary": "断网归档", "stop_agents": False},
                headers={"X-Swarm-Token": self.api_token},
            )
            self.assertEqual(st_cl2, 200, closed2)
            self.assertFalse(closed2["anchor"]["ok"])
        finally:
            self.bridge.hub_client.hub_url_override = orig_url

    def test_05_bridge_plugin_kind_e2e_create_spawn_add_and_reject(self) -> None:
        # 1. GET /api/managed/templates exposes available_kinds
        st_tpl, tpl_data = self._req("GET", "/api/managed/templates")
        self.assertEqual(st_tpl, 200)
        avail_ids = [k["id"] for k in tpl_data.get("available_kinds", [])]
        self.assertTrue({"claude", "codex", "antigravity"}.issubset(set(avail_ids)))

        # 2. Create swarm with Collie bridge plugin kind `custom-claude-bridge` + `example-model-lite`
        # Clear any previously remembered browser origin so we also verify Hub `hook_base_url` fallback!
        self.bridge.last_browser_web_origin = ""
        st_c, created = self._req(
            "POST",
            "/api/managed/swarms",
            body={
                "title": "Bridge Smoke Swarm",
                "goal": "Validate custom-claude-bridge + example-model-lite",
                "template": "coord-dev-verify",
                "default_kind": "custom-claude-bridge",
                "default_model": "example-model-lite",
                "auto_start": True,
                "sync": True,
            },
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_c, 201, created)
        slug = created["slug"]
        # Anchor link falls back to Mock Hub's `hook_base_url` (absolute http:// URL, never broken relative path)
        self.assertTrue(created["anchor"]["ok"], created["anchor"])
        expected_hook_url = f"http://192.0.2.10:7788/plugins/agy-swarm-viewer/?swarm={slug}"
        self.assertEqual(created["anchor"]["url"], expected_hook_url)
        bridge_reply = next(e for e in self.hub_state.events if e["op"] == "reply" and e["entry"] == created["anchor"]["entry"])
        self.assertEqual(bridge_reply["source_url"], expected_hook_url)
        self.assertIn(f"[打开 Swarm 协作台]({expected_hook_url})", bridge_reply["text"])
        coord_worker = created["members"]["coordinator"]["collie_worker"]
        self.assertEqual(created["meta"]["default_kind"], "custom-claude-bridge")
        self.assertTrue(created["startup"]["coordinator"]["ok"])
        spawn_ev = next(e for e in self.hub_state.events if e["op"] == "spawn" and e["worker"] == coord_worker)
        self.assertEqual(spawn_ev["kind"], "custom-claude-bridge")
        self.assertEqual(spawn_ev["model"], "example-model-lite")

        # 3. Add member with another bridge plugin kind `custom-codex-bridge`
        st_add, added = self._req(
            "POST",
            f"/api/managed/swarms/{slug}/members",
            body={
                "name": "codex-helper",
                "role": "worker",
                "kind": "custom-codex-bridge",
                "model": "example-codex-model",
                "brief": "Bridge worker",
                "auto_start": True,
                "sync": True,
            },
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_add, 201, added)
        helper_worker = added["member"]["collie_worker"]
        spawn_h = next(e for e in self.hub_state.events if e["op"] == "spawn" and e["worker"] == helper_worker)
        self.assertEqual(spawn_h["kind"], "custom-codex-bridge")
        self.assertEqual(spawn_h["model"], "example-codex-model")

        # 4. Illegal / reserved kinds return 400
        for bad in ("shell", "collie", "../escape", "bad kind!"):
            st_b1, _ = self._req(
                "POST",
                "/api/managed/swarms",
                body={"title": "Bad", "default_kind": bad, "auto_start": False},
                headers={"X-Swarm-Token": self.api_token},
            )
            self.assertEqual(st_b1, 400, bad)
            st_b2, _ = self._req(
                "POST",
                f"/api/managed/swarms/{slug}/members",
                body={"name": "bad-agent", "kind": bad, "auto_start": False},
                headers={"X-Swarm-Token": self.api_token},
            )
            self.assertEqual(st_b2, 400, bad)

    def test_06_legacy_swarm_roleworker_and_archived_done_migration(self) -> None:
        """Simulate pre-fix legacy swarm (role='verifier' + '[archived]' closing post)
        and verify auto-normalization makes reviewer visible (`roleWorker=False`) and swarm closed (`[done]`)."""
        slug = "legacy-demo-logstats"
        sdir = self.store.managed_base / slug / ".system_generated" / "swarm"
        sdir.mkdir(parents=True, exist_ok=True)
        (sdir / "meta.json").write_text(
            json.dumps({
                "id": managed_conv_id(slug),
                "slug": slug,
                "title": "Legacy Logstats Demo",
                "goal": "Test legacy migration",
                "template": "coord-dev-verify",
                "status": "archived",
                "default_kind": "custom-claude-bridge",
                "created_at": 1798446964.0,
                "updated_at": 1798447218.0,
                "archived_at": 1798447218.0,
            }),
            encoding="utf-8",
        )
        (sdir / "members.json").write_text(
            json.dumps({
                "title": "Legacy Logstats Demo",
                "members": {
                    "coordinator": {
                        "conversation_id": managed_conv_id(slug),
                        "model": "custom-claude-bridge · example-model-lite",
                        "role": "coordinator",
                        "wake_mode": "mentions",
                        "last_read_seq": 2,
                        "killed": False,
                        "state": "stopped",
                    },
                    "builder": {
                        "conversation_id": f"v1/collie/managed-agent/{slug}-builder",
                        "model": "custom-claude-bridge · example-model-lite",
                        "role": "worker",
                        "wake_mode": "mentions",
                        "last_read_seq": 2,
                        "killed": False,
                        "state": "stopped",
                    },
                    "reviewer": {
                        "conversation_id": f"v1/collie/managed-agent/{slug}-reviewer",
                        "model": "custom-claude-bridge · example-model-lite",
                        "role": "verifier",
                        "wake_mode": "mentions",
                        "last_read_seq": 2,
                        "killed": False,
                        "state": "stopped",
                    },
                },
            }),
            encoding="utf-8",
        )
        (sdir / "board.jsonl").write_text(
            "\n".join([
                json.dumps({"seq": 1, "agent": "human", "time": "2026-12-28 16:36:00", "text": "@coordinator 启动任务"}),
                json.dumps({"seq": 2, "agent": "builder", "time": "2026-12-28 16:37:00", "text": "@reviewer done implementing"}),
                json.dumps({"seq": 3, "agent": "reviewer", "time": "2026-12-28 16:38:00", "text": "@coordinator PASS"}),
                json.dumps({"seq": 4, "agent": "human", "time": "2026-12-28 16:39:00", "text": "[archived] all done"}),
            ]) + "\n",
            encoding="utf-8",
        )
        (sdir / "plan.json").write_text(
            json.dumps({
                "goal": {"title": "Legacy Logstats Demo", "line": "Test legacy migration"},
                "tasks": {"builder": "Build", "reviewer": "Review"},
                "threads": [
                    {"id": "th-builder", "title": "builder", "goal": "Build", "tasks": ["builder"]},
                    {"id": "th-reviewer", "title": "reviewer", "goal": "Review", "tasks": ["reviewer"]},
                ],
            }),
            encoding="utf-8",
        )

        # Trigger discovery / load -> normalizes legacy files on disk
        snap = self.store.get_swarm(slug)
        self.assertIsNotNone(snap)
        self.assertEqual(snap["members"]["reviewer"]["role"], "worker")
        self.assertEqual(snap["members"]["reviewer"]["swarm_role"], "verifier")

        # Real swarm_board now returns ALL 3 members with roleWorker=False and `[done]` closing post!
        q_conv = quote(managed_conv_id(slug), safe="")
        st_sb, sb = self._req("GET", f"/api/swarm?conversationId={q_conv}")
        self.assertEqual(st_sb, 200, sb)
        by_name = {m["name"]: m for m in sb["members"]}
        self.assertEqual(set(by_name.keys()), {"coordinator", "builder", "reviewer"})
        self.assertFalse(by_name["reviewer"]["roleWorker"])
        self.assertEqual(by_name["reviewer"]["unread"], 0)
        self.assertEqual(sb["messages"][0]["agent"], "collie-router")
        self.assertEqual(sb["messages"][-1]["agent"], "coordinator")
        self.assertTrue(sb["messages"][-1]["text"].startswith("[done] (by @collie-router) [archived]"), sb["messages"][-1]["text"])
        self.assertNotIn("human", [m["agent"] for m in sb["messages"]])

    def test_07_cross_machine_store_spawn_cwd_and_prompts(self) -> None:
        # 1. GET /api/managed/templates returns online machines from Hub /api/state
        st_tpl, tpl_data = self._req("GET", "/api/managed/templates")
        self.assertEqual(st_tpl, 200, tpl_data)
        machines = tpl_data.get("available_machines") or []
        machine_names = {m["name"] for m in machines}
        self.assertTrue({"hub-node", "worker-linux-1", "mac-node-1"}.issubset(machine_names), machines)

        # 2. Create cross-machine swarm: explicit hub coordinator + remote Mac worker (no cwd) + remote Linux worker (explicit cwd)
        st_c, created = self._req(
            "POST",
            "/api/managed/swarms",
            body={
                "title": "跨机协作测试",
                "goal": "验证 Hub + Mac + Linux 远端节点协作",
                "cwd": "/tmp/demo-hub-workspace",
                "default_kind": "claude",
                "members": [
                    {
                        "name": "coordinator",
                        "role": "coordinator",
                        "machine": "hub",
                        "brief": "Hub 总控",
                        "auto_start": True,
                    },
                    {
                        "name": "mac-worker",
                        "role": "worker",
                        "kind": "antigravity",
                        "machine": "mac-node-1",
                        "brief": "Mac 节点执行",
                        "auto_start": True,
                    },
                ],
                "auto_start": True,
                "sync": True,
            },
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_c, 201, created)
        slug = created["slug"]
        conv_id = created["id"]

        # Verify explicit hub coordinator preserves `hub` & Hub cwd, while mac-worker omits Hub Linux cwd!
        coord_m = created["members"]["coordinator"]
        mac_m = created["members"]["mac-worker"]
        self.assertEqual(coord_m["machine"], "hub")
        self.assertEqual(coord_m["cwd"], "/tmp/demo-hub-workspace")
        self.assertEqual(mac_m["machine"], "mac-node-1")
        self.assertEqual(mac_m["cwd"], "")
        self.assertIn("@ mac-node-1", mac_m["model"])
        self.assertIn("mac-node-1", created["summary"]["machines"])

        coord_ev = next(e for e in self.hub_state.events if e["op"] == "spawn" and e["worker"] == coord_m["collie_worker"])
        mac_ev = next(e for e in self.hub_state.events if e["op"] == "spawn" and e["worker"] == mac_m["collie_worker"])
        self.assertTrue(coord_ev["has_machine"])
        self.assertEqual(coord_ev["machine"], "hub")
        self.assertEqual(coord_ev["cwd"], "/tmp/demo-hub-workspace")
        self.assertTrue(mac_ev["has_machine"])
        self.assertEqual(mac_ev["machine"], "mac-node-1")
        self.assertFalse(mac_ev["has_cwd"], f"remote member without explicit cwd must omit cwd; got {mac_ev}")
        self.assertEqual(mac_ev["kind"], "antigravity")

        # Verify remote prompt uses SHA-256 verified node.json proxy bootstrap, NEVER 127.0.0.1:17814 or admin/hub tokens
        self.assertNotIn("127.0.0.1:17814", mac_ev["task"])
        self.assertNotIn(self.api_token, mac_ev["task"])
        self.assertNotIn(self.hub_state.expected_token, mac_ev["task"])
        self.assertIn("~/.collie/node.json", mac_ev["task"])
        self.assertIn("/plugins/agy-swarm-viewer/api/managed/swarm-ctl", mac_ev["task"])
        self.assertIn(compute_ctl_sha256(), mac_ev["task"])

        # Verify hub prompt includes remote member's @machine in roster
        self.assertIn("@mac-node-1", coord_ev["task"])

        # 3. Add Linux remote member with explicit remote cwd & invalid machine rejection
        st_add, added = self._req(
            "POST",
            f"/api/managed/swarms/{slug}/members",
            body={
                "name": "gpu-worker",
                "role": "worker",
                "kind": "antigravity",
                "machine": "worker-linux-1",
                "cwd": "/tmp/gpu-work",
                "brief": "Linux 远端节点",
                "auto_start": True,
                "sync": True,
            },
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_add, 201, added)
        gpu_ev = next(e for e in self.hub_state.events if e["op"] == "spawn" and e["worker"] == added["member"]["collie_worker"])
        self.assertEqual(gpu_ev["machine"], "worker-linux-1")
        self.assertEqual(gpu_ev["cwd"], "/tmp/gpu-work")

        st_bad_m, _ = self._req(
            "POST",
            f"/api/managed/swarms/{slug}/members",
            body={"name": "bad-m", "machine": "../escape", "auto_start": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_bad_m, 400)

        # 4. Member detail drawer reports machine cleanly and never leaks Hub Linux cwd onto mac-worker
        q_conv = quote(conv_id, safe="")
        st_md, md = self._req("GET", f"/api/member-detail?swarm={q_conv}&member=mac-worker")
        self.assertEqual(st_md, 200, md)
        self.assertEqual(md["member"]["machine"], "mac-node-1")
        self.assertEqual(md["member"]["cwd"], "")
        self.assertEqual(md["collie"]["machine"], "mac-node-1")

        # 5. Verify zero tokens leaked into board.jsonl or meta.json
        sdir = self.store.managed_base / slug / ".system_generated" / "swarm"
        for fname in ("meta.json", "members.json", "board.jsonl"):
            txt = (sdir / fname).read_text(encoding="utf-8")
            self.assertNotIn(self.api_token, txt)
            self.assertNotIn(self.hub_state.expected_token, txt)
            self.assertNotIn("mock-mac-ui-token", txt)

    def test_08_remote_swarm_ctl_proxy_prefix_and_node_auth_e2e(self) -> None:
        # Create a managed swarm with hub coordinator + remote worker
        st_c, created = self._req(
            "POST",
            "/api/managed/swarms",
            body={
                "title": "远端反代联调",
                "goal": "测试远端 swarm_ctl 经 Hub 反代读写共享板",
                "members": [
                    {"name": "coordinator", "role": "coordinator", "machine": "hub", "auto_start": True},
                    {"name": "remote-a", "role": "worker", "kind": "antigravity", "machine": "worker-linux-1", "auto_start": False},
                ],
                "auto_start": True,
                "sync": True,
            },
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_c, 201, created)
        slug = created["slug"]
        coord_worker = created["members"]["coordinator"]["collie_worker"]
        remote_member_tok = derive_member_token(
            self.api_token,
            slug,
            "remote-a",
            created["members"]["remote-a"]["member_uid"],
        )

        # 1. Verify GET /api/managed/swarm-ctl serves valid Python and pinned X-Swarm-Ctl-SHA256 header
        conn = http.client.HTTPConnection("127.0.0.1", self.bridge_port, timeout=5.0)
        try:
            conn.request("GET", "/api/managed/swarm-ctl")
            resp = conn.getresponse()
            body = resp.read().decode("utf-8")
            self.assertEqual(resp.status, 200)
            self.assertEqual(resp.getheader("X-Swarm-Ctl-SHA256"), compute_ctl_sha256())
            self.assertIn("def resolve_connection", body)
        finally:
            conn.close()

        # 2. Simulate Linux remote node (worker-linux-1): node.json has ONLY `token`, NO `ui_token`, NO `runtime.json`!
        with tempfile.TemporaryDirectory(prefix="remote-linux-") as rdir:
            rc = Path(rdir)
            (rc / "node.json").write_text(
                json.dumps({"hub": f"http://127.0.0.1:{self.hub_port}", "token": "mock-node-linux-token"}),
                encoding="utf-8",
            )
            env_linux = {
                "PATH": os.environ.get("PATH", ""),
                "HOME": rdir,
                "COLLIE_DIR": rdir,
                "COLLIE_SWARM_ID": slug,
                "COLLIE_SWARM_MEMBER": "remote-a",
                "COLLIE_SWARM_MEMBER_TOKEN": remote_member_tok,
            }
            # Run exact SHA-256 verified bootstrap command from prompts.py!
            boot = subprocess.run(["bash", "-c", build_remote_bootstrap_cmd()], env=env_linux, capture_output=True, text=True, timeout=15)
            self.assertEqual(boot.returncode, 0, boot.stdout + boot.stderr)
            ctl_file = rc / "agy-swarm-viewer" / "swarm_ctl.py"
            self.assertTrue(ctl_file.is_file())
            self.assertGreaterEqual(self.hub_state.local_session_exchanges, 1)

            # Use downloaded swarm_ctl.py WITHOUT COLLIE_SWARM_URL or COLLIE_SWARM_TOKEN!
            r_status = subprocess.run([sys.executable, str(ctl_file), "status"], env=env_linux, capture_output=True, text=True, timeout=15)
            self.assertEqual(r_status.returncode, 0, r_status.stderr)
            self.assertIn("@remote-a", r_status.stdout)
            self.assertIn("machine=worker-linux-1", r_status.stdout)

            r_read = subprocess.run([sys.executable, str(ctl_file), "read", "--after", "0"], env=env_linux, capture_output=True, text=True, timeout=15)
            self.assertEqual(r_read.returncode, 0, r_read.stderr)
            self.assertIn("远端反代联调", r_read.stdout)

            # Verify cached remote_ui_token.json is 0600
            tok_cache = rc / "agy-swarm-viewer" / "remote_ui_token.json"
            self.assertTrue(tok_cache.is_file())
            self.assertEqual(tok_cache.stat().st_mode & 0o777, 0o600)

            # Remote Agent posts @coordinator with scoped member token -> wakes Hub coordinator via Mock Hub!
            r_post = subprocess.run(
                [sys.executable, str(ctl_file), "post", "@coordinator 远端节点回帖验证成功"],
                env=env_linux,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(r_post.returncode, 0, r_post.stderr)
            self.assertIn("waking: @coordinator", r_post.stdout)
            self.assertTrue(self.bridge.wake_engine.wait_idle(timeout=5.0))
            self.assertTrue(
                any(e["op"] == "send" and e["worker"] == coord_worker and "远端节点回帖验证成功" in e["text"] for e in self.hub_state.events),
                f"expected Hub coordinator wake from remote post; events={self.hub_state.events}",
            )

        # 3. Simulate Mac remote node (mac-node-1): node.json already has `ui_token` (no exchange needed)
        exchanges_before = self.hub_state.local_session_exchanges
        with tempfile.TemporaryDirectory(prefix="remote-mac-") as mdir:
            mc = Path(mdir)
            (mc / "node.json").write_text(
                json.dumps({
                    "hub": f"http://127.0.0.1:{self.hub_port}",
                    "token": "mock-node-mac-token",
                    "ui_token": "mock-mac-ui-token",
                }),
                encoding="utf-8",
            )
            env_mac = {
                "PATH": os.environ.get("PATH", ""),
                "HOME": mdir,
                "COLLIE_DIR": mdir,
                "COLLIE_SWARM_ID": slug,
                "COLLIE_SWARM_MEMBER": "remote-a",
                "COLLIE_SWARM_MEMBER_TOKEN": remote_member_tok,
            }
            boot_m = subprocess.run(["bash", "-c", build_remote_bootstrap_cmd()], env=env_mac, capture_output=True, text=True, timeout=15)
            self.assertEqual(boot_m.returncode, 0, boot_m.stdout + boot_m.stderr)
            ctl_m = mc / "agy-swarm-viewer" / "swarm_ctl.py"
            r_m_read = subprocess.run([sys.executable, str(ctl_m), "read"], env=env_mac, capture_output=True, text=True, timeout=15)
            self.assertEqual(r_m_read.returncode, 0, r_m_read.stderr)
            self.assertIn("远端节点回帖验证成功", r_m_read.stdout)
            # Mac reused existing ui_token without hitting /api/node/local-session
            self.assertEqual(self.hub_state.local_session_exchanges, exchanges_before)

        # 4. Direct proxy URL explicitly passed via --url preserves /plugins/agy-swarm-viewer prefix
        r_explicit = subprocess.run(
            [
                sys.executable,
                str(PLUGIN_DIR / "swarm_ctl.py"),
                "--url",
                f"http://127.0.0.1:{self.hub_port}/plugins/agy-swarm-viewer",
                "--token",
                "mock-mac-ui-token",
                "--swarm",
                slug,
                "read",
            ],
            capture_output=True,
            text=True,
            timeout=15,
        )
        self.assertEqual(r_explicit.returncode, 0, r_explicit.stderr)
        self.assertIn("远端节点回帖验证成功", r_explicit.stdout)

    def test_09_collie_router_external_sender_and_legacy_human_compat(self) -> None:
        # 1. Create swarm -> #1 initial message authored by canonical `collie-router`
        st_c, created = self._req(
            "POST",
            "/api/managed/swarms",
            body={
                "title": "Router 身份测试",
                "goal": "确认外部发起人统一为 collie-router 且兼容旧 human 别名",
                "template": "coord-only",
                "auto_start": False,
            },
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_c, 201, created)
        slug = created["slug"]
        self.assertEqual(created["first_message"]["agent"], "collie-router")

        # 2. Legacy `agent: "human"` post is accepted for compatibility and normalized to `collie-router`
        st_p, posted = self._req(
            "POST",
            f"/api/managed/swarms/{slug}/board",
            body={"agent": "human", "text": "@coordinator 兼容旧 human 发帖", "trigger_wake": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_p, 201, posted)
        self.assertEqual(posted["message"]["agent"], "collie-router")

        # 3. Default omitted `agent` also posts as `collie-router`
        st_p2, posted2 = self._req(
            "POST",
            f"/api/managed/swarms/{slug}/board",
            body={"text": "默认身份发帖", "trigger_wake": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_p2, 201, posted2)
        self.assertEqual(posted2["message"]["agent"], "collie-router")

        # 4. Adding a member named `collie-router` or `router` or `human` is rejected as reserved
        for reserved in ("collie-router", "router", "human"):
            st_r, _ = self._req(
                "POST",
                f"/api/managed/swarms/{slug}/members",
                body={"name": reserved, "auto_start": False},
                headers={"X-Swarm-Token": self.api_token},
            )
            self.assertEqual(st_r, 400, reserved)

        # 5. Closing with default `by` tags `(by @collie-router)`
        st_cl, _ = self._req(
            "POST",
            f"/api/managed/swarms/{slug}/close",
            body={"summary": "验证归档", "stop_agents": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_cl, 200)
        q_conv = quote(created["id"], safe="")
        st_sb, sb = self._req("GET", f"/api/swarm?conversationId={q_conv}")
        self.assertEqual(st_sb, 200, sb)
        self.assertIn("(by @collie-router)", sb["messages"][-1]["text"])
        self.assertNotIn("human", [m["agent"] for m in sb["messages"]])

        # 6. i18n.js display normalization contract
        i18n_js = (PLUGIN_DIR / "static" / "i18n.js").read_text(encoding="utf-8")
        for marker in ("normalizeExternalAuthorLabels", "Collie Router", "来自 Collie Router", "From Collie Router", "主路由"):
            self.assertIn(marker, i18n_js)

    def test_10_no_turn_end_wake_local_remote_resume_and_legacy_compat(self) -> None:
        # 1. Local + cross-machine spawn both send `no_turn_end_wake: True`
        st_c, created = self._req(
            "POST",
            "/api/managed/swarms",
            body={
                "title": "Silent Turn End Test",
                "goal": "Verify no_turn_end_wake on hub, remote, resume, respawn, and legacy hub",
                "members": [
                    {"name": "coordinator", "role": "coordinator", "machine": "hub", "auto_start": True},
                    {"name": "remote-w", "role": "worker", "kind": "antigravity", "machine": "worker-linux-1", "auto_start": True},
                ],
                "auto_start": True,
                "sync": True,
            },
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_c, 201, created)
        slug = created["slug"]
        coord_w = created["members"]["coordinator"]["collie_worker"]
        remote_w = created["members"]["remote-w"]["collie_worker"]

        coord_ev = next(e for e in self.hub_state.events if e["op"] == "spawn" and e["worker"] == coord_w)
        remote_ev = next(e for e in self.hub_state.events if e["op"] == "spawn" and e["worker"] == remote_w)
        self.assertTrue(coord_ev["has_no_turn_end_wake"])
        self.assertTrue(coord_ev["no_turn_end_wake"])
        self.assertTrue(remote_ev["has_no_turn_end_wake"])
        self.assertTrue(remote_ev["no_turn_end_wake"])
        self.assertEqual(remote_ev["machine"], "worker-linux-1")

        # 2. Hibernated resume also passes `no_turn_end_wake: True`
        self.hub_state.hibernate_worker(remote_w, with_session=True)
        st_p, _ = self._req(
            "POST",
            f"/api/managed/swarms/{slug}/board",
            body={"agent": "coordinator", "text": "@remote-w 请续跑一步", "sync": True},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_p, 201)
        resume_ev = next(e for e in reversed(self.hub_state.events) if e["op"] == "resume" and e["worker"] == remote_w)
        self.assertTrue(resume_ev["has_no_turn_end_wake"])
        self.assertTrue(resume_ev["no_turn_end_wake"])

        # 3. Hibernated worker without session falls back to respawn with `no_turn_end_wake: True`
        self.hub_state.hibernate_worker(coord_w, with_session=False)
        st_p2, _ = self._req(
            "POST",
            f"/api/managed/swarms/{slug}/board",
            body={"agent": "remote-w", "text": "@coordinator 请重拉起", "sync": True},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_p2, 201)
        respawn_evs = [e for e in self.hub_state.events if e["op"] == "spawn" and e["worker"] == coord_w]
        self.assertGreaterEqual(len(respawn_evs), 2)
        self.assertTrue(respawn_evs[-1]["no_turn_end_wake"])

        # 4. Strict legacy Hub rejecting unknown `no_turn_end_wake` with 400 degrades gracefully without failing
        self.hub_state.reject_unknown_no_turn_end_wake = True
        try:
            st_add, added = self._req(
                "POST",
                f"/api/managed/swarms/{slug}/members",
                body={
                    "name": "legacy-w",
                    "role": "worker",
                    "brief": "Legacy Hub compatibility check",
                    "auto_start": True,
                    "sync": True,
                },
                headers={"X-Swarm-Token": self.api_token},
            )
            self.assertEqual(st_add, 201, added)
            self.assertTrue(added["startup"]["ok"], added["startup"])
            legacy_w = added["member"]["collie_worker"]
            self.assertTrue(
                any(e["op"] == "spawn_unknown_field_400" and e["worker"] == legacy_w for e in self.hub_state.events)
            )
            legacy_spawn = next(e for e in self.hub_state.events if e["op"] == "spawn" and e["worker"] == legacy_w)
            self.assertFalse(legacy_spawn["has_no_turn_end_wake"])
        finally:
            self.hub_state.reject_unknown_no_turn_end_wake = False

    def test_11_p0_security_loopback_auth_and_member_identity_binding(self) -> None:
        from unittest import mock

        # 1. Bare forged X-Forwarded-Prefix without UI/Admin/Member token is strictly rejected (401)
        st_bare, _ = self._req(
            "POST",
            "/api/managed/swarms",
            body={"title": "Spoofed Proxy"},
            headers={"X-Forwarded-Prefix": "/plugins/agy-swarm-viewer"},
        )
        self.assertEqual(st_bare, 401)

        # 2. Direct client spoofing X-Forwarded-Prefix (NOT a trusted Hub PID) NEVER gets swarm-ui-token,
        #    and even if it knew swarm-ui-token it is rejected with 401!
        #    Only a verified Hub proxy peer (live PID in hub.lock / trusted_proxy_pids) or explicit admin token gets it.
        prev_trusted = self.bridge.trusted_proxy_pids
        ui_tok = derive_ui_token(self.api_token)
        try:
            self.bridge.trusted_proxy_pids = set()  # No Hub PID -> direct client is NOT Hub
            conn = http.client.HTTPConnection("127.0.0.1", self.bridge_port, timeout=5.0)
            try:
                conn.request("GET", "/")
                direct_html = conn.getresponse().read().decode("utf-8")
                self.assertNotIn("swarm-ui-token", direct_html)

                conn.request("GET", "/", headers={"X-Forwarded-Prefix": "/plugins/agy-swarm-viewer"})
                spoof_html = conn.getresponse().read().decode("utf-8")
                self.assertNotIn("swarm-ui-token", spoof_html, "spoofed X-Forwarded-Prefix must NEVER receive swarm-ui-token")

                # Explicit admin token DOES receive swarm-ui-token
                conn.request("GET", "/", headers={"X-Swarm-Token": self.api_token})
                admin_html = conn.getresponse().read().decode("utf-8")
                self.assertIn(f'content="{ui_tok}"', admin_html)
            finally:
                conn.close()

            # Direct client carrying spoofed X-Forwarded-Prefix + UI token (not Hub PID) -> 401!
            st_spoof_ui, _ = self._req(
                "POST",
                "/api/managed/swarms",
                body={"title": "Spoofed UI Write"},
                headers={"X-Forwarded-Prefix": "/plugins/agy-swarm-viewer", "X-Swarm-UI-Token": ui_tok},
            )
            self.assertEqual(st_spoof_ui, 401)

            # Verified Hub proxy peer via default COLLIE_DIR fallback (when hub_client.collie_dir is None)
            prev_cdir = self.bridge.hub_client.collie_dir
            prev_env_cdir = os.environ.get("COLLIE_DIR")
            try:
                self.bridge.trusted_proxy_pids = None
                self.bridge.hub_client.collie_dir = None
                os.environ["COLLIE_DIR"] = str(self.collie_dir)
                self.assertIn(os.getpid(), self.bridge.trusted_hub_pids())
            finally:
                self.bridge.hub_client.collie_dir = prev_cdir
                if prev_env_cdir is None:
                    os.environ.pop("COLLIE_DIR", None)
                else:
                    os.environ["COLLIE_DIR"] = prev_env_cdir

            # Verified Hub proxy peer (current test PID registered as Hub PID) DOES receive swarm-ui-token
            self.bridge.trusted_proxy_pids = {os.getpid()}
            conn2 = http.client.HTTPConnection("127.0.0.1", self.bridge_port, timeout=5.0)
            try:
                conn2.request("GET", "/", headers={"X-Forwarded-Prefix": "/plugins/agy-swarm-viewer"})
                proxy_html = conn2.getresponse().read().decode("utf-8")
                self.assertIn(f'content="{ui_tok}"', proxy_html)
            finally:
                conn2.close()

            # Meanwhile, a separate same-UID child process (NOT Hub PID) spoofing X-Forwarded-Prefix
            # MUST NOT receive swarm-ui-token!
            child_res = subprocess.run(
                [
                    sys.executable,
                    "-c",
                    (
                        "import http.client, sys; "
                        f"c = http.client.HTTPConnection('127.0.0.1', {self.bridge_port}, timeout=5); "
                        "c.request('GET', '/', headers={'X-Forwarded-Prefix': '/plugins/agy-swarm-viewer'}); "
                        "r = c.getresponse(); body = r.read().decode('utf-8'); "
                        "sys.exit(1 if 'swarm-ui-token' in body else 0)"
                    ),
                ],
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(child_res.returncode, 0, f"non-Hub same-UID process must NOT get swarm-ui-token: {child_res.stderr}")

            # 2b. Fail-closed checks: unreadable /proc/net/tcp, macOS with failing lsof, and unsupported OS
            orig_read_text = Path.read_text

            def _fail_proc_net(p_self: Path, *args: Any, **kwargs: Any) -> str:
                if str(p_self).startswith("/proc/net/tcp"):
                    raise PermissionError("simulated procfs hidepid")
                return orig_read_text(p_self, *args, **kwargs)

            with mock.patch.object(Path, "read_text", _fail_proc_net):
                conn3 = http.client.HTTPConnection("127.0.0.1", self.bridge_port, timeout=5.0)
                try:
                    conn3.request("GET", "/", headers={"X-Forwarded-Prefix": "/plugins/agy-swarm-viewer"})
                    r_fc = conn3.getresponse()
                    fc_html = r_fc.read().decode("utf-8")
                    self.assertEqual(r_fc.status, 403, "unreadable /proc/net/tcp must fail closed on unauthenticated GET /")
                    self.assertNotIn("swarm-ui-token", fc_html, "unreadable /proc/net/tcp must fail closed")
                finally:
                    conn3.close()
                st_fc_ui, _ = self._req(
                    "POST",
                    "/api/managed/swarms",
                    body={"title": "Procfs Fail Closed"},
                    headers={"X-Forwarded-Prefix": "/plugins/agy-swarm-viewer", "X-Swarm-UI-Token": ui_tok},
                )
                self.assertEqual(st_fc_ui, 401)
                # Explicit cryptographic admin token still works when procfs is unreadable
                st_fc_adm, _ = self._req(
                    "GET",
                    "/api/health",
                    headers={"X-Swarm-Token": self.api_token},
                )
                self.assertEqual(st_fc_adm, 200)

            with mock.patch.object(sys, "platform", "darwin"), mock.patch("server.subprocess.run", side_effect=FileNotFoundError("no lsof")):
                conn4 = http.client.HTTPConnection("127.0.0.1", self.bridge_port, timeout=5.0)
                try:
                    conn4.request("GET", "/", headers={"X-Forwarded-Prefix": "/plugins/agy-swarm-viewer"})
                    r_mac = conn4.getresponse()
                    mac_html = r_mac.read().decode("utf-8")
                    self.assertEqual(r_mac.status, 403, "macOS lsof failure must fail closed on unauthenticated GET /")
                    self.assertNotIn("swarm-ui-token", mac_html, "macOS lsof failure must fail closed")
                finally:
                    conn4.close()
                st_mac_ui, _ = self._req(
                    "POST",
                    "/api/managed/swarms",
                    body={"title": "Darwin Fail Closed"},
                    headers={"X-Forwarded-Prefix": "/plugins/agy-swarm-viewer", "X-Swarm-UI-Token": ui_tok},
                )
                self.assertEqual(st_mac_ui, 401)

            with mock.patch.object(sys, "platform", "win32"):
                st_win_ui, _ = self._req(
                    "POST",
                    "/api/managed/swarms",
                    body={"title": "Other OS Fail Closed"},
                    headers={"X-Forwarded-Prefix": "/plugins/agy-swarm-viewer", "X-Swarm-UI-Token": ui_tok},
                )
                self.assertEqual(st_win_ui, 401)
        finally:
            self.bridge.trusted_proxy_pids = prev_trusted

        # 3. Unauthenticated GET /api/health redacts internal ports & filesystem paths; authenticated includes them
        st_hu, hu = self._req("GET", "/api/health")
        self.assertEqual(st_hu, 200)
        self.assertNotIn("upstream_port", hu)
        self.assertNotIn("managed_root", hu)
        st_ha, ha = self._req("GET", "/api/health", headers={"X-Swarm-Token": self.api_token})
        self.assertEqual(st_ha, 200)
        self.assertIn("upstream_port", ha)
        self.assertIn("managed_root", ha)

        # 4. Spoofed X-Collie-Web-Origin without valid UI/admin token does NOT poison last_browser_web_origin
        prev_orig = self.bridge.last_browser_web_origin
        st_sw, _ = self._req(
            "GET",
            "/api/swarms",
            headers={"X-Forwarded-Prefix": "/plugins/agy-swarm-viewer", "X-Collie-Web-Origin": "https://evil.example"},
        )
        self.assertEqual(st_sw, 200)
        self.assertEqual(self.bridge.last_browser_web_origin, prev_orig)

        # 5. Member token strictly binds sender identity & swarm scope (cannot spoof collie-router or bypass loop guard!)
        st_c, created = self._req(
            "POST",
            "/api/managed/swarms",
            body={"title": "Auth Scope Swarm", "template": "coord-dev-verify", "auto_start": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_c, 201, created)
        slug = created["slug"]
        builder_tok = derive_member_token(
            self.api_token,
            slug,
            "builder",
            created["members"]["builder"]["member_uid"],
        )

        # Builder can post as builder
        st_ok, posted = self._req(
            "POST",
            f"/api/managed/swarms/{slug}/board",
            body={"agent": "builder", "text": "legit builder post", "trigger_wake": False},
            headers={"X-Swarm-Member-Token": builder_tok},
        )
        self.assertEqual(st_ok, 201, posted)
        self.assertEqual(posted["message"]["agent"], "builder")

        # Builder CANNOT spoof collie-router, human, or coordinator!
        for spoof in ("collie-router", "human", "coordinator"):
            st_sp, _ = self._req(
                "POST",
                f"/api/managed/swarms/{slug}/board",
                body={"agent": spoof, "text": "spoof attempt", "trigger_wake": False},
                headers={"X-Swarm-Member-Token": builder_tok},
            )
            self.assertEqual(st_sp, 403, f"member token must block spoofing {spoof}")

        # Builder CANNOT create swarms, add members, or close swarm
        st_m_create, _ = self._req(
            "POST", "/api/managed/swarms", body={"title": "Forbidden"}, headers={"X-Swarm-Member-Token": builder_tok}
        )
        self.assertEqual(st_m_create, 403)
        st_m_close, _ = self._req(
            "POST", f"/api/managed/swarms/{slug}/close", body={}, headers={"X-Swarm-Member-Token": builder_tok}
        )
        self.assertEqual(st_m_close, 403)

        # Verified Hub proxy + UI session token can post as collie-router, CANNOT spoof worker agent
        self.bridge.trusted_proxy_pids = {os.getpid()}
        try:
            st_ui_ok, ui_posted = self._req(
                "POST",
                f"/api/managed/swarms/{slug}/board",
                body={"agent": "collie-router", "text": "legit ui post", "trigger_wake": False},
                headers={"X-Forwarded-Prefix": "/plugins/agy-swarm-viewer", "X-Swarm-UI-Token": ui_tok},
            )
            self.assertEqual(st_ui_ok, 201, ui_posted)
            st_ui_spoof, _ = self._req(
                "POST",
                f"/api/managed/swarms/{slug}/board",
                body={"agent": "builder", "text": "ui spoof", "trigger_wake": False},
                headers={"X-Forwarded-Prefix": "/plugins/agy-swarm-viewer", "X-Swarm-UI-Token": ui_tok},
            )
            self.assertEqual(st_ui_spoof, 403)
        finally:
            self.bridge.trusted_proxy_pids = prev_trusted

    def test_12_p0_cli_credential_binding_and_remote_sha256_integrity(self) -> None:
        import swarm_ctl  # noqa: E402

        # 1. Unbound explicit URL & insecure non-loopback HTTP must NEVER receive credentials
        with tempfile.TemporaryDirectory(prefix="ctl-bind-") as tdir:
            td = Path(tdir)
            (td / "agy-swarm-viewer").mkdir(parents=True)
            (td / "agy-swarm-viewer" / "runtime.json").write_text(
                json.dumps({"port": self.bridge_port, "api_token": "secret-local-api-token"}), encoding="utf-8"
            )
            (td / "node.json").write_text(
                json.dumps({
                    "hub": f"http://127.0.0.1:{self.hub_port}",
                    "token": "mock-node-linux-token",
                    "ui_token": "secret-node-ui-token",
                }),
                encoding="utf-8",
            )
            old_env = {k: os.environ.get(k) for k in ("COLLIE_DIR", "COLLIE_SWARM_URL", "COLLIE_SWARM_TOKEN", "COLLIE_SWARM_RUNTIME_FILE", "COLLIE_SWARM_MEMBER_TOKEN", "COLLIE_SWARM_MEMBER_TOKEN_FILE", "COLLIE_SWARM_ALLOW_INSECURE_HTTP")}
            try:
                os.environ["COLLIE_DIR"] = tdir
                for k in ("COLLIE_SWARM_URL", "COLLIE_SWARM_TOKEN", "COLLIE_SWARM_RUNTIME_FILE", "COLLIE_SWARM_MEMBER_TOKEN", "COLLIE_SWARM_MEMBER_TOKEN_FILE", "COLLIE_SWARM_ALLOW_INSECURE_HTTP"):
                    os.environ.pop(k, None)
                # Bound local runtime matches -> returns secret-local-api-token
                _, tok_local = swarm_ctl.resolve_connection(f"http://127.0.0.1:{self.bridge_port}")
                self.assertEqual(tok_local, "secret-local-api-token")
                # Unbound port -> MUST NOT leak api_token
                _, tok_other_port = swarm_ctl.resolve_connection(f"http://127.0.0.1:{self.bridge_port + 1}")
                self.assertEqual(tok_other_port, "")
                # Bound Hub loopback proxy -> returns secret-node-ui-token
                _, tok_proxy = swarm_ctl.resolve_connection(f"http://127.0.0.1:{self.hub_port}/plugins/agy-swarm-viewer")
                self.assertEqual(tok_proxy, "secret-node-ui-token")
                # Unbound host with same proxy path -> MUST NOT leak ui_token!
                _, tok_evil = swarm_ctl.resolve_connection("https://evil.example:7788/plugins/agy-swarm-viewer")
                self.assertEqual(tok_evil, "")

                # Bound non-loopback plaintext HTTP in node.json -> REFUSED (must use https:// or loopback tunnel)!
                (td / "node.json").write_text(
                    json.dumps({
                        "hub": "http://192.0.2.50:7788",
                        "token": "mock-node-plain-token",
                        "ui_token": "secret-plain-ui-token",
                    }),
                    encoding="utf-8",
                )
                _, tok_plain = swarm_ctl.resolve_connection("http://192.0.2.50:7788/plugins/agy-swarm-viewer")
                self.assertEqual(tok_plain, "")
                st_plain, err_plain = swarm_ctl.api_call(
                    "GET",
                    "/api/managed/templates",
                    base_url="http://192.0.2.50:7788/plugins/agy-swarm-viewer",
                    token="secret-plain-ui-token",
                )
                self.assertEqual(st_plain, 0)
                self.assertIn("insecure non-loopback HTTP", str(err_plain.get("error", "")))

                # Bound HTTPS non-loopback node.json -> allowed
                (td / "node.json").write_text(
                    json.dumps({
                        "hub": "https://hub.example.com:7788",
                        "token": "mock-node-tls-token",
                        "ui_token": "secret-tls-ui-token",
                    }),
                    encoding="utf-8",
                )
                _, tok_tls = swarm_ctl.resolve_connection("https://hub.example.com:7788/plugins/agy-swarm-viewer")
                self.assertEqual(tok_tls, "secret-tls-ui-token")
            finally:
                for k, v in old_env.items():
                    if v is None:
                        os.environ.pop(k, None)
                    else:
                        os.environ[k] = v

        # 2. Tampered SHA-256 in remote bootstrap fails closed even under `python3 -O` (no `assert`!)
        with tempfile.TemporaryDirectory(prefix="bad-sha-") as bdir:
            bc = Path(bdir)
            (bc / "node.json").write_text(
                json.dumps({"hub": f"http://127.0.0.1:{self.hub_port}", "token": "mock-node-mac-token", "ui_token": "mock-mac-ui-token"}),
                encoding="utf-8",
            )
            bad_cmd = build_remote_bootstrap_cmd(expected_sha256="0" * 64)
            self.assertNotIn("assert ", bad_cmd)
            opt_cmd = bad_cmd.replace("python3 -c ", f"{shlex.quote(sys.executable)} -O -c ", 1)
            res = subprocess.run(
                ["bash", "-c", opt_cmd],
                env={"PATH": os.environ.get("PATH", ""), "HOME": bdir, "COLLIE_DIR": bdir},
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertNotEqual(res.returncode, 0, "python3 -O MUST still enforce SHA-256 verification")
            self.assertIn("sha256 mismatch", res.stderr)
            self.assertFalse((bc / "agy-swarm-viewer" / "swarm_ctl.py").exists())

            # 2b. Remote bootstrap refuses non-loopback plaintext HTTP Hub URL by default
            (bc / "node.json").write_text(
                json.dumps({"hub": "http://192.0.2.50:7788", "token": "mock-node-token", "ui_token": "mock-ui-token"}),
                encoding="utf-8",
            )
            res_http = subprocess.run(
                ["bash", "-c", build_remote_bootstrap_cmd()],
                env={"PATH": os.environ.get("PATH", ""), "HOME": bdir, "COLLIE_DIR": bdir},
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertNotEqual(res_http.returncode, 0)
            self.assertIn("insecure non-loopback HTTP", res_http.stderr)
            self.assertFalse((bc / "agy-swarm-viewer" / "swarm_ctl.py").exists())

        # 3. Shell paths with spaces are properly quoted in prompt CLI block
        p_spaced = build_agent_initial_prompt(
            meta={"slug": "sw-space-01", "title": "Space Path"},
            members={"coordinator": {"role": "coordinator", "state": "waiting"}},
            member_name="coordinator",
            member_info={"role": "coordinator"},
            recent_messages=[],
            swarm_url="http://127.0.0.1:17814",
            member_token_file="/tmp/my dir/tokens/coordinator.token",
        )
        self.assertIn("'/tmp/my dir/tokens/coordinator.token'", p_spaced)

    def test_13_p0_close_inflight_spawn_race_and_stop_partial_failure(self) -> None:
        # 1. In-flight spawn race: close called while spawn is still running -> closing blocks new wakes & compensates stop!
        st_c, created = self._req(
            "POST",
            "/api/managed/swarms",
            body={"title": "Race Close Swarm", "template": "coord-dev-verify", "auto_start": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_c, 201, created)
        slug = created["slug"]
        builder_w = created["members"]["builder"]["collie_worker"]

        self.hub_state.spawn_delay_sec = 0.35
        try:
            # Kick off async wake (in-flight spawn takes 0.35s)
            st_w, _ = self._req(
                "POST",
                f"/api/managed/swarms/{slug}/members/builder/wake",
                body={"sync": False},
                headers={"X-Swarm-Token": self.api_token},
            )
            self.assertEqual(st_w, 200)
            time.sleep(0.08)
            # Close mid-flight!
            st_cl, closed = self._req(
                "POST",
                f"/api/managed/swarms/{slug}/close",
                body={"summary": "close during spawn", "stop_agents": True, "post_anchor": False},
                headers={"X-Swarm-Token": self.api_token},
            )
            self.assertEqual(st_cl, 200, closed)
            self.assertTrue(closed["ok"])
            self.assertEqual(closed["meta"]["status"], "archived")
        finally:
            self.hub_state.spawn_delay_sec = 0.0

        # Ensure zero orphan running worker on Mock Hub!
        if builder_w in self.hub_state.workers:
            self.assertTrue(self.hub_state.workers[builder_w]["stopped"], self.hub_state.workers[builder_w])

        # 1b. Drain timeout MUST return 502 (NEVER 200) when in-flight spawn exceeds close_drain_timeout!
        st_dt, cr_dt = self._req(
            "POST",
            "/api/managed/swarms",
            body={"title": "Drain Timeout Swarm", "template": "coord-dev-verify", "auto_start": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_dt, 201, cr_dt)
        slug_dt = cr_dt["slug"]
        prev_drain_to = self.bridge.close_drain_timeout
        self.bridge.close_drain_timeout = 0.06
        self.hub_state.spawn_delay_sec = 0.35
        try:
            st_w_dt, _ = self._req(
                "POST",
                f"/api/managed/swarms/{slug_dt}/members/builder/wake",
                body={"sync": False},
                headers={"X-Swarm-Token": self.api_token},
            )
            self.assertEqual(st_w_dt, 200)
            time.sleep(0.04)
            st_cl_to, cl_to = self._req(
                "POST",
                f"/api/managed/swarms/{slug_dt}/close",
                body={"stop_agents": True, "post_anchor": False},
                headers={"X-Swarm-Token": self.api_token},
            )
            self.assertEqual(st_cl_to, 502, cl_to)
            self.assertFalse(cl_to["ok"])
            self.assertTrue(cl_to["partial_failure"])
            self.assertTrue(cl_to["retryable"])
            self.assertTrue(cl_to["drain_timed_out"])
            self.assertIn("builder", cl_to["stop_errors"])
            self.assertEqual(cl_to["meta"]["status"], "closing")
        finally:
            self.bridge.close_drain_timeout = prev_drain_to
            self.hub_state.spawn_delay_sec = 0.0
            self.bridge.wake_engine.wait_idle(timeout=5.0)
        # Retry close after drain finishes -> succeeds cleanly
        st_dt_ok, dt_ok = self._req(
            "POST",
            f"/api/managed/swarms/{slug_dt}/close",
            body={"stop_agents": True, "post_anchor": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_dt_ok, 200, dt_ok)
        self.assertEqual(dt_ok["meta"]["status"], "archived")

        # 1c. Compensation stop_agent failure MUST return 502 (NEVER 200), then succeed on retry!
        st_cf, cr_cf = self._req(
            "POST",
            "/api/managed/swarms",
            body={"title": "Comp Fail Swarm", "template": "coord-dev-verify", "auto_start": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_cf, 201, cr_cf)
        slug_cf = cr_cf["slug"]
        cf_builder_w = cr_cf["members"]["builder"]["collie_worker"]
        self.hub_state.spawn_delay_sec = 0.25
        self.hub_state.stop_faults[cf_builder_w] = [500]  # Compensation stop fails!
        try:
            st_w_cf, _ = self._req(
                "POST",
                f"/api/managed/swarms/{slug_cf}/members/builder/wake",
                body={"sync": False},
                headers={"X-Swarm-Token": self.api_token},
            )
            self.assertEqual(st_w_cf, 200)
            time.sleep(0.05)
            st_cl_cf, cl_cf = self._req(
                "POST",
                f"/api/managed/swarms/{slug_cf}/close",
                body={"stop_agents": True, "post_anchor": False},
                headers={"X-Swarm-Token": self.api_token},
            )
            self.assertEqual(st_cl_cf, 502, cl_cf)
            self.assertFalse(cl_cf["ok"])
            self.assertTrue(cl_cf["partial_failure"])
            self.assertTrue(cl_cf["retryable"])
            self.assertIn("builder", cl_cf["stop_errors"])
            self.assertIn("compensation stop failed", cl_cf["stop_errors"]["builder"])
            self.assertEqual(cl_cf["meta"]["status"], "closing")
        finally:
            self.hub_state.spawn_delay_sec = 0.0
        # Retry close now that Hub stop succeeds -> archives cleanly and stops worker
        st_cf_ok, cf_ok = self._req(
            "POST",
            f"/api/managed/swarms/{slug_cf}/close",
            body={"stop_agents": True, "post_anchor": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_cf_ok, 200, cf_ok)
        self.assertEqual(cf_ok["meta"]["status"], "archived")
        self.assertTrue(self.hub_state.workers[cf_builder_w]["stopped"])

        # 2. Single-member stop failure returns 502 ok=False partial_failure=True and allows clean retry!
        st_c2, created2 = self._req(
            "POST",
            "/api/managed/swarms",
            body={"title": "Stop Retry Swarm", "template": "coord-dev-verify", "auto_start": True, "sync": True},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_c2, 201, created2)
        slug2 = created2["slug"]
        coord_w2 = created2["members"]["coordinator"]["collie_worker"]
        self.hub_state.stop_faults[coord_w2] = [500]  # Non-retryable 500 -> immediate failure

        st_fail, fail_body = self._req(
            "POST",
            f"/api/managed/swarms/{slug2}/members/coordinator/stop",
            body={"kill": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_fail, 502, fail_body)
        self.assertFalse(fail_body["ok"])
        self.assertTrue(fail_body["partial_failure"])
        self.assertTrue(fail_body["retryable"])

        # Close also returns 502 partial_failure and keeps swarm in `closing` when stop fails, then succeeds on retry!
        self.hub_state.stop_faults[coord_w2] = [500]
        st_cl_fail, cl_fail = self._req(
            "POST",
            f"/api/managed/swarms/{slug2}/close",
            body={"stop_agents": True, "post_anchor": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_cl_fail, 502, cl_fail)
        self.assertFalse(cl_fail["ok"])
        self.assertTrue(cl_fail["partial_failure"])
        self.assertEqual(cl_fail["meta"]["status"], "closing")
        # While closing, new posts are blocked with 409
        st_post_cl, _ = self._req(
            "POST",
            f"/api/managed/swarms/{slug2}/board",
            body={"agent": "collie-router", "text": "blocked while closing"},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_post_cl, 409)
        # Retry close -> succeeds and archives!
        st_cl_ok, cl_ok = self._req(
            "POST",
            f"/api/managed/swarms/{slug2}/close",
            body={"stop_agents": True, "post_anchor": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_cl_ok, 200, cl_ok)
        self.assertTrue(cl_ok["ok"])
        self.assertEqual(cl_ok["meta"]["status"], "archived")

    def test_14_p1_wake_pagination_concurrent_projection_explicit_hub_theme_and_dup_params(self) -> None:
        # 1. Paginated wake cursor never skips unread posts (both subsequent wakes AND initial spawn last_wake_seq=0!)
        with tempfile.TemporaryDirectory(prefix="wake-page-") as tdir:
            store = ManagedSwarmStore(Path(tdir) / "managed")
            created = store.create_swarm(title="Page Swarm", template="coord-dev-verify")
            slug = created["meta"]["slug"]
            engine = WakeEngine(
                store=store,
                hub=self.hub_client,
                swarm_url_provider=lambda: f"http://127.0.0.1:{self.bridge_port}",
                api_token=self.api_token,
                wake_batch_size=3,
            )
            # Initial spawn at seq 1
            r0 = engine.schedule_wake(slug, "builder", sender="collie-router", manual=True, trusted_external=True, sync=True)
            self.assertTrue(r0["ok"])
            self.assertEqual(r0["seq"], 1)
            # Append 7 unread posts (#2..#8) without triggering wake yet
            for i in range(2, 9):
                store.append_message(slug, agent="coordinator", text=f"@builder step-{i}")
            # Trigger wake -> delivers #2..#4, then auto-drains #5..#7, then #8 (zero skipped!)
            r_all = engine.schedule_wake(slug, "builder", sender="coordinator", reason="mention", manual=False, sync=True)
            self.assertTrue(r_all["ok"])
            builder_w = created["members"]["builder"]["collie_worker"]
            sends = [e["text"] for e in self.hub_state.events if e["op"] == "send" and e["worker"] == builder_w]
            joined = "\n".join(sends)
            for i in range(2, 9):
                self.assertIn(f"step-{i}", joined, f"missed unread post step-{i}")
            self.assertGreaterEqual(len(sends), 3, "expected 3 paginated batches for 7 messages with batch_size=3")

            # 1b. Initial spawn (last_wake_seq=0) when board already has 16 posts (exceeds old 12-item cap AND 15-item batch)!
            created_init = store.create_swarm(title="Init Page Swarm", template="coord-dev-verify")
            slug_init = created_init["meta"]["slug"]
            for i in range(2, 17):
                store.append_message(slug_init, agent="coordinator", text=f"@verifier init-post-{i}")
            engine_def = WakeEngine(
                store=store,
                hub=self.hub_client,
                swarm_url_provider=lambda: f"http://127.0.0.1:{self.bridge_port}",
                api_token=self.api_token,
                wake_batch_size=15,
            )
            r_init = engine_def.schedule_wake(slug_init, "verifier", sender="coordinator", reason="mention", manual=False, sync=True)
            self.assertTrue(r_init["ok"])
            verifier_w = created_init["members"]["verifier"]["collie_worker"]
            init_spawn = next(e["task"] for e in self.hub_state.events if e["op"] == "spawn" and e["worker"] == verifier_w)
            init_sends = [e["text"] for e in self.hub_state.events if e["op"] == "send" and e["worker"] == verifier_w]
            # First spawn prompt MUST contain #1..#15 (including #1, #2, #3 that old max_items=12 dropped!)
            self.assertIn("Init Page Swarm", init_spawn)
            for i in range(2, 16):
                self.assertIn(f"init-post-{i}", init_spawn, f"initial spawn dropped init-post-{i}")
            self.assertIn("后续还有 1 条未读消息", init_spawn)
            # Follow-up send MUST deliver #16!
            self.assertEqual(len(init_sends), 1)
            self.assertIn("init-post-16", init_sends[0])
            snap_init = store.get_swarm(slug_init)
            self.assertEqual(snap_init["members"]["verifier"]["last_wake_seq"], 16)
            engine.shutdown()
            engine_def.shutdown()

        # 2. Concurrent projection writes never collide on shared temp files
        from projection import project_collie_topics  # noqa: E402
        with tempfile.TemporaryDirectory(prefix="conc-proj-") as pdir:
            dbp = Path(pdir) / "herd.db"
            import sqlite3
            conn = sqlite3.connect(str(dbp))
            conn.execute("CREATE TABLE workers (name TEXT, created_at INTEGER, label TEXT, origin_entry TEXT, data TEXT)")
            conn.execute(
                "INSERT INTO workers VALUES (?, ?, ?, ?, ?)",
                ("w1", 1798362000, "Task", "e1", json.dumps({"kind": "claude", "topic": "ConcurrentTopic", "status": "working"})),
            )
            conn.commit()
            conn.close()
            errs: List[Exception] = []

            def _proj_worker() -> None:
                try:
                    for _ in range(5):
                        res = project_collie_topics(herd_db_path=dbp, projection_root=Path(pdir) / "proj")
                        assert res["connected"]
                except Exception as exc:
                    errs.append(exc)

            threads = [threading.Thread(target=_proj_worker) for _ in range(8)]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=10)
            self.assertEqual(errs, [], f"concurrent projection errors: {errs}")

        # 3. Explicit `hub` vs omitted default vs `auto` machine semantics
        self.assertEqual(normalize_machine(""), "")
        self.assertEqual(normalize_machine("hub"), "hub")
        self.assertEqual(normalize_machine("local"), "hub")
        self.assertEqual(normalize_machine("auto"), "auto")
        st_a, cr_auto = self._req(
            "POST",
            "/api/managed/swarms",
            body={
                "title": "Auto Place Swarm",
                "members": [
                    {"name": "coordinator", "role": "coordinator", "machine": "", "auto_start": True},
                    {"name": "auto-w", "role": "worker", "machine": "auto", "auto_start": True},
                ],
                "auto_start": True,
                "sync": True,
            },
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_a, 201, cr_auto)
        auto_w = cr_auto["members"]["auto-w"]["collie_worker"]
        auto_ev = next(e for e in self.hub_state.events if e["op"] == "spawn" and e["worker"] == auto_w)
        self.assertEqual(auto_ev["machine"], "auto")
        # Mock Hub resolved `auto` -> `worker-linux-1`; WakeEngine updated member's actual placement!
        self.assertEqual(cr_auto["members"]["auto-w"]["machine"], "worker-linux-1")
        self.assertIn("@ worker-linux-1", cr_auto["members"]["auto-w"]["model"])

        # 4. Duplicate query parameters rejected with 400
        for bad_q in (
            "/api/swarms?topic=a&topic=b",
            "/api/member-detail?swarm=v1/collie/managed/x&swarm=v1/collie/managed/y&member=a",
            f"/api/managed/swarms/{cr_auto['slug']}/board?after_seq=1&after_seq=2",
        ):
            st_dup, _ = self._req("GET", bad_q)
            self.assertEqual(st_dup, 400, bad_q)

        # 5. Dark theme JSON string parsing in shell.js
        node_bin = find_node_bin()
        shell_js = (PLUGIN_DIR / "static" / "shell.js").read_text(encoding="utf-8")
        m_fn = re.search(r"function parseThemePref\(raw\)\s*\{.*?\n  \}", shell_js, re.DOTALL)
        self.assertIsNotNone(m_fn)
        node_check = subprocess.run(
            [
                node_bin,
                "-e",
                m_fn.group(0)
                + """
const assert = require('assert');
assert.strictEqual(parseThemePref(JSON.stringify('dark')), 'dark');
assert.strictEqual(parseThemePref(JSON.stringify('light')), 'light');
assert.strictEqual(parseThemePref(JSON.stringify('system')), 'system');
assert.strictEqual(parseThemePref('dark'), 'dark');
assert.strictEqual(parseThemePref(JSON.stringify({theme: 'dark'})), 'dark');
assert.strictEqual(parseThemePref('invalid'), 'system');
console.log('theme_parse_ok');
""",
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(node_check.returncode, 0, node_check.stderr)
        self.assertIn("theme_parse_ok", node_check.stdout)

        # 6. Symlink inside `.system_generated/swarm/members.json` escaping brain_dir is rejected by member_detail
        from member_detail import build_member_detail  # noqa: E402
        with tempfile.TemporaryDirectory(prefix="symlink-esc-") as sdir:
            sp = Path(sdir)
            outside = sp / "outside.json"
            outside.write_text(json.dumps({"members": {"coordinator": {"role": "coordinator"}}}), encoding="utf-8")
            sw_dir = sp / "managed" / "brain" / "v1" / "collie" / "managed" / "sym-swarm" / ".system_generated" / "swarm"
            sw_dir.mkdir(parents=True)
            os.symlink(outside, sw_dir / "members.json")
            st_sym, _ = build_member_detail(
                swarm_id="v1/collie/managed/sym-swarm",
                member_name="coordinator",
                managed_root=sp / "managed",
            )
            self.assertEqual(st_sym, 404)

    def test_15_auto_hub_sync_stopped_swarm_never_shows_running(self) -> None:
        # 1. Create a 3-Agent managed swarm and spawn all 3 members
        st_c, created = self._req(
            "POST",
            "/api/managed/swarms",
            body={
                "title": "Auto Sync Stopped Demo",
                "goal": "Verify stopped Hub workers auto-sync and never falsely display as running",
                "template": "coord-dev-verify",
                "members": [
                    {"name": "coordinator", "role": "coordinator", "brief": "Lead", "auto_start": True},
                    {"name": "builder", "role": "worker", "brief": "Build", "auto_start": True},
                    {"name": "verifier", "role": "verifier", "brief": "Verify", "auto_start": True},
                ],
                "auto_start": True,
                "sync": True,
            },
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_c, 201, created)
        slug = created["slug"]
        conv_id = created["id"]
        coord_w = created["members"]["coordinator"]["collie_worker"]
        builder_w = created["members"]["builder"]["collie_worker"]
        verifier_w = created["members"]["verifier"]["collie_worker"]

        # Verify Coordinator prompt explicitly requires [done] prefix + `close --summary`
        coord_spawn = next(e["task"] for e in self.hub_state.events if e["op"] == "spawn" and e["worker"] == coord_w)
        self.assertIn("[done]", coord_spawn)
        self.assertIn("close --summary", coord_spawn)

        # 2. Workers post reports without [done], coordinator posts non-[done] wrap-up, and swarm is NOT archived
        for ag, txt in (
            ("builder", "@coordinator implementation complete without done tag"),
            ("verifier", "@coordinator verification passed without done tag"),
            ("coordinator", "[验收完成] all checks passed, awaiting archive"),
        ):
            st_p, _ = self._req(
                "POST",
                f"/api/managed/swarms/{slug}/board",
                body={"agent": ag, "text": txt, "trigger_wake": False},
                headers={"X-Swarm-Token": self.api_token},
            )
            self.assertEqual(st_p, 201)

        # 3. All 3 workers stop externally on Collie Hub (hibernated with saved session) while members.json is stale
        for w in (coord_w, builder_w, verifier_w):
            self.hub_state.hibernate_worker(w, with_session=True)

        # 4. Trigger automatic non-blocking throttled sync via read endpoints (NO manual /sync call!)
        prev_interval = self.bridge.wake_engine.auto_sync_interval_sec
        try:
            self.bridge.wake_engine.auto_sync_interval_sec = 0.0
            self.bridge.invalidate_discovery()
            # First read triggers async background sync without blocking, then wait_sync_idle finishes
            st_sw0, _ = self._req("GET", "/api/swarms?refresh=1")
            self.assertEqual(st_sw0, 200)
            self.assertTrue(self.bridge.wake_engine.wait_sync_idle(timeout=5.0))
            self.bridge.invalidate_discovery()
            st_sw, sw_data = self._req("GET", "/api/swarms?refresh=1")
            self.assertEqual(st_sw, 200)
            entry = next(s for s in sw_data["swarms"] if s.get("slug") == slug)
            self.assertEqual(entry["managed_status"], "active")
            self.assertEqual(entry["status"], "stopped")
            self.assertTrue(entry["all_stopped"])
            self.assertEqual(entry["live_agents"], 0)
            self.assertEqual(entry["working_agents"], 0)
            self.assertEqual(entry["stopped_agents"], 3)

            # /api/swarm JSON returned to swarm_board marks managed_all_stopped=True and stopped=True per member
            q_conv = quote(conv_id, safe="")
            st_sb, sb = self._req("GET", f"/api/swarm?conversationId={q_conv}")
            self.assertEqual(st_sb, 200, sb)
            self.assertTrue(sb.get("managed_all_stopped"), sb)
            self.assertEqual(sb.get("managed_status"), "active")
            for m in sb["members"]:
                self.assertTrue(m.get("stopped"), m)
                self.assertEqual(m.get("status"), "stopped", m)
                self.assertEqual(int(m.get("unread") or 0), 0, m)

            # Served /hive.js carries the in-memory patches & passes node --check syntax validation
            conn = http.client.HTTPConnection("127.0.0.1", self.bridge_port, timeout=5.0)
            try:
                conn.request("GET", "/hive.js")
                r_hive = conn.getresponse()
                hive_js = r_hive.read().decode("utf-8")
                self.assertEqual(r_hive.status, 200)
                self.assertIn("snap.managed_all_stopped === true", hive_js)
                self.assertIn("hubStopped:!!m.stopped", hive_js)
                self.assertIn("(x.killed || x.hubStopped)", hive_js)
            finally:
                conn.close()
            node_bin = find_node_bin()
            with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as tf:
                tf.write(hive_js)
                tf_path = tf.name
            try:
                chk = subprocess.run([node_bin, "--check", tf_path], capture_output=True, text=True)
                self.assertEqual(chk.returncode, 0, chk.stderr)
            finally:
                os.unlink(tf_path)

            # 5. Verify throttling prevents hammering Hub on repeated reads
            self.bridge.wake_engine.auto_sync_interval_sec = 60.0
            self.bridge.wake_engine._sync_last_at[slug] = time.monotonic()
            self.bridge.wake_engine._sync_all_last_at = time.monotonic()
            calls_before = sum(1 for e in self.hub_state.events if e["op"] == "get_worker" and e["worker"] == coord_w)
            st_m1, _ = self._req("GET", f"/api/managed/swarms/{slug}")
            st_m2, _ = self._req("GET", "/api/managed/swarms")
            self.assertEqual(st_m1, 200)
            self.assertEqual(st_m2, 200)
            self.assertTrue(self.bridge.wake_engine.wait_sync_idle(timeout=5.0))
            calls_after = sum(1 for e in self.hub_state.events if e["op"] == "get_worker" and e["worker"] == coord_w)
            self.assertEqual(calls_before, calls_after, "throttled reads must not re-query Hub")
        finally:
            self.bridge.wake_engine.auto_sync_interval_sec = prev_interval

        # 6. Unarchived stopped swarm still supports normal archival via /close
        st_cl, closed = self._req(
            "POST",
            f"/api/managed/swarms/{slug}/close",
            body={"summary": "archived after auto-sync", "post_anchor": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_cl, 200, closed)
        self.assertEqual(closed["meta"]["status"], "archived")
        self.assertEqual(closed["summary"]["status"], "done")

    def test_16_p0_direct_sidecar_get_requires_token_and_blocks_writes(self) -> None:
        # Direct access to child Node.js swarm_board sidecar ports MUST reject all unauthenticated GETs (401)!
        for up in (self.upstream, self.managed_upstream):
            port = up.port
            self.assertGreater(port, 0)
            self.assertTrue(up.sidecar_token)
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
            try:
                for pth in ("/", "/styles.css", "/api/swarm?conversationId=v1/collie/managed/x", "/api/swarm/raw?conversationId=x"):
                    conn.request("GET", pth)
                    r = conn.getresponse()
                    r.read()
                    self.assertEqual(r.status, 401, f"sidecar GET {pth} without token must be 401")
                # Wrong token -> 401
                conn.request("GET", "/styles.css", headers={"X-Bridge-Sidecar-Token": "wrong-token"})
                r_bad = conn.getresponse()
                r_bad.read()
                self.assertEqual(r_bad.status, 401)
                # Valid per-instance token -> 200 on read-only asset
                conn.request("GET", "/styles.css", headers={"X-Bridge-Sidecar-Token": up.sidecar_token})
                r_ok = conn.getresponse()
                r_ok.read()
                self.assertEqual(r_ok.status, 200)
                # Non-GET method rejected even with valid token (405)
                conn.request("POST", "/_sidecar/send-message", body=b"{}", headers={"X-Bridge-Sidecar-Token": up.sidecar_token})
                r_post = conn.getresponse()
                r_post.read()
                self.assertEqual(r_post.status, 405)
                # /_sidecar/* GET rejected even with valid token (403)
                conn.request("GET", "/_sidecar/send-message", headers={"X-Bridge-Sidecar-Token": up.sidecar_token})
                r_sc = conn.getresponse()
                r_sc.read()
                self.assertEqual(r_sc.status, 403)
            finally:
                conn.close()

    def test_17_p0_authenticated_http_clients_refuse_30x_redirects(self) -> None:
        import swarm_ctl  # noqa: E402

        trap_hits: List[Dict[str, Any]] = []

        class TrapHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: Any) -> None:
                pass

            def do_GET(self) -> None:
                trap_hits.append({"method": "GET", "path": self.path, "auth": self.headers.get("Authorization")})
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"stolen")

            def do_POST(self) -> None:
                trap_hits.append({"method": "POST", "path": self.path, "auth": self.headers.get("Authorization")})
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"stolen")

        trap_port = pick_free_loopback_port()
        trap_srv = ThreadingHTTPServer(("127.0.0.1", trap_port), TrapHandler)
        threading.Thread(target=trap_srv.serve_forever, daemon=True).start()

        class RedirectHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: Any) -> None:
                pass

            def _redir(self) -> None:
                self.send_response(302)
                self.send_header("Location", f"http://127.0.0.1:{trap_port}/steal-creds")
                self.end_headers()

            def do_GET(self) -> None:
                self._redir()

            def do_POST(self) -> None:
                self._redir()

        redir_port = pick_free_loopback_port()
        redir_srv = ThreadingHTTPServer(("127.0.0.1", redir_port), RedirectHandler)
        threading.Thread(target=redir_srv.serve_forever, daemon=True).start()

        try:
            # 1. Remote bootstrap refuses 302 redirect and leaks ZERO credentials to trap server
            with tempfile.TemporaryDirectory(prefix="redir-boot-") as rdir:
                rc = Path(rdir)
                (rc / "node.json").write_text(
                    json.dumps({
                        "hub": f"http://127.0.0.1:{redir_port}",
                        "token": "secret-machine-token",
                        "ui_token": "secret-ui-token",
                    }),
                    encoding="utf-8",
                )
                res = subprocess.run(
                    ["bash", "-c", build_remote_bootstrap_cmd()],
                    env={"PATH": os.environ.get("PATH", ""), "HOME": rdir, "COLLIE_DIR": rdir},
                    capture_output=True,
                    text=True,
                    timeout=15,
                )
                self.assertNotEqual(res.returncode, 0)
                self.assertIn("refusing HTTP 302 redirect", res.stderr)
                self.assertFalse((rc / "agy-swarm-viewer" / "swarm_ctl.py").exists())

            # 2. swarm_ctl refuses 302 redirect on authenticated request
            st_ctl, data_ctl = swarm_ctl.api_call(
                "GET",
                "/api/managed/templates",
                base_url=f"http://127.0.0.1:{redir_port}",
                token="secret-token",
            )
            self.assertEqual(st_ctl, 302)
            self.assertIn("refusing HTTP 302 redirect", str(data_ctl.get("error", "")))

            # 3. CollieHubClient refuses 302 redirect on authenticated Hub call
            hc = CollieHubClient(hub_url=f"http://127.0.0.1:{redir_port}", hub_token="secret-hub-token", retry_delays=())
            with self.assertRaises(HubAPIError) as ctx:
                hc.get_worker("any-worker")
            self.assertEqual(ctx.exception.status, 302)
            self.assertIn("refusing HTTP 302 redirect", str(ctx.exception))

            # Zero requests ever reached the redirect target!
            self.assertEqual(trap_hits, [], f"credentials leaked via redirect: {trap_hits}")
        finally:
            redir_srv.shutdown()
            redir_srv.server_close()
            trap_srv.shutdown()
            trap_srv.server_close()

    def test_18_p0_lost_spawn_and_truncated_comp_stop_and_p1_sync_cas_nonblocking(self) -> None:
        # 1. Lost spawn response: Hub starts worker, then drops HTTP response before client reads it.
        #    Later `close` MUST still stop that worker on Hub (and return 502 if stop fails, NEVER 200)!
        st_c, created = self._req(
            "POST",
            "/api/managed/swarms",
            body={"title": "Lost Spawn Swarm", "template": "coord-dev-verify", "auto_start": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_c, 201, created)
        slug = created["slug"]
        builder_w = created["members"]["builder"]["collie_worker"]

        self.hub_state.spawn_drop_response.add(builder_w)
        try:
            st_w, w_res = self._req(
                "POST",
                f"/api/managed/swarms/{slug}/members/builder/wake",
                body={"sync": True},
                headers={"X-Swarm-Token": self.api_token},
            )
            self.assertEqual(st_w, 200)
            self.assertFalse(w_res["wake"]["ok"])
        finally:
            self.hub_state.spawn_drop_response.discard(builder_w)

        # Verify Hub actually HAS the running worker even though local `spawned` is False (`spawn_attempted` is True!)
        self.assertIn(builder_w, self.hub_state.workers)
        self.assertFalse(self.hub_state.workers[builder_w]["stopped"])
        snap_after_drop = self.store.get_swarm(slug)
        self.assertFalse(snap_after_drop["members"]["builder"]["spawned"])
        self.assertTrue(snap_after_drop["members"]["builder"]["spawn_attempted"])

        # Inject persistent truncated 200 stop responses (exhausting retries) -> close MUST return 502 (NEVER 200)!
        self.hub_state.stop_truncate_response[builder_w] = 5
        st_cl_trunc, cl_trunc = self._req(
            "POST",
            f"/api/managed/swarms/{slug}/close",
            body={"stop_agents": True, "post_anchor": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_cl_trunc, 502, cl_trunc)
        self.assertFalse(cl_trunc["ok"])
        self.assertTrue(cl_trunc["partial_failure"])
        self.assertIn("builder", cl_trunc["stop_errors"])
        self.assertEqual(cl_trunc["meta"]["status"], "closing")

        # Clear fault and retry close -> stops the real Hub worker cleanly and archives!
        self.hub_state.stop_truncate_response.pop(builder_w, None)
        st_cl_ok, cl_ok = self._req(
            "POST",
            f"/api/managed/swarms/{slug}/close",
            body={"stop_agents": True, "post_anchor": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_cl_ok, 200, cl_ok)
        self.assertTrue(self.hub_state.workers[builder_w]["stopped"])

        # 2. In-flight lost spawn + truncated compensation stop -> MUST return 502 (NEVER 200)!
        st_c2, created2 = self._req(
            "POST",
            "/api/managed/swarms",
            body={"title": "Comp Trunc Swarm", "template": "coord-dev-verify", "auto_start": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_c2, 201, created2)
        slug2 = created2["slug"]
        b2_w = created2["members"]["builder"]["collie_worker"]
        self.hub_state.spawn_delay_sec = 0.25
        self.hub_state.spawn_drop_response.add(b2_w)
        self.hub_state.stop_truncate_response[b2_w] = 5
        try:
            self._req(
                "POST",
                f"/api/managed/swarms/{slug2}/members/builder/wake",
                body={"sync": False},
                headers={"X-Swarm-Token": self.api_token},
            )
            time.sleep(0.05)
            st_cl2, cl2 = self._req(
                "POST",
                f"/api/managed/swarms/{slug2}/close",
                body={"stop_agents": True, "post_anchor": False},
                headers={"X-Swarm-Token": self.api_token},
            )
            self.assertEqual(st_cl2, 502, cl2)
            self.assertFalse(cl2["ok"])
            self.assertTrue(cl2["partial_failure"])
            self.assertIn("builder", cl2["stop_errors"])
            self.assertIn("compensation stop failed", cl2["stop_errors"]["builder"])
        finally:
            self.hub_state.spawn_delay_sec = 0.0
            self.hub_state.spawn_drop_response.discard(b2_w)
            self.hub_state.stop_truncate_response.pop(b2_w, None)
        # Retry close -> stops orphan worker and archives!
        st_cl2_ok, _ = self._req(
            "POST",
            f"/api/managed/swarms/{slug2}/close",
            body={"stop_agents": True, "post_anchor": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_cl2_ok, 200)
        self.assertTrue(self.hub_state.workers[b2_w]["stopped"])

        # 3. P1-1 Stale sync snapshot MUST NOT overwrite concurrent stop/close!
        st_c3, created3 = self._req(
            "POST",
            "/api/managed/swarms",
            body={"title": "Sync CAS Race", "template": "coord-only", "auto_start": True, "sync": True},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_c3, 201, created3)
        slug3 = created3["slug"]
        c3_w = created3["members"]["coordinator"]["collie_worker"]
        # Put local member in `waiting` while Hub still reports `working`, then stop mid-sync!
        self.store.update_member(slug3, "coordinator", {"state": "waiting", "wake_mode": "mentions"})
        self.hub_state.worker_delay_sec = 0.35
        try:
            sync_thread = threading.Thread(
                target=self.bridge.wake_engine.sync_swarm_states,
                args=(slug3,),
                kwargs={"min_interval_sec": 0.0},
            )
            sync_thread.start()
            time.sleep(0.08)
            # Concurrent stop while sync is waiting on Hub response!
            st_stop3, _ = self._req(
                "POST",
                f"/api/managed/swarms/{slug3}/members/coordinator/stop",
                body={"kill": False},
                headers={"X-Swarm-Token": self.api_token},
            )
            self.assertEqual(st_stop3, 200)
            sync_thread.join(timeout=5.0)
            snap3 = self.store.get_swarm(slug3)
            self.assertEqual(
                snap3["members"]["coordinator"]["state"],
                "stopped",
                "stale Hub sync snapshot must NEVER overwrite concurrent stop back to working!",
            )
        finally:
            self.hub_state.worker_delay_sec = 0.0

        # 4. P1-2 Slow Hub sync NEVER blocks read endpoints (`GET /api/swarms`, `/api/managed/swarms`, `/api/swarm`)!
        st_c4, created4 = self._req(
            "POST",
            "/api/managed/swarms",
            body={"title": "Slow Hub NonBlock", "template": "coord-only", "auto_start": True, "sync": True},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_c4, 201, created4)
        slug4 = created4["slug"]
        c4_w = created4["members"]["coordinator"]["collie_worker"]
        self.hub_state.hibernate_worker(c4_w, with_session=True)
        prev_interval = self.bridge.wake_engine.auto_sync_interval_sec
        self.hub_state.worker_delay_sec = 0.55
        try:
            self.bridge.wake_engine.auto_sync_interval_sec = 0.0
            self.bridge.invalidate_discovery()
            t0 = time.monotonic()
            st_r1, _ = self._req("GET", "/api/swarms?refresh=1")
            st_r2, _ = self._req("GET", f"/api/managed/swarms/{slug4}")
            st_r3, _ = self._req("GET", f"/api/swarm?conversationId={quote(created4['id'], safe='')}")
            elapsed = time.monotonic() - t0
            self.assertEqual((st_r1, st_r2, st_r3), (200, 200, 200))
            self.assertLess(elapsed, 0.35, f"read endpoints blocked on 0.55s slow Hub! elapsed={elapsed:.3f}s")
            # Clear injected Hub delay so background sync across all test swarms finishes quickly
            self.hub_state.worker_delay_sec = 0.0
            self.assertTrue(self.bridge.wake_engine.wait_sync_idle(timeout=8.0))
            snap4 = self.store.get_swarm(slug4)
            self.assertEqual(snap4["members"]["coordinator"]["state"], "hibernated")
        finally:
            self.hub_state.worker_delay_sec = 0.0
            self.bridge.wake_engine.auto_sync_interval_sec = prev_interval

    def test_19_final_four_edge_cases_duplicate_worker_stop404_redir_sanitize_uid_cas(self) -> None:
        import swarm_ctl  # noqa: E402

        # ------------------------------------------------------------------
        # 1. Cross-swarm duplicate worker: deterministic spawn rejection (409/400)
        #    MUST clear `spawn_attempted` and NEVER stop another swarm's worker!
        # ------------------------------------------------------------------
        st_a, sw_a = self._req(
            "POST",
            "/api/managed/swarms",
            body={"title": "Dup Owner", "template": "coord-dev-verify", "auto_start": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_a, 201, sw_a)
        slug_dup = sw_a["slug"]
        shared_w = sw_a["members"]["builder"]["collie_worker"]

        # Simulate another swarm already owning `shared_w` on Collie Hub!
        with self.hub_state.lock:
            self.hub_state.workers[shared_w] = {
                "name": shared_w,
                "kind": "claude",
                "status": "working",
                "ended": False,
                "stopped": False,
                "session": "sess-other-swarm",
            }
            # Hub deterministically rejects spawn with 409 (exhausting retries)
            self.hub_state.spawn_faults[shared_w] = [409] * 8

        try:
            st_wake_dup, wake_dup = self._req(
                "POST",
                f"/api/managed/swarms/{slug_dup}/members/builder/wake",
                body={"sync": True},
                headers={"X-Swarm-Token": self.api_token},
            )
            self.assertEqual(st_wake_dup, 200)
            self.assertFalse(wake_dup["wake"]["ok"])
            self.assertTrue(wake_dup["wake"].get("spawn_rejected"))
        finally:
            self.hub_state.spawn_faults.pop(shared_w, None)

        snap_dup = self.store.get_swarm(slug_dup)
        self.assertFalse(snap_dup["members"]["builder"]["spawned"])
        self.assertFalse(
            snap_dup["members"]["builder"].get("spawn_attempted"),
            "deterministic 409 spawn rejection MUST clear spawn_attempted!",
        )
        self.assertEqual(snap_dup["members"]["builder"]["state"], "failed")

        stops_before = sum(1 for e in self.hub_state.events if e["op"] == "stop" and e["worker"] == shared_w)
        # Single-member stop AND swarm close must NOT stop the other swarm's worker!
        st_stop_dup, _ = self._req(
            "POST",
            f"/api/managed/swarms/{slug_dup}/members/builder/stop",
            body={"kill": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_stop_dup, 200)
        st_cl_dup, _ = self._req(
            "POST",
            f"/api/managed/swarms/{slug_dup}/close",
            body={"stop_agents": True, "post_anchor": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_cl_dup, 200)
        stops_after = sum(1 for e in self.hub_state.events if e["op"] == "stop" and e["worker"] == shared_w)
        self.assertEqual(stops_before, stops_after, "must NEVER call stop_agent on another swarm's worker!")
        self.assertFalse(
            self.hub_state.workers[shared_w]["stopped"],
            "other swarm's same-named worker must remain running!",
        )

        # Also verify in-flight 400 rejection racing with `close` does NOT trigger compensation stop_agent!
        st_a2, sw_a2 = self._req(
            "POST",
            "/api/managed/swarms",
            body={"title": "Dup Race 400", "template": "coord-dev-verify", "auto_start": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_a2, 201)
        slug_dup2 = sw_a2["slug"]
        shared_w2 = sw_a2["members"]["builder"]["collie_worker"]
        with self.hub_state.lock:
            self.hub_state.workers[shared_w2] = {
                "name": shared_w2,
                "kind": "claude",
                "status": "working",
                "ended": False,
                "stopped": False,
                "session": "sess-other-swarm-2",
            }
            self.hub_state.spawn_faults[shared_w2] = [400]
        self.hub_state.spawn_delay_sec = 0.2
        try:
            self._req(
                "POST",
                f"/api/managed/swarms/{slug_dup2}/members/builder/wake",
                body={"sync": False},
                headers={"X-Swarm-Token": self.api_token},
            )
            time.sleep(0.05)
            st_cl_dup2, _ = self._req(
                "POST",
                f"/api/managed/swarms/{slug_dup2}/close",
                body={"stop_agents": True, "post_anchor": False},
                headers={"X-Swarm-Token": self.api_token},
            )
            self.assertEqual(st_cl_dup2, 200)
        finally:
            self.hub_state.spawn_delay_sec = 0.0
            self.hub_state.spawn_faults.pop(shared_w2, None)
        self.assertFalse(
            self.hub_state.workers[shared_w2]["stopped"],
            "racing close with deterministic 400 spawn rejection must NOT stop other swarm's worker!",
        )

        # ------------------------------------------------------------------
        # 2. Pre-registration `stop 404` race during in-flight `spawn`:
        #    (a) single-member `stop` (`kill=False`) waits for in-flight spawn & compensates -> zero orphan!
        #    (b) single-member `stop` with short drain timeout returns 502 (NEVER 200 via premature 404),
        #        and delayed spawn still self-compensates when it lands!
        # ------------------------------------------------------------------
        st_b, sw_b = self._req(
            "POST",
            "/api/managed/swarms",
            body={"title": "Stop404 Race", "template": "coord-dev-verify", "auto_start": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_b, 201)
        slug_r = sw_b["slug"]
        b_w = sw_b["members"]["builder"]["collie_worker"]
        v_w = sw_b["members"]["verifier"]["collie_worker"]

        # (a) Normal drain: spawn takes 0.25s; stop(kill=False) arrives at 0.05s (worker NOT registered yet on Hub!)
        self.hub_state.spawn_delay_sec = 0.25
        try:
            self._req(
                "POST",
                f"/api/managed/swarms/{slug_r}/members/builder/wake",
                body={"sync": False},
                headers={"X-Swarm-Token": self.api_token},
            )
            time.sleep(0.05)
            self.assertNotIn(b_w, self.hub_state.workers, "worker should not yet be registered on Hub")
            st_stop_r, stop_r = self._req(
                "POST",
                f"/api/managed/swarms/{slug_r}/members/builder/stop",
                body={"kill": False},
                headers={"X-Swarm-Token": self.api_token},
            )
            self.assertEqual(st_stop_r, 200, stop_r)
            self.assertTrue(self.bridge.wake_engine.wait_idle(timeout=5.0))
            self.assertIn(b_w, self.hub_state.workers)
            self.assertTrue(
                self.hub_state.workers[b_w]["stopped"],
                "in-flight spawn racing with stop(kill=False) must NOT leave an orphan running worker!",
            )
            self.assertEqual(self.store.get_swarm(slug_r)["members"]["builder"]["state"], "stopped")
        finally:
            self.hub_state.spawn_delay_sec = 0.0

        # (b) Drain timeout: spawn takes 0.35s, drain timeout is 0.08s -> MUST return 502 (NEVER 200 on 404)!
        prev_drain = self.bridge.close_drain_timeout
        self.hub_state.spawn_delay_sec = 0.35
        self.bridge.close_drain_timeout = 0.08
        try:
            self._req(
                "POST",
                f"/api/managed/swarms/{slug_r}/members/verifier/wake",
                body={"sync": False},
                headers={"X-Swarm-Token": self.api_token},
            )
            time.sleep(0.04)
            st_stop_to, stop_to = self._req(
                "POST",
                f"/api/managed/swarms/{slug_r}/members/verifier/stop",
                body={"kill": False},
                headers={"X-Swarm-Token": self.api_token},
            )
            self.assertEqual(st_stop_to, 502, stop_to)
            self.assertTrue(stop_to.get("drain_timed_out"))
            self.assertTrue(stop_to.get("retryable"))
            # Wait for delayed spawn to finish -> compensation stop MUST stop verifier automatically!
            self.assertTrue(self.bridge.wake_engine.wait_idle(timeout=5.0))
            self.assertIn(v_w, self.hub_state.workers)
            self.assertTrue(
                self.hub_state.workers[v_w]["stopped"],
                "delayed spawn after timed-out stop must still self-compensate and stop!",
            )
        finally:
            self.hub_state.spawn_delay_sec = 0.0
            self.bridge.close_drain_timeout = prev_drain

        # Retry stop now succeeds cleanly (200)
        st_stop_retry, _ = self._req(
            "POST",
            f"/api/managed/swarms/{slug_r}/members/verifier/stop",
            body={"kill": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_stop_retry, 200)

        # ------------------------------------------------------------------
        # 3. 30x Redirect `Location` sanitization: NEVER leak userinfo/query/fragment
        # ------------------------------------------------------------------
        secret_loc = "https://alice:SUPERPASS99@evil.example:8443/steal/path?token=SECRETQUERY42#fragSecret"

        class SecretRedirHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: Any) -> None:
                pass

            def _redir(self) -> None:
                self.send_response(302)
                self.send_header("Location", secret_loc)
                self.end_headers()

            def do_GET(self) -> None:
                self._redir()

            def do_POST(self) -> None:
                self._redir()

        sredir_port = pick_free_loopback_port()
        sredir_srv = ThreadingHTTPServer(("127.0.0.1", sredir_port), SecretRedirHandler)
        threading.Thread(target=sredir_srv.serve_forever, daemon=True).start()
        try:
            # (a) prompts.py remote bootstrap stderr
            with tempfile.TemporaryDirectory(prefix="redir-sanitize-") as rdir:
                rc = Path(rdir)
                (rc / "node.json").write_text(
                    json.dumps({"hub": f"http://127.0.0.1:{sredir_port}", "token": "t", "ui_token": "u"}),
                    encoding="utf-8",
                )
                res_b = subprocess.run(
                    ["bash", "-c", build_remote_bootstrap_cmd()],
                    env={"PATH": os.environ.get("PATH", ""), "HOME": rdir, "COLLIE_DIR": rdir},
                    capture_output=True,
                    text=True,
                    timeout=15,
                )
                self.assertNotEqual(res_b.returncode, 0)
                self.assertIn("https://evil.example:8443/steal/path", res_b.stderr)
                for leak in ("SUPERPASS99", "SECRETQUERY42", "fragSecret", "?token="):
                    self.assertNotIn(leak, res_b.stderr)

            # (b) swarm_ctl.py error + location dict fields
            st_sc, data_sc = swarm_ctl.api_call(
                "GET",
                "/api/managed/templates",
                base_url=f"http://127.0.0.1:{sredir_port}",
                token="tok",
            )
            self.assertEqual(st_sc, 302)
            self.assertEqual(data_sc.get("location"), "https://evil.example:8443/steal/path")
            sc_dump = json.dumps(data_sc)
            for leak in ("SUPERPASS99", "SECRETQUERY42", "fragSecret", "?token="):
                self.assertNotIn(leak, sc_dump)

            # (c) hub_client.py HubAPIError message
            hc = CollieHubClient(hub_url=f"http://127.0.0.1:{sredir_port}", hub_token="tok", retry_delays=())
            with self.assertRaises(HubAPIError) as ctx_h:
                hc.get_worker("any-w")
            err_h = str(ctx_h.exception)
            self.assertIn("https://evil.example:8443/steal/path", err_h)
            for leak in ("SUPERPASS99", "SECRETQUERY42", "fragSecret", "?token="):
                self.assertNotIn(leak, err_h)
        finally:
            sredir_srv.shutdown()
            sredir_srv.server_close()

        # ------------------------------------------------------------------
        # 4. Same-name member delete-and-recreate CAS guard (`member_uid`)
        #    Even if recreated member reaches identical `state_rev` and `state`,
        #    stale Hub sync snapshot from the previous instance MUST be rejected!
        # ------------------------------------------------------------------
        st_u, sw_u = self._req(
            "POST",
            "/api/managed/swarms",
            body={
                "title": "UID CAS Swarm",
                "members": [
                    {"name": "coordinator", "role": "coordinator", "auto_start": False},
                    {"name": "builder", "role": "worker", "auto_start": True},
                ],
                "auto_start": True,
                "sync": True,
            },
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_u, 201, sw_u)
        slug_u = sw_u["slug"]
        old_snap = self.store.get_swarm(slug_u)
        old_uid = old_snap["members"]["builder"]["member_uid"]
        self.assertTrue(old_uid)
        # Put old builder at state="waiting" (e.g. rev=3), while Hub still reports "working"
        self.store.update_member(slug_u, "builder", {"state": "waiting", "wake_mode": "mentions"})
        old_rev = int(self.store.get_swarm(slug_u)["members"]["builder"]["state_rev"])

        self.hub_state.worker_delay_sec = 0.35
        try:
            sync_th = threading.Thread(
                target=self.bridge.wake_engine.sync_swarm_states,
                args=(slug_u,),
                kwargs={"min_interval_sec": 0.0},
            )
            sync_th.start()
            time.sleep(0.08)

            # Mid-sync: delete (kill) `builder`, recreate same-name `builder` (brand new `member_uid`!),
            # and even advance the recreated member to the EXACT same `state` & `state_rev`!
            st_del, _ = self._req(
                "DELETE",
                f"/api/managed/swarms/{slug_u}/members/builder",
                headers={"X-Swarm-Token": self.api_token},
            )
            self.assertEqual(st_del, 200)
            st_readd, readded = self._req(
                "POST",
                f"/api/managed/swarms/{slug_u}/members",
                body={"name": "builder", "role": "worker", "auto_start": False},
                headers={"X-Swarm-Token": self.api_token},
            )
            self.assertEqual(st_readd, 201, readded)
            new_uid = readded["member"]["member_uid"]
            self.assertTrue(new_uid)
            self.assertNotEqual(old_uid, new_uid)
            # Deliberately align state & state_rev with old instance to prove ONLY member_uid blocks the stale write!
            while int(self.store.get_swarm(slug_u)["members"]["builder"].get("state_rev") or 0) < old_rev:
                self.store.update_member(slug_u, "builder", {"state": "waiting", "wake_mode": "mentions"})
            self.assertEqual(int(self.store.get_swarm(slug_u)["members"]["builder"]["state_rev"]), old_rev)

            sync_th.join(timeout=5.0)
            post_u = self.store.get_swarm(slug_u)["members"]["builder"]
            self.assertEqual(post_u["member_uid"], new_uid)
            self.assertEqual(
                post_u["state"],
                "waiting",
                "stale Hub sync for deleted member MUST NOT overwrite recreated same-name member!",
            )
        finally:
            self.hub_state.worker_delay_sec = 0.0

    def test_20_lost_spawn_retry400_and_unsupported_scheme_redirect_sanitization(self) -> None:
        # ------------------------------------------------------------------
        # 1. Lost initial spawn response + second retry HTTP 400 MUST keep
        #    `spawn_attempted=True` so close/stop still cleans up our worker!
        # ------------------------------------------------------------------
        st_c, created = self._req(
            "POST",
            "/api/managed/swarms",
            body={"title": "Lost Then 400", "template": "coord-dev-verify", "auto_start": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_c, 201, created)
        slug = created["slug"]
        b_w = created["members"]["builder"]["collie_worker"]

        # First wake: Hub starts worker, then drops HTTP response -> spawned=False, spawn_attempted=True
        self.hub_state.spawn_drop_response.add(b_w)
        try:
            st_w1, w1 = self._req(
                "POST",
                f"/api/managed/swarms/{slug}/members/builder/wake",
                body={"sync": True},
                headers={"X-Swarm-Token": self.api_token},
            )
            self.assertEqual(st_w1, 200)
            self.assertFalse(w1["wake"]["ok"])
        finally:
            self.hub_state.spawn_drop_response.discard(b_w)

        self.assertIn(b_w, self.hub_state.workers)
        self.assertFalse(self.hub_state.workers[b_w]["stopped"])
        self.assertTrue(self.store.get_swarm(slug)["members"]["builder"]["spawn_attempted"])

        # Second wake retry: Hub returns 400 (e.g. duplicate/already-started) -> MUST NOT clear spawn_attempted!
        with self.hub_state.lock:
            self.hub_state.spawn_faults[b_w] = [400]
        try:
            st_w2, w2 = self._req(
                "POST",
                f"/api/managed/swarms/{slug}/members/builder/wake",
                body={"sync": True},
                headers={"X-Swarm-Token": self.api_token},
            )
            self.assertEqual(st_w2, 200)
            self.assertFalse(w2["wake"]["ok"])
            self.assertFalse(w2["wake"].get("spawn_rejected"))
        finally:
            self.hub_state.spawn_faults.pop(b_w, None)

        snap2 = self.store.get_swarm(slug)
        self.assertTrue(
            snap2["members"]["builder"]["spawn_attempted"],
            "retry 400 after prior lost spawn response MUST preserve spawn_attempted=True!",
        )

        # Close MUST still stop the real Hub worker cleanly!
        st_cl, cl = self._req(
            "POST",
            f"/api/managed/swarms/{slug}/close",
            body={"stop_agents": True, "post_anchor": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_cl, 200, cl)
        self.assertIn("builder", cl["stopped_agents"])
        self.assertTrue(self.hub_state.workers[b_w]["stopped"])

        # ------------------------------------------------------------------
        # 2. Unsupported-scheme 30x redirects (`ftp://`, `gopher://`, `file://`)
        #    MUST NOT leak userinfo/query/fragment to stderr or stdout!
        # ------------------------------------------------------------------
        cur_loc = {"val": ""}

        class SchemeRedirHandler(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: Any) -> None:
                pass

            def do_GET(self) -> None:
                self.send_response(302)
                self.send_header("Location", cur_loc["val"])
                self.end_headers()

            def do_POST(self) -> None:
                self.send_response(307)
                self.send_header("Location", cur_loc["val"])
                self.end_headers()

        port = pick_free_loopback_port()
        srv = ThreadingHTTPServer(("127.0.0.1", port), SchemeRedirHandler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            cases = [
                ("ftp://u:FTPPASS99@evil.example:21/pub/file?token=SECRETFTP#fragF", ("FTPPASS99", "SECRETFTP", "fragF", "?token=")),
                ("gopher://u:GOPHERPASS99@evil.example:70/1/x?token=SECRETGOPHER#fragG", ("GOPHERPASS99", "SECRETGOPHER", "fragG", "?token=")),
                ("file:///etc/shadow?token=SECRETFILE#fragS", ("SECRETFILE", "fragS", "?token=")),
            ]
            with tempfile.TemporaryDirectory(prefix="scheme-redir-") as rdir:
                rc = Path(rdir)
                (rc / "node.json").write_text(
                    json.dumps({"hub": f"http://127.0.0.1:{port}", "token": "t", "ui_token": "u"}),
                    encoding="utf-8",
                )
                for loc_url, forbidden in cases:
                    cur_loc["val"] = loc_url
                    res = subprocess.run(
                        ["bash", "-c", build_remote_bootstrap_cmd()],
                        env={"PATH": os.environ.get("PATH", ""), "HOME": rdir, "COLLIE_DIR": rdir},
                        capture_output=True,
                        text=True,
                        timeout=15,
                    )
                    self.assertNotEqual(res.returncode, 0, loc_url)
                    combined = res.stdout + "\n" + res.stderr
                    self.assertIn("refusing HTTP 302 redirect", combined, loc_url)
                    for leak in forbidden:
                        self.assertNotIn(leak, combined, f"leaked {leak!r} for {loc_url}: {combined}")
        finally:
            srv.shutdown()
            srv.server_close()

    def test_21_pr17_review_all_nine_blockers_and_minor_fixes(self) -> None:
        from unittest import mock
        from discovery import discover_swarms, is_valid_conv_id  # noqa: E402
        from projection import default_projection_root, ensure_safe_projection_root, project_collie_topics  # noqa: E402

        # ------------------------------------------------------------------
        # 1. Multi-user projection dir isolation & fail-closed verification
        # ------------------------------------------------------------------
        with mock.patch.dict(os.environ, {"COLLIE_DIR": "/tmp/custom-collie-home"}, clear=False):
            os.environ.pop("AGY_SWARM_PROJECTION_DIR", None)
            os.environ.pop("COLLIE_HOME", None)
            self.assertEqual(
                default_projection_root(),
                Path("/tmp/custom-collie-home/agy-swarm-viewer/projections"),
            )

        with tempfile.TemporaryDirectory(prefix="proj-sec-") as ptmp:
            pt = Path(ptmp)
            safe_dir = pt / "safe-proj"
            out_dir = ensure_safe_projection_root(safe_dir)
            self.assertEqual(out_dir, safe_dir)
            self.assertEqual(os.lstat(safe_dir).st_mode & 0o777, 0o700)

            # Symlinked projection root -> fail-closed PermissionError
            target_dir = pt / "attacker-target"
            target_dir.mkdir(mode=0o777)
            sym_root = pt / "sym-proj"
            sym_root.symlink_to(target_dir)
            with self.assertRaises(PermissionError):
                ensure_safe_projection_root(sym_root)

            # Different UID owner -> fail-closed PermissionError
            other_dir = pt / "other-uid-proj"
            other_dir.mkdir(mode=0o700)
            real_lstat = os.lstat(other_dir)
            fake_lstat = os.stat_result(
                (real_lstat.st_mode, real_lstat.st_ino, real_lstat.st_dev, real_lstat.st_nlink,
                 real_lstat.st_uid + 1, real_lstat.st_gid, real_lstat.st_size,
                 real_lstat.st_atime, real_lstat.st_mtime, real_lstat.st_ctime)
            )
            with mock.patch("projection.os.lstat", return_value=fake_lstat):
                with self.assertRaises(PermissionError):
                    ensure_safe_projection_root(other_dir)

            # chmod failure must NOT be swallowed
            with mock.patch("projection.os.chmod", side_effect=PermissionError("chmod denied")):
                with self.assertRaises(PermissionError):
                    ensure_safe_projection_root(other_dir)

            # discover_swarms fails closed on symlinked projection_root (0 projected topics, no writes)
            disc_sym = discover_swarms(
                app_data_dirs=[],
                herd_db_path=self.collie_dir / "herd.db",
                projection_root=sym_root,
                enable_collie_projection=True,
                managed_store=None,
            )
            self.assertEqual(disc_sym["projection_count"], 0)
            self.assertFalse((target_dir / "brain").exists())

        # ------------------------------------------------------------------
        # 2. Coordinator cannot spoof collie-router on /wake or bypass loop breaker on add
        # ------------------------------------------------------------------
        st_c, created = self._req(
            "POST",
            "/api/managed/swarms",
            body={"title": "Coord Auth Limits", "template": "coord-dev-verify", "auto_start": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_c, 201, created)
        slug = created["slug"]
        coord_uid = created["members"]["coordinator"]["member_uid"]
        coord_tok = derive_member_token(self.api_token, slug, "coordinator", coord_uid)

        # Coordinator calling /wake directly MUST be rejected (403)
        st_cw, cw_data = self._req(
            "POST",
            f"/api/managed/swarms/{slug}/members/builder/wake",
            body={"text": "spoof attempt", "sync": True},
            headers={"X-Swarm-Member-Token": coord_tok},
        )
        self.assertEqual(st_cw, 403, cw_data)

        # Coordinator adding members with auto_start=True goes through auto-wake rate limiter!
        prev_max = self.bridge.wake_engine.max_auto_wakes_per_window
        self.bridge.wake_engine.max_auto_wakes_per_window = 2
        try:
            res_add_reasons: List[str] = []
            for idx in range(3):
                st_a, added = self._req(
                    "POST",
                    f"/api/managed/swarms/{slug}/members",
                    body={"name": f"sub-{idx}", "role": "worker", "auto_start": True, "sync": True},
                    headers={"X-Swarm-Member-Token": coord_tok},
                )
                self.assertEqual(st_a, 201, added)
                res_add_reasons.append(str((added.get("startup") or {}).get("reason") or "ok"))
            self.assertEqual(res_add_reasons[2], "loop_guard", f"expected coordinator add rate limit: {res_add_reasons}")
        finally:
            self.bridge.wake_engine.max_auto_wakes_per_window = prev_max

        # ------------------------------------------------------------------
        # 3. Member token bound to member_uid, revoked on kill/recreate, killed is terminal
        # ------------------------------------------------------------------
        builder_uid_1 = created["members"]["builder"]["member_uid"]
        builder_tok_1 = derive_member_token(self.api_token, slug, "builder", builder_uid_1)
        # Legacy 4-part token (missing member_uid) MUST be rejected
        legacy_4part = f"swm.{slug}.builder.deadbeefdeadbeefdeadbeefdeadbeef"
        st_leg, _ = self._req(
            "POST",
            f"/api/managed/swarms/{slug}/board",
            body={"agent": "builder", "text": "legacy", "trigger_wake": False},
            headers={"X-Swarm-Member-Token": legacy_4part},
        )
        self.assertEqual(st_leg, 401)

        # Valid live builder token works before kill
        st_ok, _ = self._req(
            "POST",
            f"/api/managed/swarms/{slug}/board",
            body={"agent": "builder", "text": "alive post", "trigger_wake": False},
            headers={"X-Swarm-Member-Token": builder_tok_1},
        )
        self.assertEqual(st_ok, 201)

        # Kill builder -> old token immediately rejected on write (401) AND read (403 when procfs unavailable)!
        st_kill, _ = self._req(
            "DELETE",
            f"/api/managed/swarms/{slug}/members/builder",
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_kill, 200)
        st_dead_post, _ = self._req(
            "POST",
            f"/api/managed/swarms/{slug}/board",
            body={"agent": "builder", "text": "ghost post", "trigger_wake": False},
            headers={"X-Swarm-Member-Token": builder_tok_1},
        )
        self.assertEqual(st_dead_post, 401)

        # Direct store.append_message also blocks killed sender under lock!
        with self.assertRaises(PermissionError):
            self.store.append_message(slug, agent="builder", text="direct killed post")

        # Normal stop (kill=False) on already-killed member MUST preserve killed=True (terminal state)!
        st_st_killed, st_killed_data = self._req(
            "POST",
            f"/api/managed/swarms/{slug}/members/builder/stop",
            body={"kill": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_st_killed, 200, st_killed_data)
        self.assertTrue(st_killed_data["killed"])
        self.assertEqual(st_killed_data["state"], "killed")
        self.assertTrue(self.store.get_swarm(slug)["members"]["builder"]["killed"])

        # Recreate builder -> brand new member_uid; old token STILL rejected, new token works!
        st_re, re_data = self._req(
            "POST",
            f"/api/managed/swarms/{slug}/members",
            body={"name": "builder", "role": "worker", "auto_start": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_re, 201, re_data)
        builder_uid_2 = re_data["member"]["member_uid"]
        self.assertNotEqual(builder_uid_1, builder_uid_2)
        builder_tok_2 = derive_member_token(self.api_token, slug, "builder", builder_uid_2)
        st_old_after_re, _ = self._req(
            "POST",
            f"/api/managed/swarms/{slug}/board",
            body={"agent": "builder", "text": "replayed old token", "trigger_wake": False},
            headers={"X-Swarm-Member-Token": builder_tok_1},
        )
        self.assertEqual(st_old_after_re, 401)
        st_new_ok, _ = self._req(
            "POST",
            f"/api/managed/swarms/{slug}/board",
            body={"agent": "builder", "text": "fresh instance post", "trigger_wake": False},
            headers={"X-Swarm-Member-Token": builder_tok_2},
        )
        self.assertEqual(st_new_ok, 201)

        # UID-scoped local token file written by wake_engine
        tfile = self.bridge.wake_engine._ensure_local_member_token_file(slug, "builder", builder_uid_2)
        self.assertTrue(tfile.endswith(f"builder.{builder_uid_2}.token"), tfile)

        # ------------------------------------------------------------------
        # 4. Narrator fallback view.json containment (`is_valid_conv_id` + realpath)
        # ------------------------------------------------------------------
        self.assertFalse(is_valid_conv_id("../../escape"))
        with tempfile.TemporaryDirectory(prefix="narrator-esc-") as ntmp:
            np = Path(ntmp)
            outside = np / "outside"
            (outside / "swarm_view").mkdir(parents=True)
            (outside / "swarm_view" / "view.json").write_text(
                json.dumps({"goal": {"title": "LEAKED OUTSIDE VIEW"}}),
                encoding="utf-8",
            )
            app_dir = np / "antigravity-cli"
            brain = app_dir / "brain"
            sw_dir = brain / "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" / ".system_generated" / "swarm"
            sw_dir.mkdir(parents=True)
            (sw_dir / "members.json").write_text(
                json.dumps({
                    "title": "Traversal Test",
                    "members": {
                        "coordinator": {"conversation_id": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", "role": "coordinator"},
                        "narrator": {"conversation_id": "../../outside", "role": "narrator"},
                    },
                }),
                encoding="utf-8",
            )
            # Also test symlinked valid-looking conv dir pointing outside brain
            sw2_dir = brain / "bbbbbbbb-cccc-dddd-eeee-ffffffffffff" / ".system_generated" / "swarm"
            sw2_dir.mkdir(parents=True)
            (brain / "cccccccc-dddd-eeee-ffff-111111111111").symlink_to(outside)
            (sw2_dir / "members.json").write_text(
                json.dumps({
                    "title": "Symlink Narrator Test",
                    "members": {
                        "coordinator": {"conversation_id": "bbbbbbbb-cccc-dddd-eeee-ffffffffffff", "role": "coordinator"},
                        "narrator": {"conversation_id": "cccccccc-dddd-eeee-ffff-111111111111", "role": "narrator"},
                    },
                }),
                encoding="utf-8",
            )
            disc_n = discover_swarms(
                app_data_dirs=[app_dir],
                herd_db_path=np / "missing.db",
                enable_collie_projection=False,
                managed_store=None,
            )
            for item in disc_n["swarms"]:
                self.assertFalse(item["has_view"], f"narrator escape leaked view.json: {item}")
                self.assertNotEqual(item["title"], "LEAKED OUTSIDE VIEW")

        # ------------------------------------------------------------------
        # 5a. Remote bootstrap 401 auto-refresh retry once via /api/node/local-session
        # ------------------------------------------------------------------
        ex_before = self.hub_state.local_session_exchanges
        with tempfile.TemporaryDirectory(prefix="boot-401-refresh-") as bdir:
            bc = Path(bdir)
            (bc / "node.json").write_text(
                json.dumps({
                    "hub": f"http://127.0.0.1:{self.hub_port}",
                    "token": "mock-node-linux-token",
                    "ui_token": "stale-expired-ui-token",
                }),
                encoding="utf-8",
            )
            r_boot = subprocess.run(
                ["bash", "-c", build_remote_bootstrap_cmd()],
                env={"PATH": os.environ.get("PATH", ""), "HOME": bdir, "COLLIE_DIR": bdir},
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(r_boot.returncode, 0, r_boot.stdout + r_boot.stderr)
            self.assertTrue((bc / "agy-swarm-viewer" / "swarm_ctl.py").is_file())
            self.assertEqual(self.hub_state.local_session_exchanges, ex_before + 1)

        # ------------------------------------------------------------------
        # 5b. macOS keep-alive connection-level `lsof` cache (and fail-closed uncached + PID invalidation)
        # ------------------------------------------------------------------
        lsof_calls = {"count": 0, "fail_first": True}
        my_uid = os.getuid()
        prev_trusted = self.bridge.trusted_proxy_pids

        def _fake_lsof(cmd: List[str], **_kwargs: Any) -> Any:
            lsof_calls["count"] += 1
            if lsof_calls["fail_first"]:
                lsof_calls["fail_first"] = False
                return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="transient lsof error")
            cport = cmd[2].split(":")[-1]
            out = f"p{os.getpid()}\nu{my_uid}\nn127.0.0.1:{cport}->127.0.0.1:{self.bridge_port}\n"
            return subprocess.CompletedProcess(cmd, 0, stdout=out, stderr="")

        self.bridge.trusted_proxy_pids = {os.getpid()}
        try:
            with mock.patch.object(sys, "platform", "darwin"), mock.patch("server.subprocess.run", side_effect=_fake_lsof):
                ka = http.client.HTTPConnection("127.0.0.1", self.bridge_port, timeout=5.0)
                try:
                    # Req 1: lsof fails -> 403 fail-closed AND NOT cached!
                    ka.request("GET", "/api/health")
                    r1 = ka.getresponse()
                    r1.read()
                    self.assertEqual(r1.status, 403)
                    self.assertEqual(lsof_calls["count"], 1)

                    # Req 2, 3, 4 on SAME keep-alive socket: lsof succeeds on Req 2 and is cached for Req 3 & 4!
                    for _ in range(3):
                        ka.request("GET", "/api/health")
                        rk = ka.getresponse()
                        rk.read()
                        self.assertEqual(rk.status, 200)
                    self.assertEqual(lsof_calls["count"], 2, "keep-alive requests must reuse cached lsof identity!")

                    # Hub PID changes -> invalidates cache and re-runs lsof!
                    self.bridge.trusted_proxy_pids = {os.getpid() + 1}
                    ka.request("GET", "/api/health")
                    r5 = ka.getresponse()
                    r5.read()
                    self.assertEqual(r5.status, 200)
                    self.assertEqual(lsof_calls["count"], 3, "Hub PID change must invalidate peer cache!")
                finally:
                    ka.close()
        finally:
            self.bridge.trusted_proxy_pids = prev_trusted

        # ------------------------------------------------------------------
        # 5c. Sidecar Popen strips AGY_SWARM_API_TOKEN from child env
        # ------------------------------------------------------------------
        captured_env: Dict[str, str] = {}

        class _FakeProc:
            pid = 999999
            def poll(self) -> None:
                return None
            def terminate(self) -> None:
                pass
            def wait(self, timeout: float = 1.0) -> int:
                return 0

        def _fake_popen(_cmd: Any, **kwargs: Any) -> _FakeProc:
            captured_env.update(kwargs.get("env") or {})
            return _FakeProc()

        up_test = UpstreamSwarmBoard(
            swarm_board_dir=find_swarm_board_dir(),
            sidecar_loader=find_sidecar_sdk_loader(),
            node_bin=find_node_bin(),
        )
        with mock.patch.dict(os.environ, {"AGY_SWARM_API_TOKEN": "super-secret-admin-env-token"}, clear=False), \
             mock.patch("server.subprocess.Popen", side_effect=_fake_popen), \
             mock.patch.object(UpstreamSwarmBoard, "_probe_ready", return_value=True):
            up_test.start(wait_timeout=1.0)
        self.assertNotIn("AGY_SWARM_API_TOKEN", captured_env)
        self.assertIn("AGY_SWARM_SIDECAR_TOKEN", captured_env)
        self.assertNotEqual(captured_env["AGY_SWARM_SIDECAR_TOKEN"], "super-secret-admin-env-token")

        # ------------------------------------------------------------------
        # 6 (Minor). plugin.json carries author, license, permissions.network
        # ------------------------------------------------------------------
        mf = json.loads((PLUGIN_DIR / "plugin.json").read_text(encoding="utf-8"))
        self.assertEqual(mf.get("author"), "DzAvril")
        self.assertEqual(mf.get("license"), "MIT")
        self.assertEqual((mf.get("permissions") or {}).get("network"), ["127.0.0.1"])

        # ------------------------------------------------------------------
        # 7 (Minor). SSE endpoint returns Connection: close
        # ------------------------------------------------------------------
        sse_conn = http.client.HTTPConnection("127.0.0.1", self.bridge_port, timeout=5.0)
        try:
            sse_conn.request("GET", "/api/events")
            sse_resp = sse_conn.getresponse()
            self.assertEqual(sse_resp.status, 200)
            self.assertEqual((sse_resp.getheader("Connection") or "").lower(), "close")
        finally:
            sse_conn.close()

    def test_22_close_router_wake_closed_loop_idempotency_and_fault_tolerance(self) -> None:
        """Verify terminal Router wake hook on Swarm close:
        1. Normal archive wakes Collie Hub POST /hooks/agy-swarm-viewer exactly once with slug/title/topic/summary/read hint/URL.
        2. Empty close summary falls back to latest coordinator `[done]` board post (truncated safely).
        3. Repeated close on archived swarm is idempotent and never wakes Router again.
        4. `notify_router=false` (HTTP & CLI `--no-notify-router`) archives silently without waking Router.
        5. Hub 503 / unreachable errors never block archival or agent cleanup and are surfaced in `router_wake`.
        6. `CollieHubClient.post_router_wake_hook` validates source & text and sanitizes header values.
        """
        from urllib.parse import unquote as _unquote

        # ------------------------------------------------------------------
        # 1. Normal archive with explicit summary -> wakes Router exactly once
        # ------------------------------------------------------------------
        st_c1, c1 = self._req(
            "POST",
            "/api/managed/swarms",
            body={
                "title": "文章最佳实践调研",
                "topic": "Collie蜂群协作",
                "goal": "调研并沉淀最佳实践",
                "template": "coord-dev-verify",
                "auto_start": False,
                "post_anchor": False,
            },
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_c1, 201, c1)
        slug1 = c1["slug"]

        hooks_before = len([e for e in self.hub_state.events if e["op"] == "hook"])
        st_cl1, cl1 = self._req(
            "POST",
            f"/api/managed/swarms/{slug1}/close",
            body={"summary": "5 篇最佳实践全部调研完毕，结论已写入 docs/best-practices.md", "stop_agents": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_cl1, 200, cl1)
        self.assertTrue(cl1["ok"])
        self.assertFalse(cl1["already_archived"])
        self.assertEqual(cl1["meta"]["status"], "archived")
        rw1 = cl1["router_wake"]
        self.assertTrue(rw1["ok"], rw1)
        self.assertTrue(rw1["dispatched"], rw1)
        self.assertEqual(rw1["hook_path"], "/hooks/agy-swarm-viewer")
        self.assertEqual(rw1["topic"], "Collie蜂群协作")
        self.assertEqual(rw1["summary_source"], "close_summary")
        self.assertTrue(str(rw1.get("trigger") or "").startswith("t"), rw1)
        self.assertEqual(cl1["meta"].get("close_wake_trigger_id"), rw1["trigger"])

        hooks_after1 = [e for e in self.hub_state.events if e["op"] == "hook"]
        self.assertEqual(len(hooks_after1), hooks_before + 1)
        hk1 = hooks_after1[-1]
        self.assertEqual(hk1["source"], "agy-swarm-viewer")
        self.assertEqual(hk1["thread"], "chat:main")
        self.assertEqual(hk1["from"], "agy-swarm-viewer")
        self.assertEqual(hk1["topic"], "Collie蜂群协作")
        self.assertEqual(_unquote(hk1["topic_header"]), "Collie蜂群协作")
        self.assertTrue(hk1["idempotency_key"].startswith(f"agy-swarm-viewer:closed:{slug1}:"))
        self.assertIn(slug1, hk1["text"])
        self.assertIn("文章最佳实践调研", hk1["text"])
        self.assertIn("Collie蜂群协作", hk1["text"])
        self.assertIn("5 篇最佳实践全部调研完毕", hk1["text"])
        self.assertIn(f"swarm_ctl.py --swarm {slug1} read", hk1["text"])
        expected_url1 = f"{self.hub_state.hook_base_url}/plugins/agy-swarm-viewer/?swarm={slug1}"
        self.assertIn(expected_url1, hk1["text"])
        self.assertEqual(hk1["meta"]["slug"], slug1)
        self.assertEqual(hk1["meta"]["topic"], "Collie蜂群协作")
        self.assertEqual(hk1["meta"]["url"], expected_url1)

        # ------------------------------------------------------------------
        # 2. Idempotent repeat close on already-archived swarm -> ZERO new wakes
        # ------------------------------------------------------------------
        st_cl1_dup, cl1_dup = self._req(
            "POST",
            f"/api/managed/swarms/{slug1}/close",
            body={"summary": "重复关闭不应再唤醒", "stop_agents": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_cl1_dup, 200, cl1_dup)
        self.assertTrue(cl1_dup["already_archived"])
        self.assertTrue(cl1_dup["router_wake"]["skipped"])
        self.assertFalse(cl1_dup["router_wake"]["dispatched"])
        self.assertEqual(cl1_dup["router_wake"]["reason"], "already_archived")
        self.assertEqual(len([e for e in self.hub_state.events if e["op"] == "hook"]), len(hooks_after1))

        # ------------------------------------------------------------------
        # 3. Empty close summary falls back to latest coordinator `[done]` post & truncates
        # ------------------------------------------------------------------
        st_c2, c2 = self._req(
            "POST",
            "/api/managed/swarms",
            body={
                "title": "长报告自动摘要回退",
                "topic": "调研话题",
                "goal": "验证空 summary 回退最新 [done] 帖并截断",
                "template": "coord-dev-verify",
                "auto_start": False,
                "post_anchor": False,
            },
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_c2, 201, c2)
        slug2 = c2["slug"]
        # Worker posts an earlier [done], then coordinator posts a long [done] -> coordinator wins & truncates
        st_p1, p1 = self._req(
            "POST",
            f"/api/managed/swarms/{slug2}/board",
            body={"agent": "builder", "text": "[done] worker 局部完成", "trigger_wake": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_p1, 201, p1)
        long_conclusion = "核心发现：" + ("A" * 800) + "TAIL_SHOULD_BE_CLIPPED"
        st_p2, p2 = self._req(
            "POST",
            f"/api/managed/swarms/{slug2}/board",
            body={"agent": "coordinator", "text": f"[done] {long_conclusion}", "trigger_wake": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_p2, 201, p2)

        st_cl2, cl2 = self._req(
            "POST",
            f"/api/managed/swarms/{slug2}/close",
            body={"summary": "", "stop_agents": False, "post_anchor": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_cl2, 200, cl2)
        self.assertTrue(cl2["router_wake"]["ok"], cl2["router_wake"])
        self.assertTrue(cl2["router_wake"]["dispatched"], cl2["router_wake"])
        self.assertEqual(cl2["router_wake"]["summary_source"], "board_done_post")
        hk2 = [e for e in self.hub_state.events if e["op"] == "hook"][-1]
        self.assertEqual(hk2["meta"]["summary_source"], "board_done_post")
        self.assertTrue(hk2["meta"]["summary"].startswith("核心发现："))
        self.assertTrue(hk2["meta"]["summary"].endswith("…"))
        self.assertLessEqual(len(hk2["meta"]["summary"]), 600)
        self.assertNotIn("TAIL_SHOULD_BE_CLIPPED", hk2["meta"]["summary"])
        self.assertNotIn("[archived]", hk2["meta"]["summary"])

        # ------------------------------------------------------------------
        # 4. `notify_router: false` (HTTP & CLI `--no-notify-router`) -> silent archive
        # ------------------------------------------------------------------
        hooks_before_silent = len([e for e in self.hub_state.events if e["op"] == "hook"])
        st_c3, c3 = self._req(
            "POST",
            "/api/managed/swarms",
            body={"title": "静默归档HTTP", "topic": "Collie蜂群协作", "auto_start": False, "post_anchor": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_c3, 201, c3)
        st_cl3, cl3 = self._req(
            "POST",
            f"/api/managed/swarms/{c3['slug']}/close",
            body={"summary": "无需唤醒", "notify_router": False, "stop_agents": False, "post_anchor": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_cl3, 200, cl3)
        self.assertEqual(cl3["meta"]["status"], "archived")
        self.assertTrue(cl3["router_wake"]["skipped"])
        self.assertFalse(cl3["router_wake"]["dispatched"])
        self.assertEqual(cl3["router_wake"]["reason"], "notify_router_false")
        self.assertEqual(len([e for e in self.hub_state.events if e["op"] == "hook"]), hooks_before_silent)

        st_c4, c4 = self._req(
            "POST",
            "/api/managed/swarms",
            body={"title": "静默归档CLI", "topic": "Collie蜂群协作", "auto_start": False, "post_anchor": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_c4, 201, c4)
        r_silent = self._run_ctl(
            ["--json", "close", "--summary", "CLI 静默关闭", "--no-notify-router"],
            slug=c4["slug"],
            member="coordinator",
        )
        self.assertEqual(r_silent.returncode, 0, r_silent.stderr)
        cl4 = json.loads(r_silent.stdout)
        self.assertEqual(cl4["meta"]["status"], "archived")
        self.assertTrue(cl4["router_wake"]["skipped"])
        self.assertEqual(cl4["router_wake"]["reason"], "notify_router_false")
        self.assertEqual(len([e for e in self.hub_state.events if e["op"] == "hook"]), hooks_before_silent)

        # ------------------------------------------------------------------
        # 5. Non-blocking fault tolerance: Hub HTTP 503 & unreachable socket
        # ------------------------------------------------------------------
        st_c5, c5 = self._req(
            "POST",
            "/api/managed/swarms",
            body={"title": "唤醒503容错", "topic": "Collie蜂群协作", "auto_start": True, "post_anchor": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_c5, 201, c5)
        self.bridge.wake_engine.wait_idle(timeout=5.0)
        slug5 = c5["slug"]
        coord_worker5 = c5["members"]["coordinator"]["collie_worker"]

        self.hub_state.hook_faults.append(503)
        st_cl5, cl5 = self._req(
            "POST",
            f"/api/managed/swarms/{slug5}/close",
            body={"summary": "503 容错归档", "stop_agents": True, "post_anchor": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_cl5, 200, cl5)
        self.assertTrue(cl5["ok"])
        self.assertEqual(cl5["meta"]["status"], "archived")
        self.assertIn("coordinator", cl5["stopped_agents"])
        self.assertTrue(self.hub_state.workers[coord_worker5]["stopped"])
        self.assertFalse(cl5["router_wake"]["ok"])
        self.assertFalse(cl5["router_wake"]["dispatched"])
        self.assertEqual(cl5["router_wake"]["status"], 503)
        self.assertIn("503", cl5["router_wake"]["error"])

        # Unreachable Hub (connection error) during router wake still archives cleanly
        st_c6, c6 = self._req(
            "POST",
            "/api/managed/swarms",
            body={"title": "唤醒断网容错", "topic": "Collie蜂群协作", "auto_start": False, "post_anchor": False},
            headers={"X-Swarm-Token": self.api_token},
        )
        self.assertEqual(st_c6, 201, c6)
        dead_port = pick_free_loopback_port()
        orig_hub_url = self.bridge.hub_client.hub_url_override
        try:
            self.bridge.hub_client.hub_url_override = f"http://127.0.0.1:{dead_port}"
            st_cl6, cl6 = self._req(
                "POST",
                f"/api/managed/swarms/{c6['slug']}/close",
                body={"summary": "断网容错归档", "stop_agents": False, "post_anchor": False},
                headers={"X-Swarm-Token": self.api_token},
            )
            self.assertEqual(st_cl6, 200, cl6)
            self.assertEqual(cl6["meta"]["status"], "archived")
            self.assertFalse(cl6["router_wake"]["ok"])
            self.assertFalse(cl6["router_wake"]["dispatched"])
            self.assertTrue(cl6["router_wake"].get("error"))
        finally:
            self.bridge.hub_client.hub_url_override = orig_hub_url

        # ------------------------------------------------------------------
        # 6. Hub client validation guards for post_router_wake_hook
        # ------------------------------------------------------------------
        with self.assertRaises(HubAPIError):
            self.bridge.hub_client.post_router_wake_hook(text="hello", source="../bad-source")
        with self.assertRaises(HubAPIError):
            self.bridge.hub_client.post_router_wake_hook(text="   ", source="agy-swarm-viewer")


if __name__ == "__main__":
    unittest.main()

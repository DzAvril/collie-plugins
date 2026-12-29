#!/usr/bin/env python3
"""End-to-end automated tests for agy-swarm-viewer using isolated /tmp fixtures.

Guarantees:
- NEVER reads or writes ~/.gemini/antigravity-cli/brain/ or ~/.collie/herd.db.
- Constructs realistic fixture swarms (board.jsonl, members.json, plan.json,
  view.json, transcript.jsonl, and a valid PNG screenshot) under a temporary dir.
- Verifies Swarm discovery, herd.db read-only correlation (coordinator / member /
  transcript fallback), original swarm_board static assets, APIs, frame image
  serving, SSE streaming, read-only enforcement, and Collie-Hub-equivalent
  `/plugins/agy-swarm-viewer/` reverse-proxy prefix behavior (zero 404s).
"""

from __future__ import annotations

import base64
import http.client
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import quote, urlsplit

PLUGIN_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PLUGIN_DIR))

from discovery import build_topic_swarm_response, discover_swarms  # noqa: E402
from projection import is_projection_id, topic_projection_id  # noqa: E402
from server import (  # noqa: E402
    BridgeServer,
    UpstreamSwarmBoard,
    find_node_bin,
    find_sidecar_sdk_loader,
    find_swarm_board_dir,
    pick_free_loopback_port,
)

# Valid 1x1 transparent PNG
PNG_1X1 = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
)

COORD_ID = "11111111-2222-3333-4444-555555555555"
WORKER_A_ID = "aaaaaaaa-2222-3333-4444-555555555555"
WORKER_B_ID = "bbbbbbbb-2222-3333-4444-555555555555"
STANDALONE_ID = "99999999-2222-3333-4444-555555555555"


def _create_fixture_env(tmp: Path) -> tuple[Path, Path, Path, Path]:
    """Create isolated appData/brain + herd.db fixture under /tmp."""
    app_data = tmp / "antigravity-cli"
    brain = app_data / "brain"

    # Swarm 1: Linked to Collie worker via coordinator session, with view.json + plan.json + screenshots
    s1_dir = brain / COORD_ID / ".system_generated" / "swarm"
    s1_dir.mkdir(parents=True)
    wa_dir = brain / WORKER_A_ID
    (wa_dir / ".system_generated" / "logs").mkdir(parents=True)
    shot1 = wa_dir / "shot_before.png"
    shot2 = wa_dir / "shot_after.png"
    shot1.write_bytes(PNG_1X1)
    shot2.write_bytes(PNG_1X1)

    members = {
        "title": "Fixture Demo Swarm",
        "members": {
            "coordinator": {
                "conversation_id": COORD_ID,
                "model": "gemini-pro",
                "role": "coordinator",
                "wake_mode": "mentions",
                "last_read_seq": 3,
                "killed": False,
            },
            "builder-1": {
                "conversation_id": WORKER_A_ID,
                "model": "gemini-flash",
                "role": "worker",
                "wake_mode": "working",
                "last_read_seq": 2,
                "killed": False,
            },
            "reviewer-1": {
                "conversation_id": WORKER_B_ID,
                "model": "gemini-flash",
                "role": "worker",
                "wake_mode": "mentions",
                "last_read_seq": 3,
                "killed": True,
            },
        },
    }
    (s1_dir / "members.json").write_text(json.dumps(members, indent=2), encoding="utf-8")

    board_lines = [
        {
            "seq": 1,
            "agent": "coordinator",
            "time": "2026-12-27 17:00:00",
            "text": "@builder-1 please build the bridge and share screenshots.",
        },
        {
            "seq": 2,
            "agent": "builder-1",
            "time": "2026-12-27 17:01:00",
            "text": f"@coordinator Initial capture:\nScreenshot: {shot1} | Before state",
        },
        {
            "seq": 3,
            "agent": "builder-1",
            "time": "2026-12-27 17:02:00",
            "text": f"@coordinator @reviewer-1 Final capture:\nScreenshot: {shot2} | After state",
        },
    ]
    (s1_dir / "board.jsonl").write_text(
        "\n".join(json.dumps(x) for x in board_lines) + "\n",
        encoding="utf-8",
    )

    plan = {
        "goal": {"title": "Bridge Verification", "line": "Verify native swarm UI reuse under Collie proxy"},
        "tasks": {"builder-1": "Implement bridge", "reviewer-1": "Verify assets"},
        "threads": [
            {
                "id": "th-bridge",
                "title": "Thin Bridge",
                "goal": "Zero 404s under /plugins/agy-swarm-viewer/",
                "tasks": ["builder-1", "reviewer-1"],
            }
        ],
    }
    (s1_dir / "plan.json").write_text(json.dumps(plan, indent=2), encoding="utf-8")

    view = {
        "version": 1,
        "as_of_seq": 3,
        "updated_at": "2026-12-27T17:02:05Z",
        "headline": "Bridge verification ready",
        "goal": {"title": "Bridge Verification", "line": "Native swarm UI pixel-identical"},
        "phase": {"label": "Verify", "index": 2, "total": 2},
        "workstreams": [
            {
                "id": "ws-1",
                "title": "Proxy bridge",
                "owners": ["builder-1"],
                "state": "active",
                "note": "Serving original swarm_board",
                "refs": [1, 2, 3],
            }
        ],
        "attention": [],
        "reel": {
            "frames": [
                {"path": str(shot1), "seq": 2, "caption": "Before state"},
                {"path": str(shot2), "seq": 3, "caption": "After state"},
            ]
        },
    }
    (s1_dir / "view.json").write_text(json.dumps(view, indent=2), encoding="utf-8")

    (wa_dir / ".system_generated" / "logs" / "transcript.jsonl").write_text(
        json.dumps(
            {
                "step_index": 0,
                "type": "PLANNER_RESPONSE",
                "thinking": "**Testing bridge**\nChecking endpoints",
                "tool_calls": [{"name": "run_command", "args": {"toolSummary": '"Run E2E tests"'}}],
            }
        )
        + "\n",
        encoding="utf-8",
    )

    # Swarm 2: Standalone agy swarm (not in herd.db)
    s2_dir = brain / STANDALONE_ID / ".system_generated" / "swarm"
    s2_dir.mkdir(parents=True)
    (s2_dir / "members.json").write_text(
        json.dumps(
            {
                "title": "Standalone Swarm",
                "members": {
                    "coordinator": {
                        "conversation_id": STANDALONE_ID,
                        "role": "coordinator",
                        "wake_mode": "mentions",
                        "killed": False,
                    }
                },
            }
        ),
        encoding="utf-8",
    )
    (s2_dir / "board.jsonl").write_text(
        json.dumps({"seq": 1, "agent": "coordinator", "time": "2026-12-27 16:00:00", "text": "Hello standalone"}) + "\n",
        encoding="utf-8",
    )

    # Isolated herd.db fixture (multi-engine + remote machine + entries/triggers)
    herd_db = tmp / "herd.db"
    conn = sqlite3.connect(str(herd_db))
    conn.execute(
        "CREATE TABLE workers (name TEXT PRIMARY KEY, created_at INTEGER NOT NULL, label TEXT NOT NULL DEFAULT '', origin_entry TEXT NOT NULL DEFAULT '', data TEXT NOT NULL)"
    )
    conn.execute(
        "CREATE TABLE entries (id TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL DEFAULT 0, thread TEXT NOT NULL DEFAULT 'chat:main', data TEXT NOT NULL DEFAULT '{}', topic TEXT)"
    )
    conn.execute(
        "CREATE TABLE triggers (id TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'delivered', source TEXT NOT NULL DEFAULT '', thread TEXT NOT NULL DEFAULT 'chat:main', data TEXT NOT NULL DEFAULT '{}')"
    )
    conn.execute("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)")

    # Topic 1: Demo Swarm Topic — 3 workers across antigravity(working), claude(waiting), codex@remote(killed)
    conn.execute(
        "INSERT INTO workers (name, created_at, label, origin_entry, data) VALUES (?, ?, ?, ?, ?)",
        (
            "demo-swarm-agent",
            1798362000,
            "验证蜂群桥接",
            "e1001",
            json.dumps(
                {
                    "kind": "antigravity",
                    "model": "gemini-helium-low",
                    "session": COORD_ID,
                    "topic": "Demo Swarm Topic",
                    "task": "实现并验证 agy-swarm-viewer 只读桥接与话题投影。",
                    "status": "working",
                    "ended": False,
                    "stopped": False,
                    "created_at": "2026-12-27T17:00:00+08:00",
                }
            ),
        ),
    )
    conn.execute(
        "INSERT INTO workers (name, created_at, label, origin_entry, data) VALUES (?, ?, ?, ?, ?)",
        (
            "claude-builder",
            1798362060,
            "实现顶部切换栏UI",
            "e1001",
            json.dumps(
                {
                    "kind": "claude",
                    "run": ["gemini-4-neon", "high"],
                    "topic": "Demo Swarm Topic",
                    "task": "给顶部切换栏增加原生 Swarm 与 Collie 话题投影分组徽章。",
                    "status": "waiting",
                    "idle_since": "2026-12-27T17:02:00+08:00",
                    "ended": False,
                    "stopped": False,
                    "created_at": "2026-12-27T17:01:00+08:00",
                }
            ),
        ),
    )
    conn.execute(
        "INSERT INTO workers (name, created_at, label, origin_entry, data) VALUES (?, ?, ?, ?, ?)",
        (
            "codex-remote-auditor",
            1798362120,
            "远端只读安全审计",
            "e1001",
            json.dumps(
                {
                    "kind": "codex",
                    "machine": "mac-node-1",
                    "topic": "Demo Swarm Topic",
                    "task": "审计只读 SQLite 边界与 405/403 拦截。",
                    "status": "gone",
                    "last_report": "审计通过：全链路 mode=ro + query_only=ON，无写路径。",
                    "report_at": "2026-12-27T17:03:30+08:00",
                    "ended": True,
                    "ended_at": "2026-12-27T17:03:45+08:00",
                    "stopped": True,
                    "created_at": "2026-12-27T17:02:00+08:00",
                }
            ),
        ),
    )
    # Topic 2: Demo Perf Topic — hibernated resumable claude worker (has session -> non-killed)
    conn.execute(
        "INSERT INTO workers (name, created_at, label, origin_entry, data) VALUES (?, ?, ?, ?, ?)",
        (
            "perf-profiler",
            1798361000,
            "火焰图与吞吐分析",
            "e1002",
            json.dumps(
                {
                    "kind": "claude",
                    "model": "claude-opus-4",
                    "session": "sess-perf-1234",
                    "topic": "Demo Perf Topic",
                    "task": "抓取线上服务 CPU 火焰图并定位热点函数。",
                    "status": "gone",
                    "last_report": "定位到 JSON 序列化占 38% CPU，建议启用增量缓存。",
                    "report_at": "2026-12-27T16:50:00+08:00",
                    "ended": True,
                    "ended_at": "2026-12-27T16:51:00+08:00",
                    "stopped": True,
                    "created_at": "2026-12-27T16:43:20+08:00",
                }
            ),
        ),
    )

    conn.execute(
        "INSERT INTO entries (id, n, at, thread, data, topic) VALUES (?, ?, ?, ?, ?, ?)",
        ("e1001", 1, 1798362000, "chat:main", json.dumps({"role": "user", "text": "启动协作"}), "Demo Swarm Topic"),
    )
    conn.execute(
        "INSERT INTO entries (id, n, at, thread, data, topic) VALUES (?, ?, ?, ?, ?, ?)",
        (
            "e1003",
            2,
            1798362180,
            "chat:main",
            json.dumps(
                {
                    "role": "event",
                    "tone": "done",
                    "ref": "claude-builder",
                    "at": "2026-12-27T17:03:00+08:00",
                    "text": "claude-builder 回报：顶部切换栏初版已完成。",
                }
            ),
            "Demo Swarm Topic",
        ),
    )
    conn.execute(
        "INSERT INTO entries (id, n, at, thread, data, topic) VALUES (?, ?, ?, ?, ?, ?)",
        (
            "e1004",
            3,
            1798362210,
            "chat:main",
            json.dumps(
                {
                    "role": "event",
                    "tone": "done",
                    "ref": "codex-remote-auditor",
                    "at": "2026-12-27T17:03:30+08:00",
                    "text": "codex-remote-auditor 回报：审计完成。",
                }
            ),
            "Demo Swarm Topic",
        ),
    )
    conn.execute(
        "INSERT INTO entries (id, n, at, thread, data, topic) VALUES (?, ?, ?, ?, ?, ?)",
        (
            "e1005",
            4,
            1798362225,
            "chat:main",
            json.dumps(
                {
                    "role": "event",
                    "tone": "info",
                    "ref": "codex-remote-auditor",
                    "at": "2026-12-27T17:03:45+08:00",
                    "text": "codex-remote-auditor 已停止",
                }
            ),
            "Demo Swarm Topic",
        ),
    )
    conn.execute(
        "INSERT INTO triggers (id, n, at, status, source, thread, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
        (
            "t1004",
            10,
            1798362210,
            "delivered",
            "worker",
            "chat:main",
            json.dumps(
                {
                    "entry": "e1004",
                    "from": "codex-remote-auditor",
                    "meta": {"kind": "report", "summary": "远端只读安全审计全部通过：mode=ro + query_only=ON，405/403 边界严密。"},
                }
            ),
        ),
    )
    conn.execute(
        "INSERT INTO entries (id, n, at, thread, data, topic) VALUES (?, ?, ?, ?, ?, ?)",
        ("e1002", 5, 1798361000, "chat:main", json.dumps({"role": "user", "text": "查性能"}), "Demo Perf Topic"),
    )
    conn.commit()
    conn.close()

    return app_data, herd_db, shot1, shot2


def _make_prefix_proxy(bridge_port: int, prefix: str = "/plugins/agy-swarm-viewer") -> ThreadingHTTPServer:
    """Minimal replica of Collie Hub's `/plugins/<id>/` prefix stripping & HTML rewrite."""
    attr_re = re.compile(r'((?:src|href|action)=["\'])(/(?!/))', re.IGNORECASE)
    shim = f'<script>window.__colliePluginProxyPrefix={json.dumps(prefix)};</script>'

    class ProxyHandler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            return

        def do_GET(self):
            if not self.path.startswith(prefix + "/"):
                self.send_response(404)
                self.end_headers()
                self.wfile.write(b"not found")
                return
            sub = self.path[len(prefix):]
            conn = http.client.HTTPConnection("127.0.0.1", bridge_port, timeout=10)
            try:
                conn.request("GET", sub, headers={"X-Forwarded-Prefix": prefix, "Accept-Encoding": "identity"})
                resp = conn.getresponse()
                ctype = resp.getheader("Content-Type", "application/octet-stream")
                if "text/event-stream" in ctype.lower():
                    self.send_response(resp.status)
                    for k, v in resp.getheaders():
                        if k.lower() not in ("transfer-encoding", "connection"):
                            self.send_header(k, v)
                    self.end_headers()
                    # Stream first chunk(s) and return when client disconnects or after initial event
                    buf = b""
                    while b"event: swarms" not in buf or b"\n\n" not in buf.split(b"event: swarms", 1)[-1]:
                        chunk = resp.read1(1024) if hasattr(resp, "read1") else resp.read(256)
                        if not chunk:
                            break
                        buf += chunk
                    self.wfile.write(buf)
                    self.wfile.flush()
                    return

                body = resp.read()
                if "text/html" in ctype.lower():
                    text = body.decode("utf-8", errors="replace")
                    text = attr_re.sub(rf"\1{prefix}\2", text)
                    text = text.replace("<head>", "<head>" + shim, 1)
                    body = text.encode("utf-8")

                self.send_response(resp.status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            finally:
                conn.close()

        def do_POST(self):
            sub = self.path[len(prefix):] if self.path.startswith(prefix + "/") else self.path
            conn = http.client.HTTPConnection("127.0.0.1", bridge_port, timeout=5)
            try:
                conn.request("POST", sub, body=b"{}")
                resp = conn.getresponse()
                body = resp.read()
                self.send_response(resp.status)
                self.send_header("Content-Type", resp.getheader("Content-Type", "application/json"))
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            finally:
                conn.close()

    srv = ThreadingHTTPServer(("127.0.0.1", 0), ProxyHandler)
    srv.daemon_threads = True
    return srv


class TestAgySwarmBridgeE2E(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls._tmp_ctx = tempfile.TemporaryDirectory(prefix="agy-swarm-e2e-")
        cls.tmp = Path(cls._tmp_ctx.name)
        cls.app_data, cls.herd_db, cls.shot1, cls.shot2 = _create_fixture_env(cls.tmp)
        cls.proj_root = cls.tmp / "projections"
        (cls.proj_root / "brain").mkdir(parents=True, exist_ok=True)

        cls.upstream = UpstreamSwarmBoard(
            swarm_board_dir=find_swarm_board_dir(),
            sidecar_loader=find_sidecar_sdk_loader(),
            node_bin=find_node_bin(),
            enable_overview=True,
            enable_graph_tab=True,
            enable_raw_tab=True,
            app_data_dir_override=str(cls.app_data),
        )
        cls.upstream.start(wait_timeout=10.0)

        cls.projection_upstream = UpstreamSwarmBoard(
            swarm_board_dir=find_swarm_board_dir(),
            sidecar_loader=find_sidecar_sdk_loader(),
            node_bin=find_node_bin(),
            enable_overview=True,
            enable_graph_tab=True,
            enable_raw_tab=True,
            app_data_dir_override=str(cls.proj_root),
        )
        cls.projection_upstream.start(wait_timeout=10.0)

        cls.bridge = BridgeServer(
            ("127.0.0.1", 0),
            upstream=cls.upstream,
            projection_upstream=cls.projection_upstream,
            projection_root=cls.proj_root,
            enable_collie_projection=True,
            instance_id="test-e2e-instance",
            app_data_dirs=[cls.app_data],
            herd_db_path=cls.herd_db,
        )
        cls.bridge.get_discovery(force=True)
        cls.bridge_port = cls.bridge.server_address[1]
        cls.bridge_thread = threading.Thread(target=cls.bridge.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True)
        cls.bridge_thread.start()

        cls.proxy = _make_prefix_proxy(cls.bridge_port)
        cls.proxy_port = cls.proxy.server_address[1]
        cls.proxy_thread = threading.Thread(target=cls.proxy.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True)
        cls.proxy_thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.proxy.shutdown()
        cls.proxy.server_close()
        cls.bridge.shutdown_event.set()
        cls.bridge.shutdown()
        cls.bridge.server_close()
        cls.upstream.stop()
        cls.projection_upstream.stop()
        cls._tmp_ctx.cleanup()

    def _get(self, path: str, *, via_proxy: bool = True) -> tuple[int, dict[str, str], bytes]:
        port = self.proxy_port if via_proxy else self.bridge_port
        full = f"/plugins/agy-swarm-viewer{path}" if via_proxy else path
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
        try:
            conn.request("GET", full)
            resp = conn.getresponse()
            body = resp.read()
            headers = {k.lower(): v for k, v in resp.getheaders()}
            return resp.status, headers, body
        finally:
            conn.close()

    def test_01_discovery_and_herd_correlation(self) -> None:
        res = discover_swarms(
            app_data_dirs=[self.app_data],
            herd_db_path=self.herd_db,
            projection_root=self.proj_root,
            enable_collie_projection=True,
        )
        self.assertTrue(res["herd_db_connected"])
        self.assertEqual(res["native_count"], 2)
        self.assertEqual(res["projection_count"], 2)
        ids = {s["id"]: s for s in res["swarms"]}
        self.assertIn(COORD_ID, ids)
        self.assertIn(STANDALONE_ID, ids)

        proj_collab_id = topic_projection_id("Demo Swarm Topic")
        proj_perf_id = topic_projection_id("Demo Perf Topic")
        self.assertIn(proj_collab_id, ids)
        self.assertIn(proj_perf_id, ids)
        self.assertTrue(is_projection_id(proj_collab_id))

        linked = ids[COORD_ID]
        self.assertEqual(linked["source_type"], "native")
        self.assertEqual(linked["title"], "Fixture Demo Swarm")
        self.assertEqual(linked["head_seq"], 3)
        self.assertEqual(linked["agent_count"], 3)
        self.assertEqual(linked["live_agents"], 2)
        self.assertEqual(linked["killed_agents"], 1)
        self.assertIsNotNone(linked["collie"])
        self.assertEqual(linked["collie"]["worker_name"], "demo-swarm-agent")
        self.assertEqual(linked["collie"]["topic"], "Demo Swarm Topic")
        self.assertEqual(linked["collie"]["origin_entry"], "e1001")

        standalone = ids[STANDALONE_ID]
        self.assertEqual(standalone["source_type"], "native")
        self.assertIsNone(standalone["collie"])

        proj = ids[proj_collab_id]
        self.assertEqual(proj["source_type"], "collie_projection")
        self.assertEqual(proj["source_kind"], "projection")
        self.assertEqual(proj["title"], "Demo Swarm Topic")
        self.assertEqual(proj["status"], "active")
        self.assertEqual(proj["worker_count"], 3)
        self.assertEqual(proj["agent_count"], 4)  # coordinator + 3 workers
        self.assertEqual(proj["working_agents"], 1)
        self.assertEqual(proj["killed_agents"], 1)
        self.assertEqual(proj["engines"], ["antigravity", "claude", "codex"])
        self.assertEqual(proj["machines"], ["mac-node-1"])
        self.assertTrue(proj["has_plan"])

        # Projections must live ONLY under proj_root, never inside app_data
        self.assertFalse((self.app_data / "brain" / "v1" / "collie").exists())
        leaf = proj_collab_id.split("/")[-1]
        proj_swarm_dir = self.proj_root / "brain" / "v1" / "collie" / "topic" / leaf / ".system_generated" / "swarm"
        for fname in ("members.json", "board.jsonl", "plan.json"):
            self.assertTrue((proj_swarm_dir / fname).is_file(), f"missing projected {fname}")

    def test_02_proxy_shell_and_board_html_rewriting(self) -> None:
        status, hdrs, body = self._get("/")
        self.assertEqual(status, 200)
        html = body.decode("utf-8")
        self.assertIn("/plugins/agy-swarm-viewer/shell.css", html)
        self.assertIn("/plugins/agy-swarm-viewer/shell.js", html)
        self.assertIn("Swarm 协作台", html)

        status, hdrs, body = self._get(f"/board/?conversationId={COORD_ID}")
        self.assertEqual(status, 200)
        board_html = body.decode("utf-8")
        for asset in ("preload.js", "styles.css", "hive.css", "gif.js", "hive.js", "app.js"):
            self.assertIn(f"/plugins/agy-swarm-viewer/{asset}", board_html)

    def test_03_all_original_static_assets_return_200(self) -> None:
        assets = [
            ("/shell.css", "text/css"),
            ("/shell.js", "javascript"),
            ("/styles.css", "text/css"),
            ("/hive.css", "text/css"),
            ("/app.js", "javascript"),
            ("/gif.js", "javascript"),
            ("/hive.js", "javascript"),
            ("/preload.js", "javascript"),
            ("/narrator_bootstrap.js", "text/plain"),
        ]
        for path, expected_ct in assets:
            status, hdrs, body = self._get(path)
            self.assertEqual(status, 200, f"asset {path} failed with {status}")
            self.assertIn(expected_ct, hdrs.get("content-type", "").lower(), f"bad content-type for {path}")
            self.assertGreater(len(body), 50)

        # Verify in-memory prefix-safe rewrites without touching disk
        _, _, hive_body = self._get("/hive.js")
        self.assertIn('window.__colliePluginProxyPrefix||""}/api/frame?', hive_body.decode("utf-8"))
        _, _, preload_body = self._get("/preload.js")
        self.assertNotIn("if (!isRemoteHost && conversationId) resolveProjectId();", preload_body.decode("utf-8"))

    def test_04_native_swarm_apis_and_frame_screenshot_through_proxy(self) -> None:
        status, _, body = self._get(f"/api/swarm?conversationId={COORD_ID}")
        self.assertEqual(status, 200)
        snap = json.loads(body.decode("utf-8"))
        self.assertEqual(snap["swarm"], COORD_ID)
        self.assertEqual(snap["title"], "Fixture Demo Swarm")
        self.assertEqual(snap["head"], 3)
        self.assertTrue(snap.get("builtinOverview"))
        self.assertTrue(snap.get("graphTab"))
        self.assertTrue(snap.get("rawTab"))
        self.assertEqual(len(snap["messages"]), 3)
        self.assertEqual(len(snap["members"]), 3)
        self.assertIsNotNone(snap.get("plan"))
        self.assertTrue(snap.get("view", {}).get("exists"))

        status, _, body = self._get(f"/api/swarm/raw?conversationId={COORD_ID}")
        self.assertEqual(status, 200)
        raw_doc = json.loads(body.decode("utf-8"))
        self.assertIn("Fixture Demo Swarm", raw_doc["raw"]["members"])
        self.assertIn("Initial capture", raw_doc["raw"]["board"])

        status, _, body = self._get(f"/api/swarm?conversationId={COORD_ID}&omitRaw=1&tail=2")
        self.assertEqual(status, 200)
        tailed = json.loads(body.decode("utf-8"))
        self.assertEqual(len(tailed["messages"]), 2)
        self.assertEqual(tailed["messagesOffset"], 1)
        self.assertTrue(tailed.get("rosterKey"))

        status, _, body = self._get(
            f"/api/swarm/messages?conversationId={COORD_ID}&before=1&limit=2&beforeSeq=2&rosterKey={quote(tailed['rosterKey'])}"
        )
        self.assertEqual(status, 200)
        earlier = json.loads(body.decode("utf-8"))
        self.assertEqual(len(earlier["messages"]), 1)
        self.assertEqual(earlier["messages"][0]["seq"], 1)

        # Screenshot served via /plugins/agy-swarm-viewer/api/frame
        frame_q = f"/api/frame?conversationId={COORD_ID}&path={quote(str(self.shot1))}&seq=2"
        status, hdrs, img_bytes = self._get(frame_q)
        self.assertEqual(status, 200)
        self.assertEqual(hdrs.get("content-type"), "image/png")
        self.assertEqual(img_bytes, PNG_1X1)

    def test_04b_collie_topic_projection_apis_overview_board_members_graph(self) -> None:
        proj_id = topic_projection_id("Demo Swarm Topic")
        q_id = quote(proj_id, safe="")

        # Board HTML page via proxy returns 200
        status, _, body = self._get(f"/board/?conversationId={q_id}")
        self.assertEqual(status, 200)
        self.assertIn("/plugins/agy-swarm-viewer/app.js", body.decode("utf-8"))

        # Primary /api/swarm snapshot served by unmodified upstream swarm_board
        status, _, body = self._get(f"/api/swarm?conversationId={q_id}")
        self.assertEqual(status, 200)
        snap = json.loads(body.decode("utf-8"))
        self.assertEqual(snap["swarm"], proj_id)
        self.assertEqual(snap["title"], "Demo Swarm Topic")
        self.assertTrue(snap.get("builtinOverview"))
        self.assertTrue(snap.get("graphTab"))
        self.assertTrue(snap.get("rawTab"))

        # Overview tab data (plan.json)
        plan = snap.get("plan")
        self.assertIsInstance(plan, dict)
        self.assertEqual(plan["goal"]["title"], "Demo Swarm Topic")
        self.assertIn("demo-swarm-agent", plan["tasks"])
        self.assertIn("claude-builder", plan["tasks"])
        self.assertIn("codex-remote-auditor", plan["tasks"])
        self.assertGreaterEqual(len(plan["threads"]), 2)

        # Members tab data (coordinator = Collie Router + accurate engine/model/machine + status)
        members = {m["name"]: m for m in snap["members"]}
        self.assertEqual(set(members.keys()), {"coordinator", "demo-swarm-agent", "claude-builder", "codex-remote-auditor"})
        self.assertEqual(members["coordinator"]["role"], "coordinator")
        self.assertEqual(members["coordinator"]["model"], "Collie Router")
        self.assertEqual(members["demo-swarm-agent"]["status"], "working")
        self.assertIn("antigravity", members["demo-swarm-agent"]["model"])
        self.assertIn("gemini-helium-low", members["demo-swarm-agent"]["model"])
        self.assertEqual(members["claude-builder"]["status"], "waiting")
        self.assertIn("claude", members["claude-builder"]["model"])
        self.assertIn("gemini-4-neon", members["claude-builder"]["model"])
        self.assertEqual(members["codex-remote-auditor"]["status"], "killed")
        self.assertIn("codex", members["codex-remote-auditor"]["model"])
        self.assertIn("@ mac-node-1", members["codex-remote-auditor"]["model"])

        # Board tab data (chronological briefs @worker and reports @coordinator)
        msgs = snap["messages"]
        self.assertGreaterEqual(len(msgs), 6)
        seqs = [m["seq"] for m in msgs]
        self.assertEqual(seqs, list(range(1, len(msgs) + 1)))
        self.assertTrue(any(m["agent"] == "coordinator" and "demo-swarm-agent" in m.get("mentions", []) for m in msgs))
        self.assertTrue(any(m["agent"] == "claude-builder" and "coordinator" in m.get("mentions", []) for m in msgs))
        self.assertTrue(
            any(
                m["agent"] == "codex-remote-auditor"
                and "coordinator" in m.get("mentions", [])
                and "405/403" in m.get("text", "")
                for m in msgs
            )
        )

        # Graph tab data (@mention edges between coordinator and workers)
        edges = {(e["from"], e["to"]): e["count"] for e in snap["edges"]}
        self.assertIn(("coordinator", "demo-swarm-agent"), edges)
        self.assertIn(("coordinator", "claude-builder"), edges)
        self.assertIn(("coordinator", "codex-remote-auditor"), edges)
        self.assertIn(("claude-builder", "coordinator"), edges)
        self.assertIn(("codex-remote-auditor", "coordinator"), edges)

        # Raw & paged messages APIs for projection
        status, _, body = self._get(f"/api/swarm/raw?conversationId={q_id}")
        self.assertEqual(status, 200)
        raw_doc = json.loads(body.decode("utf-8"))
        self.assertIn("Collie Router", raw_doc["raw"]["members"])
        self.assertIn("@codex-remote-auditor", raw_doc["raw"]["board"])

        status, _, body = self._get(f"/api/swarm?conversationId={q_id}&omitRaw=1&tail=2")
        self.assertEqual(status, 200)
        tailed = json.loads(body.decode("utf-8"))
        self.assertEqual(len(tailed["messages"]), 2)
        self.assertGreater(tailed["messagesOffset"], 0)
        first_tail_seq = tailed["messages"][0]["seq"]
        status, _, body = self._get(
            f"/api/swarm/messages?conversationId={q_id}&before={tailed['messagesOffset']}&limit=3&beforeSeq={first_tail_seq}&rosterKey={quote(tailed['rosterKey'])}"
        )
        self.assertEqual(status, 200)
        earlier = json.loads(body.decode("utf-8"))
        self.assertGreaterEqual(len(earlier["messages"]), 1)

        # Secondary topic (hibernated resumable worker with session: non-killed + [done] report + hibernation note)
        perf_id = topic_projection_id("Demo Perf Topic")
        status, _, body = self._get(f"/api/swarm?conversationId={quote(perf_id, safe='')}")
        self.assertEqual(status, 200)
        perf_snap = json.loads(body.decode("utf-8"))
        self.assertEqual(perf_snap["title"], "Demo Perf Topic")
        perf_members = {m["name"]: m for m in perf_snap["members"]}
        self.assertFalse(perf_members["perf-profiler"]["killed"])
        self.assertEqual(perf_members["perf-profiler"]["status"], "waiting")
        self.assertEqual(len(perf_snap["messages"]), 3)
        self.assertTrue(any("[done]" in m["text"] and "JSON 序列化占 38% CPU" in m["text"] for m in perf_snap["messages"]))
        self.assertTrue(any(m["agent"] == "coordinator" and "已休眠" in m["text"] for m in perf_snap["messages"]))

    def test_05_swarms_api_sse_and_topic_action(self) -> None:
        status, _, body = self._get("/api/swarms")
        self.assertEqual(status, 200)
        data = json.loads(body.decode("utf-8"))
        self.assertEqual(data["native_count"], 2)
        self.assertEqual(data["projection_count"], 2)
        self.assertEqual(len(data["swarms"]), 4)
        src_types = {s["source_type"] for s in data["swarms"]}
        self.assertEqual(src_types, {"native", "collie_projection"})

        # SSE stream through proxy prefix includes both native and projected topics
        status, hdrs, body = self._get("/api/events")
        self.assertEqual(status, 200)
        self.assertIn("text/event-stream", hdrs.get("content-type", "").lower())
        sse_text = body.decode("utf-8")
        self.assertIn("event: swarms", sse_text)
        self.assertIn("Fixture Demo Swarm", sse_text)
        self.assertIn("demo-swarm-agent", sse_text)
        self.assertIn("collie_projection", sse_text)
        self.assertIn("Demo Perf Topic", sse_text)

        # Topic message action (summary & detail)
        status, _, body = self._get("/topic-swarm?view=summary&topic_id=e1001&topic_id=e1002&topic_id=e99999")
        self.assertEqual(status, 200)
        badges = json.loads(body.decode("utf-8"))["badges"]
        self.assertIn("e1001", badges)
        self.assertIn("e1002", badges)
        self.assertNotIn("e99999", badges)
        self.assertIn("3 Agents", badges["e1001"]["value"])

        status, _, body = self._get("/topic-swarm?view=detail&topic_id=e1001&lang=zh")
        self.assertEqual(status, 200)
        detail = json.loads(body.decode("utf-8"))
        self.assertEqual(detail["title"], "蜂群状态")
        self.assertGreaterEqual(len(detail["metrics"]), 3)

    def test_06_readonly_security_boundaries(self) -> None:
        # Non-GET/HEAD methods must be rejected with 405
        for method in ("POST", "PUT", "DELETE", "PATCH"):
            conn = http.client.HTTPConnection("127.0.0.1", self.bridge_port, timeout=5)
            try:
                conn.request(method, "/_sidecar/send-message", body=b"{}")
                resp = conn.getresponse()
                resp.read()
                self.assertEqual(resp.status, 405, f"{method} should be 405")
            finally:
                conn.close()

        conn = http.client.HTTPConnection("127.0.0.1", self.proxy_port, timeout=5)
        try:
            conn.request("POST", "/plugins/agy-swarm-viewer/_sidecar/send-message", body=b"{}")
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 405)
        finally:
            conn.close()

        # GET /_sidecar/* blocked with 403
        status, _, _ = self._get("/_sidecar/send-message")
        self.assertEqual(status, 403)

        # Health endpoint verifies identity & both native and projection upstreams
        status, _, body = self._get("/api/health", via_proxy=False)
        self.assertEqual(status, 200)
        h = json.loads(body.decode("utf-8"))
        self.assertTrue(h["ok"])
        self.assertTrue(h["upstream_ok"])
        self.assertTrue(h["projection_upstream_ok"])
        self.assertEqual(h["native_swarm_count"], 2)
        self.assertEqual(h["projected_topic_count"], 2)
        self.assertEqual(h["instance_id"], "test-e2e-instance")

    def test_07_service_and_status_lifecycle_isolated(self) -> None:
        with tempfile.TemporaryDirectory(prefix="agy-swarm-svc-") as sdir:
            cdir = Path(sdir) / "collie"
            pdir = Path(sdir) / "projections"
            svc_dir = cdir / "agy-swarm-viewer"
            svc_dir.mkdir(parents=True)
            port = pick_free_loopback_port()
            (svc_dir / "config.json").write_text(json.dumps({"port": port}), encoding="utf-8")

            env = dict(os.environ)
            env["COLLIE_DIR"] = str(cdir)
            env["COLLIE_HOME"] = str(cdir)
            env["ANTIGRAVITY_SIDECAR_APP_DATA_DIR"] = str(self.app_data)
            env["AGY_SWARM_HERD_DB"] = str(self.herd_db)
            env["AGY_SWARM_PROJECTION_DIR"] = str(pdir)

            # Stopped status before start
            r0 = subprocess.run([sys.executable, "-EB", str(PLUGIN_DIR / "status.py")], env=env, capture_output=True, text=True)
            self.assertEqual(r0.returncode, 3)
            st0 = json.loads(r0.stdout)
            self.assertNotIn("web_url", st0)

            try:
                r_start = subprocess.run(
                    [sys.executable, "-EB", str(PLUGIN_DIR / "service.py"), "start"],
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=15,
                )
                self.assertEqual(r_start.returncode, 0, r_start.stdout + r_start.stderr)

                r1 = subprocess.run([sys.executable, "-EB", str(PLUGIN_DIR / "status.py")], env=env, capture_output=True, text=True)
                self.assertEqual(r1.returncode, 0, r1.stdout + r1.stderr)
                st1 = json.loads(r1.stdout)
                self.assertEqual(st1["state"], "connected")
                self.assertEqual(st1["web_url"], f"http://127.0.0.1:{port}/")
                self.assertEqual(st1["sidebar"]["title"], "Swarm 协作台")
            finally:
                subprocess.run([sys.executable, "-EB", str(PLUGIN_DIR / "service.py"), "stop"], env=env, capture_output=True, text=True, timeout=10)

            r2 = subprocess.run([sys.executable, "-EB", str(PLUGIN_DIR / "status.py")], env=env, capture_output=True, text=True)
            self.assertEqual(r2.returncode, 3)

    def test_08_topic_direct_resolution_and_aux_manifest(self) -> None:
        # plugin.json declares upstream-compatible swarm_status (topic) without aux_path/worker scope
        mf = json.loads((PLUGIN_DIR / "plugin.json").read_text(encoding="utf-8"))
        actions = {a["id"]: a for a in (mf.get("message_actions") or [])}
        self.assertIn("swarm_status", actions)
        self.assertEqual(actions["swarm_status"]["scope"], "topic")
        self.assertNotIn("aux_path", actions["swarm_status"])
        self.assertNotIn("native_swarm", actions)

        # Query /api/swarms with topic_id resolves via herd.db read-only and returns topic_match
        status, _, body = self._get("/api/swarms?topic_id=e1001")
        self.assertEqual(status, 200)
        data = json.loads(body.decode("utf-8"))
        tm = data.get("topic_match")
        self.assertIsNotNone(tm)
        self.assertTrue(tm["matched_id"])
        self.assertGreaterEqual(tm["matched_count"], 1)

        # Query by topic name directly targets that topic's projection
        proj_topics = [s for s in data["swarms"] if s.get("source_type") == "collie_projection"]
        self.assertGreaterEqual(len(proj_topics), 1)
        target_topic = proj_topics[-1]["title"]
        from urllib.parse import quote
        status2, _, body2 = self._get(f"/api/swarms?topic={quote(target_topic)}")
        self.assertEqual(status2, 200)
        d2 = json.loads(body2.decode("utf-8"))
        self.assertEqual(d2["topic_match"]["matched_id"], proj_topics[-1]["id"])

        # Unknown topic returns matched_count=0 cleanly without crashing
        status3, _, body3 = self._get("/api/swarms?topic=nonexistent-topic-xyz")
        self.assertEqual(status3, 200)
        d3 = json.loads(body3.decode("utf-8"))
        self.assertEqual(d3["topic_match"]["matched_count"], 0)
        self.assertEqual(d3["topic_match"]["matched_id"], "")

        # On-demand projection includes requested topic even when max_projected_topics=1
        from discovery import discover_swarms
        with tempfile.TemporaryDirectory(prefix="agy-swarm-ondemand-") as od_dir:
            limited = discover_swarms(
                app_data_dirs=[self.app_data],
                herd_db_path=self.herd_db,
                projection_root=Path(od_dir),
                enable_collie_projection=True,
                max_projected_topics=1,
                include_topics=[target_topic],
            )
            ids = {s["id"] for s in limited["swarms"]}
            self.assertIn(proj_topics[-1]["id"], ids)

        # shell.js syntax and aux-context bridge hooks
        shell_js = (PLUGIN_DIR / "static" / "shell.js").read_text(encoding="utf-8")
        self.assertIn("collie-aux-ready", shell_js)
        self.assertIn("collie-aux-context", shell_js)
        node_check = subprocess.run(["node", "--check", str(PLUGIN_DIR / "static" / "shell.js")], capture_output=True, text=True)
        self.assertEqual(node_check.returncode, 0, node_check.stderr)

    def test_09_member_detail_api_and_drawer_contract(self) -> None:
        from member_detail import redact_and_bound

        # 1. Secret redaction & truncation safety
        redacted = redact_and_bound(
            "Authorization: Bearer supersecretTOKEN123456 api_key=mysecretkey9999 sk-abcdefghijklmnop1234",
            200,
        )
        self.assertNotIn("supersecretTOKEN123456", redacted)
        self.assertNotIn("mysecretkey9999", redacted)
        self.assertNotIn("sk-abcdefghijklmnop1234", redacted)
        self.assertIn("[REDACTED]", redacted)
        self.assertLessEqual(len(redact_and_bound("x" * 500, 100)), 100)

        # 2. Native Agy Swarm worker detail (with board posts + transcript tail)
        status, _, body = self._get(f"/api/member-detail?swarm={COORD_ID}&conv={WORKER_A_ID}")
        self.assertEqual(status, 200)
        d_native = json.loads(body.decode("utf-8"))
        self.assertTrue(d_native["ok"])
        self.assertEqual(d_native["source_type"], "native")
        self.assertEqual(d_native["member"]["name"], "builder-1")
        self.assertEqual(d_native["member"]["role"], "worker")
        self.assertEqual(d_native["member"]["model"], "gemini-flash")
        self.assertEqual(d_native["member"]["status"], "working")
        self.assertEqual(d_native["member"]["label"], "Implement bridge")
        self.assertIn("please build the bridge", d_native["brief"])
        self.assertEqual(len(d_native["posts"]), 2)
        self.assertTrue(d_native["transcript"]["available"])
        self.assertGreaterEqual(len(d_native["transcript"]["recent_steps"]), 1)
        self.assertIn("Run E2E tests", d_native["transcript"]["recent_steps"][0]["label"])

        # Native coordinator detail with Collie worker correlation
        status, _, body = self._get(f"/api/member-detail?swarm={COORD_ID}&conv={COORD_ID}")
        self.assertEqual(status, 200)
        d_coord = json.loads(body.decode("utf-8"))
        self.assertEqual(d_coord["member"]["role"], "coordinator")
        self.assertIsNotNone(d_coord["collie"])
        self.assertEqual(d_coord["collie"]["worker_name"], "demo-swarm-agent")

        # 3. Collie Topic Projection worker detail (multi-engine + remote host + herd.db brief/report)
        proj_id = topic_projection_id("Demo Swarm Topic")
        q_proj = quote(proj_id, safe="")
        st_snap, _, snap_body = self._get(f"/api/swarm?conversationId={q_proj}")
        self.assertEqual(st_snap, 200)
        proj_snap = json.loads(snap_body.decode("utf-8"))
        auditor = next(m for m in proj_snap["members"] if m["name"] == "codex-remote-auditor")
        q_aud_conv = quote(auditor["conversation_id"], safe="")

        status, _, body = self._get(f"/api/member-detail?swarm={q_proj}&conv={q_aud_conv}")
        self.assertEqual(status, 200)
        d_proj = json.loads(body.decode("utf-8"))
        self.assertTrue(d_proj["ok"])
        self.assertEqual(d_proj["source_type"], "collie_projection")
        self.assertEqual(d_proj["member"]["name"], "codex-remote-auditor")
        self.assertEqual(d_proj["member"]["engine"], "codex")
        self.assertEqual(d_proj["member"]["machine"], "mac-node-1")
        self.assertEqual(d_proj["member"]["status"], "killed")
        self.assertEqual(d_proj["member"]["label"], "远端只读安全审计")
        self.assertIn("审计只读 SQLite 边界", d_proj["brief"])
        self.assertIn("mode=ro", d_proj["final_report"])
        self.assertGreaterEqual(len(d_proj["posts"]), 1)

        # Projection coordinator detail
        status, _, body = self._get(f"/api/member-detail?swarm={q_proj}&conv={q_proj}")
        self.assertEqual(status, 200)
        d_pcoord = json.loads(body.decode("utf-8"))
        self.assertEqual(d_pcoord["member"]["role"], "coordinator")
        self.assertEqual(d_pcoord["member"]["model"], "Collie Router")

        # Hibernated resumable worker detail vs failed worker state mapping
        perf_id = topic_projection_id("Demo Perf Topic")
        q_perf = quote(perf_id, safe="")
        st_ps, _, ps_body = self._get(f"/api/swarm?conversationId={q_perf}")
        self.assertEqual(st_ps, 200)
        perf_w = next(m for m in json.loads(ps_body.decode("utf-8"))["members"] if m["name"] == "perf-profiler")
        st_pd, _, pd_body = self._get(
            f"/api/member-detail?swarm={q_perf}&conv={quote(perf_w['conversation_id'], safe='')}"
        )
        self.assertEqual(st_pd, 200)
        d_hib = json.loads(pd_body.decode("utf-8"))
        self.assertEqual(d_hib["member"]["status"], "hibernated")
        self.assertTrue(d_hib["member"]["resumable"])
        self.assertFalse(d_hib["member"]["killed"])

        from projection import _map_worker_state
        self.assertEqual(_map_worker_state({"status": "gone", "ended": True, "stopped": True, "session": "s-1"}), ("hibernated", False, "mentions", True))
        self.assertEqual(_map_worker_state({"status": "failed", "ended": True, "startup_failed": True}), ("failed", True, "mentions", False))
        self.assertEqual(_map_worker_state({"status": "gone", "ended": True, "stopped": True, "session": ""}), ("killed", True, "mentions", False))
        self.assertEqual(_map_worker_state({"status": "working", "session": "s-2"}), ("working", False, "working", True))

        # 4. Input validation & read-only boundary checks
        st_bad1, _, _ = self._get("/api/member-detail?swarm=../etc&conv=11111111-2222-3333-4444-555555555555")
        self.assertEqual(st_bad1, 400)
        st_bad2, _, _ = self._get(f"/api/member-detail?swarm={COORD_ID}&conv=../../secret")
        self.assertEqual(st_bad2, 400)
        st_miss, _, _ = self._get(f"/api/member-detail?swarm={COORD_ID}&conv=00000000-0000-0000-0000-000000000000")
        self.assertEqual(st_miss, 404)

        conn = http.client.HTTPConnection("127.0.0.1", self.proxy_port, timeout=5)
        try:
            conn.request("POST", f"/plugins/agy-swarm-viewer/api/member-detail?swarm={COORD_ID}&conv={WORKER_A_ID}", body=b"{}")
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 405)
        finally:
            conn.close()

        # 5. Shell drawer markup & toggle-conversation handler wiring
        shell_html = (PLUGIN_DIR / "static" / "shell.html").read_text(encoding="utf-8")
        for marker in ('id="member-drawer"', 'id="member-drawer-backdrop"', 'id="md-close"', 'id="md-body"'):
            self.assertIn(marker, shell_html)
        shell_js = (PLUGIN_DIR / "static" / "shell.js").read_text(encoding="utf-8")
        self.assertIn("openMemberDrawer", shell_js)
        self.assertIn("closeMemberDrawer", shell_js)
        self.assertIn("/api/member-detail", shell_js)
        self.assertIn("已休眠 · 可唤醒复用", shell_js)
        self.assertIn("collie-aux-ready", shell_js)
        self.assertIn("collie-aux-context", shell_js)

    def test_10_projection_plan_hex_thread_grouping(self) -> None:
        from projection import ProjectedWorker, _build_plan_doc

        def make_worker(
            idx: int,
            *,
            prefix: str = "task",
            ts: float = 1798300000.0,
            origin: str = "",
            label: str = "",
            killed: bool = True,
        ) -> ProjectedWorker:
            wname = f"{prefix}-worker-{idx}"
            return ProjectedWorker(
                name=wname,
                label=label or f"任务标签{idx}",
                topic="测试话题",
                origin_entry=origin,
                kind="claude",
                model_display="claude",
                machine="",
                state="killed" if killed else "working",
                killed=killed,
                wake_mode="mentions" if killed else "working",
                resumable=not killed,
                created_ts=ts,
                report_ts=ts + 60,
                ended_ts=ts + 120 if killed else 0.0,
                task=f"执行子任务 {idx}",
                last_report="",
                last_error="",
                raw_status="gone" if killed else "working",
                ended=killed,
                stopped=killed,
                latest_ts=ts + 120,
            )

        # 1. Fixture topic with 3 workers (<= 12) -> 1 thread per worker (3 threads)
        proj_id = topic_projection_id("Demo Swarm Topic")
        status, _, body = self._get(f"/api/swarm?conversationId={quote(proj_id, safe='')}")
        self.assertEqual(status, 200)
        snap = json.loads(body.decode("utf-8"))
        threads_3 = snap["plan"]["threads"]
        self.assertEqual(len(threads_3), 3)
        self.assertTrue(all(len(t["tasks"]) == 1 for t in threads_3))
        self.assertEqual(
            {t["tasks"][0] for t in threads_3},
            {"demo-swarm-agent", "claude-builder", "codex-remote-auditor"},
        )

        # 2. Boundary: 12 workers (<= 12) -> 12 dedicated hexagons, unique titles even with duplicate labels
        ws_12 = [make_worker(i, ts=1798300000.0 + i * 300, label="重复标题" if i < 2 else f"步骤{i}") for i in range(12)]
        plan_12 = _build_plan_doc("十二节点话题", ws_12, ["claude"])
        self.assertEqual(len(plan_12["threads"]), 12)
        self.assertEqual(len({t["title"] for t in plan_12["threads"]}), 12)
        covered_12 = [n for t in plan_12["threads"] for n in t["tasks"]]
        self.assertEqual(sorted(covered_12), sorted(w.name for w in ws_12))

        # 3. Large topics (> 12): strictly 1 worker = 1 dedicated hexagon (no clustering)
        for count in (13, 21, 24):
            ws = [
                make_worker(
                    i,
                    prefix=f"phase{i // 5}",
                    ts=1798100000.0 + i * 600,
                    label="重复标题" if i in (0, 1) else f"子任务{i}",
                )
                for i in range(count)
            ]
            plan_big = _build_plan_doc("大规模多节点话题", ws, ["claude"])
            threads_big = plan_big["threads"]
            self.assertEqual(len(threads_big), count, f"count={count} must map 1:1 to hexagons")
            self.assertTrue(all(len(t["tasks"]) == 1 for t in threads_big))
            covered = [t["tasks"][0] for t in threads_big]
            self.assertEqual(sorted(covered), sorted(w.name for w in ws))
            self.assertEqual(len({t["title"] for t in threads_big}), count)

    def test_11_i18n_toggle_and_board_injection(self) -> None:
        # 1. /board/ HTML via proxy injects /plugins/agy-swarm-viewer/i18n.js in memory
        status, _, body = self._get(f"/board/?conversationId={COORD_ID}&lang=zh")
        self.assertEqual(status, 200)
        board_html = body.decode("utf-8")
        self.assertIn('/plugins/agy-swarm-viewer/i18n.js', board_html)

        # Original swarm_board/index.html on disk must remain untouched
        orig_index = (find_swarm_board_dir() / "index.html").read_text(encoding="utf-8")
        self.assertNotIn("i18n.js", orig_index)

        # 2. /i18n.js static asset returns 200 JS and passes node --check
        status, hdrs, i18n_bytes = self._get("/i18n.js")
        self.assertEqual(status, 200)
        self.assertIn("javascript", hdrs.get("content-type", "").lower())
        i18n_src = i18n_bytes.decode("utf-8")
        for token in (
            "SwarmHive",
            "viewCopy",
            "MutationObserver",
            "WeakMap",
            "lang-change",
            ".msg-body",
            "#raw",
            "#swarm-title",
            "概览",
            "讨论板",
            "成员",
            "关系图",
            "原始数据",
            "协调者",
            "已退役",
        ):
            self.assertIn(token, i18n_src)

        for js_file in ("shell.js", "i18n.js"):
            res = subprocess.run(
                [find_node_bin(), "--check", str(PLUGIN_DIR / "static" / js_file)],
                capture_output=True,
                text=True,
            )
            self.assertEqual(res.returncode, 0, f"{js_file} syntax error: {res.stderr}")

        # 3. Shell HTML/JS exposes default-zh toggle & postMessage lang sync
        shell_html = (PLUGIN_DIR / "static" / "shell.html").read_text(encoding="utf-8")
        self.assertIn('id="btn-lang"', shell_html)
        shell_js = (PLUGIN_DIR / "static" / "shell.js").read_text(encoding="utf-8")
        self.assertIn("agySwarmViewer.lang", shell_js)
        self.assertIn("lang-change", shell_js)
        self.assertIn("pushLangToFrame", shell_js)

    def test_12_icon_svg_worker_swarm_probe_and_native_drilldown(self) -> None:
        # 1. Validate upstream-compatible manifest icons (no custom icon_svg or icon="plugin")
        mf = json.loads((PLUGIN_DIR / "plugin.json").read_text(encoding="utf-8"))
        self.assertEqual(mf["icon"], "activity")
        self.assertEqual(mf["sidebar"]["icon"], "activity")
        self.assertNotIn("icon_svg", mf)
        for act in mf.get("message_actions", []):
            self.assertEqual(act.get("icon"), "activity")

        # 2. /worker-swarm probe: hit by session, hit by herd.db worker lookup, miss for non-swarm worker
        st, _, body = self._get(f"/worker-swarm?view=probe&worker=demo-swarm-agent&session={COORD_ID}&lang=zh")
        self.assertEqual(st, 200)
        p_hit = json.loads(body.decode("utf-8"))
        self.assertTrue(p_hit["available"])
        self.assertEqual(p_hit["label"], "蜂群UI")
        self.assertEqual(p_hit["summary"], "3 Agents")
        self.assertEqual(p_hit["swarm_id"], COORD_ID)
        self.assertEqual(p_hit["aux_query"], {"source": "native"})

        st_en, _, body_en = self._get(f"/worker-swarm?view=probe&worker=demo-swarm-agent&lang=en")
        self.assertEqual(st_en, 200)
        p_en = json.loads(body_en.decode("utf-8"))
        self.assertTrue(p_en["available"])
        self.assertEqual(p_en["label"], "Native Swarm")
        self.assertEqual(p_en["swarm_id"], COORD_ID)

        st_miss, _, body_miss = self._get("/worker-swarm?view=probe&worker=claude-builder&session=no-such-session")
        self.assertEqual(st_miss, 200)
        self.assertEqual(json.loads(body_miss.decode("utf-8")), {"available": False})

        # /worker-swarm view=detail fallback
        st_det, _, body_det = self._get(f"/worker-swarm?view=detail&worker=demo-swarm-agent&session={COORD_ID}&lang=zh")
        self.assertEqual(st_det, 200)
        det = json.loads(body_det.decode("utf-8"))
        self.assertEqual(det["title"], "蜂群UI")
        self.assertGreaterEqual(len(det.get("metrics", [])), 3)
        self.assertGreaterEqual(len(det.get("groups", [])), 1)

        # POST /worker-swarm rejected with 405
        conn = http.client.HTTPConnection("127.0.0.1", self.proxy_port, timeout=5)
        try:
            conn.request("POST", "/plugins/agy-swarm-viewer/worker-swarm?view=probe", body=b"{}")
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 405)
        finally:
            conn.close()

        # 3. Member detail native_swarm drilldown (Scheme B)
        proj_id = topic_projection_id("Demo Swarm Topic")
        q_proj = quote(proj_id, safe="")
        st_s, _, sb = self._get(f"/api/swarm?conversationId={q_proj}")
        self.assertEqual(st_s, 200)
        proj_members = {m["name"]: m for m in json.loads(sb.decode("utf-8"))["members"]}

        # demo-swarm-agent has session == COORD_ID -> returns native_swarm metadata
        demo_conv = quote(proj_members["demo-swarm-agent"]["conversation_id"], safe="")
        st_dm, _, dmb = self._get(f"/api/member-detail?swarm={q_proj}&conv={demo_conv}")
        self.assertEqual(st_dm, 200)
        dm_data = json.loads(dmb.decode("utf-8"))
        self.assertIsNotNone(dm_data.get("native_swarm"))
        self.assertEqual(dm_data["native_swarm"]["swarm_id"], COORD_ID)
        self.assertEqual(dm_data["native_swarm"]["title"], "Fixture Demo Swarm")
        self.assertEqual(dm_data["native_swarm"]["member_count"], 3)
        self.assertEqual(dm_data["native_swarm"]["post_count"], 3)

        # codex-remote-auditor has no native swarm -> native_swarm is None
        aud_conv = quote(proj_members["codex-remote-auditor"]["conversation_id"], safe="")
        st_am, _, amb = self._get(f"/api/member-detail?swarm={q_proj}&conv={aud_conv}")
        self.assertEqual(st_am, 200)
        self.assertIsNone(json.loads(amb.decode("utf-8")).get("native_swarm"))

        # 4. shell.js worker-scope context + drilldown CTA hooks
        shell_js = (PLUGIN_DIR / "static" / "shell.js").read_text(encoding="utf-8")
        self.assertIn("jumpToNativeSwarm", shell_js)
        self.assertIn("btn-open-native-swarm", shell_js)
        self.assertIn("focusSwarmById", shell_js)
        self.assertIn('scope === "worker"', shell_js)

    def test_13_explicit_agy_and_swarm_board_dependency_checks(self) -> None:
        # 1. plugin.json explicitly requires agy + node + python3 and declares doctor_cmd
        mf = json.loads((PLUGIN_DIR / "plugin.json").read_text(encoding="utf-8"))
        req_bins = (mf.get("requires") or {}).get("bins") or []
        self.assertIn("agy", req_bins)
        self.assertIn("node", req_bins)
        self.assertIn("python3", req_bins)
        self.assertEqual(mf.get("doctor_cmd"), ["python3", "-EB", "${PLUGIN_DIR}/service.py", "doctor"])

        # 2. Live /api/health and /health alias both report dependencies_ok=True
        for hpath in ("/api/health", "/health"):
            st, _, body = self._get(hpath)
            self.assertEqual(st, 200, hpath)
            h = json.loads(body.decode("utf-8"))
            self.assertTrue(h["ok"])
            self.assertTrue(h["dependencies_ok"])
            self.assertEqual(h["missing_dependencies"], [])
            self.assertTrue(h["dependencies"]["agy"]["ok"])
            self.assertTrue(h["dependencies"]["swarm_board"]["ok"])
            self.assertTrue(h["dependencies"]["node"]["ok"])

        # 3. Missing `agy` binary -> status, start, doctor, server startup, and /health all fail explicitly
        with tempfile.TemporaryDirectory(prefix="agy-swarm-missing-deps-") as tdir:
            cdir = Path(tdir) / "collie"
            (cdir / "agy-swarm-viewer").mkdir(parents=True)
            base_env = dict(os.environ)
            base_env["COLLIE_DIR"] = str(cdir)
            base_env["COLLIE_HOME"] = str(cdir)

            # 3a. Healthy doctor with real local agy + swarm_board
            r_doc_ok = subprocess.run(
                [sys.executable, "-EB", str(PLUGIN_DIR / "service.py"), "doctor"],
                env=base_env,
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(r_doc_ok.returncode, 0, r_doc_ok.stdout + r_doc_ok.stderr)
            self.assertIn("agy=", r_doc_ok.stdout)
            self.assertIn("swarm_board=", r_doc_ok.stdout)

            # 3b. Missing `agy`
            env_no_agy = dict(base_env)
            env_no_agy["AGY_SWARM_AGY_BIN"] = str(Path(tdir) / "does-not-exist-agy")

            r_st = subprocess.run(
                [sys.executable, "-EB", str(PLUGIN_DIR / "status.py")],
                env=env_no_agy,
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(r_st.returncode, 1)
            st_data = json.loads(r_st.stdout)
            self.assertEqual(st_data["state"], "error")
            self.assertIn("agy", st_data["missing_dependencies"])
            self.assertIn("agy", st_data["summary"])
            self.assertIn("agy", st_data["error"])

            r_start = subprocess.run(
                [sys.executable, "-EB", str(PLUGIN_DIR / "service.py"), "start"],
                env=env_no_agy,
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(r_start.returncode, 1)
            start_data = json.loads(r_start.stdout)
            self.assertFalse(start_data["ok"])
            self.assertEqual(start_data["state"], "error")
            self.assertIn("agy", start_data["missing_dependencies"])

            r_doc = subprocess.run(
                [sys.executable, "-EB", str(PLUGIN_DIR / "service.py"), "doctor"],
                env=env_no_agy,
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(r_doc.returncode, 1)
            self.assertIn("agy", r_doc.stderr)

            r_srv = subprocess.run(
                [sys.executable, "-EB", str(PLUGIN_DIR / "server.py"), "--port", str(pick_free_loopback_port())],
                env=env_no_agy,
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(r_srv.returncode, 1)
            self.assertIn("agy", r_srv.stderr)

            # 3c. Incomplete `swarm_board` (main.mjs exists, index.html missing)
            broken_board = Path(tdir) / "broken_swarm_board"
            broken_board.mkdir()
            (broken_board / "main.mjs").write_text("// stub\n", encoding="utf-8")
            env_no_board = dict(base_env)
            env_no_board["AGY_SWARM_BOARD_DIR"] = str(broken_board)

            r_st_b = subprocess.run(
                [sys.executable, "-EB", str(PLUGIN_DIR / "status.py")],
                env=env_no_board,
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(r_st_b.returncode, 1)
            st_b = json.loads(r_st_b.stdout)
            self.assertEqual(st_b["state"], "error")
            self.assertIn("swarm_board", st_b["missing_dependencies"])

            r_doc_b = subprocess.run(
                [sys.executable, "-EB", str(PLUGIN_DIR / "service.py"), "doctor"],
                env=env_no_board,
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(r_doc_b.returncode, 1)
            self.assertIn("swarm_board", r_doc_b.stderr)

        # 4. Dynamic /health and /api/health flip to 503 when agy disappears at runtime
        prev_agy = os.environ.get("AGY_SWARM_AGY_BIN")
        try:
            os.environ["AGY_SWARM_AGY_BIN"] = "/tmp/definitely-missing-agy-runtime-check"
            for hpath in ("/api/health", "/health"):
                st_fail, _, body_fail = self._get(hpath)
                self.assertEqual(st_fail, 503, hpath)
                hf = json.loads(body_fail.decode("utf-8"))
                self.assertFalse(hf["ok"])
                self.assertFalse(hf["dependencies_ok"])
                self.assertIn("agy", hf["missing_dependencies"])
                self.assertIn("agy", hf.get("error", ""))
        finally:
            if prev_agy is None:
                os.environ.pop("AGY_SWARM_AGY_BIN", None)
            else:
                os.environ["AGY_SWARM_AGY_BIN"] = prev_agy


if __name__ == "__main__":
    unittest.main()

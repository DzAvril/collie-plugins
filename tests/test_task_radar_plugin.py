#!/usr/bin/env python3
"""Standalone verification test suite for the Collie `task-radar` plugin.

Self-contained (Python standard library + pytest/unittest compatible).
Runnable directly from repository root:
    pytest -v tests/test_task_radar_plugin.py
"""

from __future__ import annotations

import http.client
import json
import os
import re
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any, Dict, List, Tuple
from unittest import mock

_REPO_ROOT = Path(__file__).resolve().parent.parent
PLUGIN_DIR = next(
    (
        cand
        for cand in (_REPO_ROOT / "plugins" / "task-radar", _REPO_ROOT / "plugin")
        if (cand / "plugin.json").is_file()
    ),
    _REPO_ROOT / "plugin",
)
STATIC_DIR = PLUGIN_DIR / "static"

if str(PLUGIN_DIR) not in sys.path:
    sys.path.insert(0, str(PLUGIN_DIR))

import collector  # noqa: E402
import runtime_probe  # noqa: E402
import server  # noqa: E402
import status  # noqa: E402


def _init_minimal_herd_db(db_path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(str(db_path))
    conn.execute("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)")
    conn.execute(
        "CREATE TABLE approval_tokens (entry_id TEXT, status TEXT, expires_at TEXT, token TEXT)"
    )
    conn.execute(
        "CREATE TABLE triggers (n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, at INTEGER, source TEXT, data TEXT)"
    )
    conn.execute(
        "CREATE TABLE workers (name TEXT PRIMARY KEY, created_at INTEGER, label TEXT, data TEXT)"
    )
    conn.execute("CREATE TABLE timers (id TEXT PRIMARY KEY, data TEXT)")
    conn.execute(
        "CREATE TABLE entries (n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, at INTEGER, thread TEXT, topic TEXT, data TEXT)"
    )
    conn.commit()
    return conn


def _pick_unused_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class TestCollectorSecurityAndSqlite(unittest.TestCase):
    def test_probe_worker_activity_strictly_inside_collie_dir(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            cdir = home / ".collie"
            cdir.mkdir()

            # Create decoy files outside COLLIE_DIR (must NEVER be probed or returned)
            for rel in (
                ".claude/projects/demo/sess-outside.jsonl",
                ".gemini/antigravity-cli/brain/sess-outside/.system_generated/logs/transcript.jsonl",
                ".config/other-cli/projects/demo/sess-outside.jsonl",
            ):
                p = home / rel
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text("decoy\n", encoding="utf-8")

            outside_mtime = collector._probe_worker_activity_mtime(
                cdir,
                {"session": "sess-outside", "kind": "claude", "cwd": "/tmp/demo"},
            )
            self.assertIsNone(outside_mtime)

            # Symlink inside transcripts pointing outside COLLIE_DIR must be rejected
            tr_dir = cdir / "transcripts" / "agent"
            tr_dir.mkdir(parents=True, exist_ok=True)
            outside_target = home / "outside.jsonl"
            outside_target.write_text("secret\n", encoding="utf-8")
            escape_link = tr_dir / "sess-escape.jsonl"
            escape_link.symlink_to(outside_target)
            self.assertIsNone(
                collector._probe_worker_activity_mtime(
                    cdir,
                    {"session": "sess-escape", "kind": "agent"},
                )
            )

            # Valid file strictly inside COLLIE_DIR/transcripts must succeed
            inside_file = tr_dir / "sess-inside.jsonl"
            inside_file.write_text("{}\n", encoding="utf-8")
            inside_mtime = collector._probe_worker_activity_mtime(
                cdir,
                {"session": "sess-inside", "kind": "agent"},
            )
            self.assertIsNotNone(inside_mtime)

            # Valid pane file strictly inside COLLIE_DIR/panes must succeed
            panes_dir = cdir / "panes"
            panes_dir.mkdir(parents=True, exist_ok=True)
            pane_file = panes_dir / "pane_1.json"
            pane_file.write_text("{}\n", encoding="utf-8")
            pane_mtime = collector._probe_worker_activity_mtime(
                cdir,
                {"pane_id": "pane:1", "kind": "agent"},
            )
            self.assertIsNotNone(pane_mtime)

    def test_iso8601_and_epoch_expires_at_parsing(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            cdir = Path(td)
            now = 1_800_000_000.0
            conn = _init_minimal_herd_db(cdir / "herd.db")
            try:
                conn.execute(
                    "INSERT INTO kv (k, v) VALUES (?, ?)",
                    ("pending_ids", json.dumps(["e1", "e2", "e3", "e4"])),
                )
                for eid, topic in (
                    ("e1", "TopicExpiredIso"),
                    ("e2", "TopicValidIso"),
                    ("e3", "TopicValidEpoch"),
                    ("e4", "TopicBadExpiry"),
                ):
                    conn.execute(
                        "INSERT INTO entries (id, at, thread, topic, data) VALUES (?, ?, ?, ?, ?)",
                        (
                            eid,
                            int(now - 10),
                            "chat:main",
                            topic,
                            json.dumps(
                                {
                                    "id": eid,
                                    "topic": topic,
                                    "text": f"Approve {topic}",
                                    "options": [{"label": "Yes"}],
                                }
                            ),
                        ),
                    )
                conn.execute(
                    "INSERT INTO approval_tokens (entry_id, status, expires_at, token) VALUES (?, ?, ?, ?)",
                    ("e1", "pending", "2020-01-01T00:00:00Z", "apv_SECRET_NEVER_READ_1"),
                )
                conn.execute(
                    "INSERT INTO approval_tokens (entry_id, status, expires_at, token) VALUES (?, ?, ?, ?)",
                    ("e2", "pending", "2099-01-01T00:00:00+00:00", "apv_SECRET_NEVER_READ_2"),
                )
                conn.execute(
                    "INSERT INTO approval_tokens (entry_id, status, expires_at, token) VALUES (?, ?, ?, ?)",
                    ("e3", "pending", str(int(now + 3600)), "apv_SECRET_NEVER_READ_3"),
                )
                conn.execute(
                    "INSERT INTO approval_tokens (entry_id, status, expires_at, token) VALUES (?, ?, ?, ?)",
                    ("e4", "pending", "not-a-timestamp", "apv_SECRET_NEVER_READ_4"),
                )
                conn.commit()
            finally:
                conn.close()

            snap = collector.collect_snapshot(cdir, now_ts=now)
            pending_titles = {t["topic"] for t in snap["topics"] if t["bucket"] == "pending"}
            self.assertNotIn("TopicExpiredIso", pending_titles)
            self.assertIn("TopicValidIso", pending_titles)
            self.assertIn("TopicValidEpoch", pending_titles)
            self.assertIn("TopicBadExpiry", pending_titles)
            self.assertNotIn("apv_SECRET_NEVER_READ", json.dumps(snap))

    def test_extra_pending_over_999_chunked_safely(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            cdir = Path(td)
            now = 1_800_000_000.0
            conn = _init_minimal_herd_db(cdir / "herd.db")
            try:
                total = 1120
                pids = [f"e_extra_{i}" for i in range(total)]
                conn.execute("INSERT INTO kv (k, v) VALUES (?, ?)", ("pending_ids", json.dumps(pids)))
                # Insert entries without "options" so they go through the extra_pending IN (...) path
                conn.executemany(
                    "INSERT INTO entries (id, at, thread, topic, data) VALUES (?, ?, ?, ?, ?)",
                    [
                        (
                            pid,
                            int(now - 100),
                            "chat:main",
                            "BulkCheckTopic",
                            json.dumps({"id": pid, "topic": "BulkCheckTopic", "text": f"Ack {pid}"}),
                        )
                        for pid in pids
                    ],
                )
                conn.commit()
            finally:
                conn.close()

            snap = collector.collect_snapshot(cdir, now_ts=now)
            bulk_topics = [t for t in snap["topics"] if t["topic"] == "BulkCheckTopic"]
            self.assertEqual(len(bulk_topics), 1)
            self.assertEqual(len(bulk_topics[0]["pending_cards"]), 1120)

    def test_transient_sqlite_error_returns_degraded_or_cached(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            cdir = Path(td)
            (cdir / "herd.db").write_bytes(b"corrupted-not-sqlite")
            snap = collector.collect_snapshot(cdir)
            self.assertTrue(snap.get("degraded"))
            self.assertEqual(snap["topics"], [])

            cache = server.SnapshotCache(cdir, ttl_sec=0.0)
            with mock.patch.object(
                collector, "collect_snapshot", side_effect=sqlite3.OperationalError("database is locked")
            ):
                degraded_snap, _ = cache.get(force=True)
                self.assertTrue(degraded_snap.get("degraded"))
                self.assertEqual(degraded_snap["topics"], [])

            # Populate cache with a good snapshot, then inject transient error -> returns cached snapshot
            good_snap = {"counts": {"pending": 1, "running": 0, "done_unarchived": 0, "archived": 0}, "topics": [], "workers": [], "traces": [], "pulse": {}}
            with mock.patch.object(collector, "collect_snapshot", return_value=good_snap):
                first_snap, _ = cache.get(force=True)
                self.assertEqual(first_snap["counts"]["pending"], 1)
            with mock.patch.object(
                collector, "collect_snapshot", side_effect=sqlite3.OperationalError("database is locked")
            ):
                cached_snap, _ = cache.get(force=True)
                self.assertEqual(cached_snap["counts"]["pending"], 1)

    def test_generic_secret_redaction_and_clean_collector_source(self) -> None:
        raw = (
            "Authorization: Bearer abcdef1234567890 "
            "api_key=supersecret999 password=my_pass_123 "
            "https://user:pass123@example.com/path sk-1234567890abcdef"
        )
        red = collector.redact_text(raw, max_len=400)
        for leaked in ("abcdef1234567890", "supersecret999", "my_pass_123", "pass123", "sk-1234567890abcdef"):
            self.assertNotIn(leaked, red)
        src = (PLUGIN_DIR / "collector.py").read_text(encoding="utf-8")
        self.assertNotIn(".config", src)
        self.assertNotIn(".claude", src)
        self.assertNotIn(".gemini", src)

    def test_dormant_parked_task_and_silent_timer_land_in_archived_not_done_unarchived(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            cdir = Path(td)
            now = 1_800_000_000.0
            conn = _init_minimal_herd_db(cdir / "herd.db")
            try:
                # Active recent main-thread topics (within 24h)
                conn.execute(
                    "INSERT INTO entries (id, at, thread, topic, data) VALUES (?, ?, ?, ?, ?)",
                    (
                        "e_recent_done",
                        int(now - 600),
                        "chat:main",
                        "RecentDoneTopic",
                        json.dumps({"id": "e_recent_done", "role": "collie", "topic": "RecentDoneTopic", "text": "Finished."}),
                    ),
                )
                conn.execute(
                    "INSERT INTO entries (id, at, thread, topic, data) VALUES (?, ?, ?, ?, ?)",
                    (
                        "e_recent_wait",
                        int(now - 900),
                        "chat:main",
                        "RecentWaitingTopic",
                        json.dumps({"id": "e_recent_wait", "role": "collie", "topic": "RecentWaitingTopic", "text": "Waiting for timer."}),
                    ),
                )
                # Old topic outside 24h window
                conn.execute(
                    "INSERT INTO entries (id, at, thread, topic, data) VALUES (?, ?, ?, ?, ?)",
                    (
                        "e_old_timer",
                        int(now - 36 * 3600),
                        "chat:main",
                        "SilentTimerTopic",
                        json.dumps({"id": "e_old_timer", "role": "collie", "topic": "SilentTimerTopic", "text": "Old check."}),
                    ),
                )
                # Enabled timers for both RecentWaitingTopic and SilentTimerTopic
                conn.execute(
                    "INSERT INTO timers (id, data) VALUES (?, ?)",
                    (
                        "m1001",
                        json.dumps(
                            {
                                "id": "m1001",
                                "enabled": True,
                                "topic": "RecentWaitingTopic",
                                "spec": "daily 09:00",
                                "next_run": "2027-01-16T09:00:00Z",
                                "text": "Daily digest",
                            }
                        ),
                    ),
                )
                conn.execute(
                    "INSERT INTO timers (id, data) VALUES (?, ?)",
                    (
                        "m1002",
                        json.dumps(
                            {
                                "id": "m1002",
                                "enabled": True,
                                "topic": "SilentTimerTopic",
                                "spec": "weekly mon 09:15",
                                "next_run": "2027-01-18T09:15:00Z",
                                "text": "Weekly check",
                            }
                        ),
                    ),
                )
                conn.commit()
            finally:
                conn.close()

            # Dormant parked tasks/*.md with open todo & waiting Next, ZERO main-timeline entries
            tasks_dir = cdir / "router" / "memory" / "tasks"
            tasks_dir.mkdir(parents=True, exist_ok=True)
            (tasks_dir / "parked-design.md").write_text(
                "# DormantParkedTopic\n"
                "- Goal: Long-term parked exploration\n"
                "- Status:\n"
                "  - `[ ]` On hold waiting for user signal\n"
                "- Next: 暂缓留档观察，待人类通知启动。\n",
                encoding="utf-8",
            )

            snap = collector.collect_snapshot(cdir, now_ts=now)
            by_topic = {t["topic"]: t for t in snap["topics"]}

            # Dormant parked task MUST land in archived (preserving task_progress), NOT done_unarchived
            self.assertIn("DormantParkedTopic", by_topic)
            self.assertEqual(by_topic["DormantParkedTopic"]["state"], "waiting")
            self.assertEqual(by_topic["DormantParkedTopic"]["bucket"], "archived")
            self.assertIsNotNone(by_topic["DormantParkedTopic"]["task_progress"])
            self.assertEqual(by_topic["DormantParkedTopic"]["task_progress"]["slug"], "parked-design")

            # Silent timer topic without recent main-timeline entry MUST land in archived (preserving timers)
            self.assertIn("SilentTimerTopic", by_topic)
            self.assertEqual(by_topic["SilentTimerTopic"]["state"], "waiting")
            self.assertEqual(by_topic["SilentTimerTopic"]["bucket"], "archived")
            self.assertEqual(len(by_topic["SilentTimerTopic"]["timers"]), 1)

            # Active recent main-timeline topics stay in done_unarchived
            self.assertEqual(by_topic["RecentDoneTopic"]["bucket"], "done_unarchived")
            self.assertEqual(by_topic["RecentWaitingTopic"]["bucket"], "done_unarchived")
            self.assertEqual(snap["counts"]["done_unarchived"], 2)

    def test_generic_words_do_not_create_false_dependency_edges(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            cdir = Path(td)
            now = 1_800_000_000.0
            conn = _init_minimal_herd_db(cdir / "herd.db")
            try:
                for eid, topic, text in (
                    (
                        "e1",
                        "Collie任务态势插件",
                        "1. 对齐主时间线窗口：仅把近期活跃的等待话题放入已完成，不再包含 Alpha数字人架构。\n"
                        "2. 查日志发现 Alpha数字人架构 挂了 blocks: ['Collie任务态势插件', 'Beta数字人直播改造']，属于假依赖误报。",
                    ),
                    (
                        "e2",
                        "Alpha数字人架构",
                        "推进核心模块调研。",
                    ),
                    (
                        "e3",
                        "Beta数字人直播改造",
                        "评审数字人直播方案边界。",
                    ),
                    (
                        "e4",
                        "Gamma订单状态机",
                        "核心状态机升级完成。",
                    ),
                    (
                        "e5",
                        "Delta支付回调",
                        "本话题依赖「Gamma订单状态机」，等待其发布后联调。",
                    ),
                ):
                    conn.execute(
                        "INSERT INTO entries (id, at, thread, topic, data) VALUES (?, ?, ?, ?, ?)",
                        (
                            eid,
                            int(now - 300),
                            "chat:main",
                            topic,
                            json.dumps({"id": eid, "role": "collie", "topic": topic, "text": text}),
                        ),
                    )
                conn.commit()
            finally:
                conn.close()

            tasks_dir = cdir / "router" / "memory" / "tasks"
            tasks_dir.mkdir(parents=True, exist_ok=True)
            (tasks_dir / "alpha-avatar-arch.md").write_text(
                "# [topic: Alpha数字人架构]\n"
                "- Goal: 探索数字人架构与 SharedEngine 优化方案\n"
                "- Next: 等待数字人方案验证\n",
                encoding="utf-8",
            )
            (tasks_dir / "beta-live-arch.md").write_text(
                "# [topic: Beta数字人直播改造]\n"
                "- Goal: 数字人直播系统与 SharedEngine 边界梳理\n"
                "- Status:\n"
                "  - `[x]` 摸底完成：与 SharedEngine 强耦合。\n"
                "- Next: 依赖 Collie 与数字人系统确认。\n",
                encoding="utf-8",
            )

            snap = collector.collect_snapshot(cdir, now_ts=now)
            by_topic = {t["topic"]: t for t in snap["topics"]}

            # Generic words ("数字人", "Collie", "架构", "方案", "系统") and single shared token ("SharedEngine")
            # MUST NOT produce any false dependency edges
            self.assertEqual(by_topic["Alpha数字人架构"]["blocks"], [])
            self.assertEqual(by_topic["Alpha数字人架构"]["depends_on"], [])
            self.assertEqual(by_topic["Beta数字人直播改造"]["blocks"], [])
            self.assertEqual(by_topic["Beta数字人直播改造"]["depends_on"], [])
            self.assertEqual(by_topic["Collie任务态势插件"]["depends_on"], [])
            self.assertEqual(by_topic["Collie任务态势插件"]["blocks"], [])

            # Explicit adjacent exact-title dependency MUST still work
            self.assertEqual(
                [d["topic"] for d in by_topic["Delta支付回调"]["depends_on"]],
                ["Gamma订单状态机"],
            )
            self.assertEqual(by_topic["Gamma订单状态机"]["blocks"], ["Delta支付回调"])


class TestServerSecurityAndProxy(unittest.TestCase):
    def _start_server(
        self,
        collie_dir: Path,
        *,
        upstream_url: str | None = None,
        fallback_upstream_url: str | None = None,
        allowed_origin_ports: List[int] | None = None,
        active_interval: float = 0.08,
    ) -> Tuple[server.TaskRadarServer, threading.Thread]:
        srv = server.TaskRadarServer(
            ("127.0.0.1", 0),
            server.TaskRadarHandler,
            collie_dir=collie_dir,
            static_dir=STATIC_DIR,
            instance_id="test-inst-001",
            active_interval=active_interval,
            idle_interval=0.12,
            upstream_url=upstream_url,
            fallback_upstream_url=fallback_upstream_url,
            allowed_origin_ports=allowed_origin_ports,
        )
        t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        t.start()
        return srv, t

    def _stop_server(self, srv: server.TaskRadarServer, t: threading.Thread) -> None:
        srv.stop_event.set()
        srv.shutdown()
        srv.server_close()
        t.join(timeout=2.0)

    def test_no_wildcard_loopback_cors_by_default_and_explicit_allowlist(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            cdir = Path(td)
            srv, t = self._start_server(cdir)
            try:
                conn = http.client.HTTPConnection("127.0.0.1", srv.bound_port, timeout=3.0)
                try:
                    for origin in ("http://localhost:3000", "http://127.0.0.1:8080", "http://127.0.0.1:9999"):
                        conn.request("GET", "/_task_radar/api/snapshot", headers={"Origin": origin})
                        resp = conn.getresponse()
                        resp.read()
                        self.assertEqual(resp.status, 200)
                        self.assertIsNone(resp.getheader("Access-Control-Allow-Origin"))

                    conn.request("OPTIONS", "/_task_radar/api/snapshot", headers={"Origin": "http://localhost:3000"})
                    resp = conn.getresponse()
                    resp.read()
                    self.assertEqual(resp.status, 204)
                    self.assertIsNone(resp.getheader("Access-Control-Allow-Origin"))
                finally:
                    conn.close()
            finally:
                self._stop_server(srv, t)

            # With explicit allowed_origin_ports=[8123], only port 8123 gets CORS header
            srv2, t2 = self._start_server(cdir, allowed_origin_ports=[8123])
            try:
                conn = http.client.HTTPConnection("127.0.0.1", srv2.bound_port, timeout=3.0)
                try:
                    conn.request("GET", "/_task_radar/api/snapshot", headers={"Origin": "http://127.0.0.1:8123"})
                    r1 = conn.getresponse()
                    r1.read()
                    self.assertEqual(r1.getheader("Access-Control-Allow-Origin"), "http://127.0.0.1:8123")

                    conn.request("GET", "/_task_radar/api/snapshot", headers={"Origin": "http://localhost:3000"})
                    r2 = conn.getresponse()
                    r2.read()
                    self.assertIsNone(r2.getheader("Access-Control-Allow-Origin"))
                finally:
                    conn.close()
            finally:
                self._stop_server(srv2, t2)

    def test_full_strict_csp_header_on_sidebar_html(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            cdir = Path(td)
            srv, t = self._start_server(cdir)
            try:
                conn = http.client.HTTPConnection("127.0.0.1", srv.bound_port, timeout=3.0)
                try:
                    conn.request("GET", "/_task_radar/sidebar.html")
                    resp = conn.getresponse()
                    body = resp.read()
                    self.assertEqual(resp.status, 200)
                    csp = resp.getheader("Content-Security-Policy") or ""
                    for directive in (
                        "default-src 'self'",
                        "script-src 'self'",
                        "style-src 'self'",
                        "img-src 'self' data:",
                        "connect-src 'self'",
                        "object-src 'none'",
                        "base-uri 'self'",
                        "frame-ancestors 'self'",
                    ):
                        self.assertIn(directive, csp)
                    self.assertNotIn("127.0.0.1:*", csp)
                    self.assertNotIn("localhost:*", csp)
                    self.assertIn(b"?v=0.9.4", body)
                finally:
                    conn.close()
            finally:
                self._stop_server(srv, t)

    def test_head_injection_precedes_collie_hub_post_head_shim(self) -> None:
        html = b"<!DOCTYPE html><html><head lang='en'><title>Collie</title></head><body><div>hi</div></body></html>"
        injected = server.inject_task_radar_script(html, proxy_prefix="/plugins/task-radar")
        head_open = injected.index(b"<head lang='en'>")
        prefix_idx = injected.index(b"window.__colliePluginProxyPrefix")
        # Must execute before Collie Hub's post-<head> fetch-rewriting shim so Hub's
        # `if(window.__colliePluginProxyPrefix===P)return;` guard short-circuits and
        # native `/api/*` requests keep Collie session auth instead of hitting 401.
        self.assertLess(prefix_idx, head_open)
        self.assertIn(b'/_task_radar/static/inject.js?v=0.9.4', injected)
        self.assertLess(injected.index(b"inject.js"), injected.index(b"</body>"))

    def test_no_post_replay_after_connect_and_failover_only_on_connect_error(self) -> None:
        fallback_hits: List[Tuple[str, bytes]] = []

        class _FallbackHandler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                pass

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length) if length > 0 else b""
                fallback_hits.append((self.path, body))
                payload = b'{"from":"fallback"}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        fb_srv = HTTPServer(("127.0.0.1", 0), _FallbackHandler)
        fb_port = fb_srv.server_address[1]
        fb_thread = threading.Thread(target=fb_srv.serve_forever, daemon=True)
        fb_thread.start()

        # Primary socket server that accepts TCP, reads POST bytes, then drops connection without replying
        primary_hits: List[bytes] = []
        drop_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        drop_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        drop_sock.bind(("127.0.0.1", 0))
        drop_sock.listen(5)
        drop_port = drop_sock.getsockname()[1]
        stop_drop = threading.Event()

        def _drop_loop() -> None:
            drop_sock.settimeout(0.2)
            while not stop_drop.is_set():
                try:
                    cli, _ = drop_sock.accept()
                except socket.timeout:
                    continue
                except OSError:
                    break
                try:
                    cli.settimeout(1.0)
                    data = cli.recv(4096)
                    primary_hits.append(data)
                finally:
                    cli.close()

        drop_thread = threading.Thread(target=_drop_loop, daemon=True)
        drop_thread.start()

        try:
            with tempfile.TemporaryDirectory() as td:
                cdir = Path(td)
                # Case 1: Primary accepts TCP & drops after POST -> MUST return 502 and NEVER replay to fallback
                proxy1, t1 = self._start_server(
                    cdir,
                    upstream_url=f"http://127.0.0.1:{drop_port}",
                    fallback_upstream_url=f"http://127.0.0.1:{fb_port}",
                )
                try:
                    conn = http.client.HTTPConnection("127.0.0.1", proxy1.bound_port, timeout=4.0)
                    try:
                        conn.request(
                            "POST",
                            "/api/mutate",
                            body=b'{"x":1}',
                            headers={
                                "Host": f"127.0.0.1:{proxy1.bound_port}",
                                "Content-Type": "application/json",
                            },
                        )
                        resp = conn.getresponse()
                        resp.read()
                        self.assertEqual(resp.status, 502)
                    finally:
                        conn.close()
                finally:
                    self._stop_server(proxy1, t1)

                self.assertEqual(len(primary_hits), 1)
                self.assertEqual(len(fallback_hits), 0)

                # Case 2: Primary TCP connect fails (closed port) -> failover BEFORE bytes sent succeeds
                closed_port = _pick_unused_loopback_port()
                proxy2, t2 = self._start_server(
                    cdir,
                    upstream_url=f"http://127.0.0.1:{closed_port}",
                    fallback_upstream_url=f"http://127.0.0.1:{fb_port}",
                )
                try:
                    conn = http.client.HTTPConnection("127.0.0.1", proxy2.bound_port, timeout=4.0)
                    try:
                        conn.request(
                            "POST",
                            "/api/mutate",
                            body=b'{"x":2}',
                            headers={
                                "Host": f"127.0.0.1:{proxy2.bound_port}",
                                "Content-Type": "application/json",
                            },
                        )
                        resp = conn.getresponse()
                        data = resp.read()
                        self.assertEqual(resp.status, 200)
                        self.assertEqual(json.loads(data.decode("utf-8")), {"from": "fallback"})
                    finally:
                        conn.close()
                finally:
                    self._stop_server(proxy2, t2)

                self.assertEqual(len(fallback_hits), 1)
        finally:
            stop_drop.set()
            drop_sock.close()
            drop_thread.join(timeout=2.0)
            fb_srv.shutdown()
            fb_srv.server_close()
            fb_thread.join(timeout=2.0)

    def test_standalone_mode_enforces_host_validation(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            cdir = Path(td)
            srv, t = self._start_server(cdir, upstream_url=None, fallback_upstream_url=None)
            self.assertFalse(srv.proxy_enabled)
            try:
                # Non-loopback Host header must be rejected with 403 even in standalone mode
                with socket.create_connection(("127.0.0.1", srv.bound_port), timeout=3.0) as s:
                    s.sendall(b"GET /api/health HTTP/1.1\r\nHost: evil.example.com\r\nConnection: close\r\n\r\n")
                    chunks = []
                    while True:
                        part = s.recv(4096)
                        if not part:
                            break
                        chunks.append(part)
                    raw = b"".join(chunks)
                self.assertIn(b"403", raw.splitlines()[0])
                self.assertIn(b"forbidden_host", raw)

                # Valid loopback Host succeeds
                conn = http.client.HTTPConnection("127.0.0.1", srv.bound_port, timeout=3.0)
                try:
                    conn.request("GET", "/api/health")
                    resp = conn.getresponse()
                    payload = json.loads(resp.read().decode("utf-8"))
                    self.assertEqual(resp.status, 200)
                    self.assertTrue(payload["ok"])
                finally:
                    conn.close()
            finally:
                self._stop_server(srv, t)

    def test_sse_reuses_snapshot_cache_without_force_true(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            cdir = Path(td)
            srv, t = self._start_server(cdir, active_interval=0.05)
            force_flags: List[bool] = []
            orig_get = srv.cache.get

            def _spy_get(force: bool = False) -> Tuple[Dict[str, Any], str]:
                force_flags.append(bool(force))
                return orig_get(force=force)

            srv.cache.get = _spy_get  # type: ignore[method-assign]
            try:
                conn = http.client.HTTPConnection("127.0.0.1", srv.bound_port, timeout=3.0)
                try:
                    conn.request("GET", "/_task_radar/api/stream")
                    resp = conn.getresponse()
                    self.assertEqual(resp.status, 200)
                    # Read initial SSE event lines
                    buf = b""
                    while b"\n\n" not in buf:
                        chunk = resp.read1(1024)
                        if not chunk:
                            break
                        buf += chunk
                    # Allow at least 2 loop ticks to call cache.get
                    time.sleep(0.18)
                finally:
                    conn.close()
            finally:
                self._stop_server(srv, t)

            self.assertGreaterEqual(len(force_flags), 2)
            self.assertTrue(all(f is False for f in force_flags), f"SSE called force=True: {force_flags}")

    def test_no_collie_plugin_refresh_subprocess_calls(self) -> None:
        for fname in ("server.py", "collector.py", "status.py", "runtime_probe.py"):
            src = (PLUGIN_DIR / fname).read_text(encoding="utf-8")
            self.assertNotIn("--refresh", src)

    def test_native_bypass_query_skips_injection(self) -> None:
        class _HtmlUpstream(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                pass

            def do_GET(self) -> None:
                body = b"<!DOCTYPE html><html><head><title>Hub</title></head><body><main>ok</main></body></html>"
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        up = HTTPServer(("127.0.0.1", 0), _HtmlUpstream)
        up_port = up.server_address[1]
        up_t = threading.Thread(target=up.serve_forever, daemon=True)
        up_t.start()
        try:
            with tempfile.TemporaryDirectory() as td:
                srv, t = self._start_server(Path(td), upstream_url=f"http://127.0.0.1:{up_port}")
                try:
                    conn = http.client.HTTPConnection("127.0.0.1", srv.bound_port, timeout=3.0)
                    try:
                        conn.request("GET", "/?native=1")
                        r_native = conn.getresponse()
                        b_native = r_native.read()
                        self.assertEqual(r_native.status, 200)
                        self.assertNotIn(b"/_task_radar/static/inject.js", b_native)

                        conn.request("GET", "/")
                        r_norm = conn.getresponse()
                        b_norm = r_norm.read()
                        self.assertEqual(r_norm.status, 200)
                        self.assertIn(b"/_task_radar/static/inject.js?v=0.9.4", b_norm)
                    finally:
                        conn.close()
                finally:
                    self._stop_server(srv, t)
        finally:
            up.shutdown()
            up.server_close()
            up_t.join(timeout=2.0)


class TestRuntimeProbeAndStatus(unittest.TestCase):
    def test_macos_ps_parsing_preserves_spaces_in_paths(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            base = Path(td) / "dir with spaces"
            plugin_sub = base / "my plugin"
            data_sub = base / "data folder"
            plugin_sub.mkdir(parents=True)
            data_sub.mkdir(parents=True)
            script = plugin_sub / "server.py"
            script.write_text("# mock\n", encoding="utf-8")

            uid = os.getuid()
            fake_ps_out = (
                f"  {uid} S    /usr/local/bin/python3 -I {script} "
                f"--serve --port 17799 --data-dir {data_sub} --collie-dir {base}\n"
            )
            mock_res = subprocess.CompletedProcess(args=[], returncode=0, stdout=fake_ps_out, stderr="")
            orig_is_dir = Path.is_dir

            def _fake_is_dir(p: Path) -> bool:
                if str(p) == "/proc":
                    return False
                return orig_is_dir(p)

            with (
                mock.patch.object(Path, "is_dir", _fake_is_dir),
                mock.patch.object(runtime_probe, "is_pid_running", return_value=True),
                mock.patch.object(subprocess, "run", return_value=mock_res),
            ):
                self.assertTrue(
                    runtime_probe.is_task_radar_process(
                        4242,
                        expected_data_dir=data_sub,
                        expected_script=script,
                    )
                )

    def test_macos_ps_rejects_mismatched_real_uid_primary_and_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            base = Path(td) / "space dir"
            base.mkdir(parents=True)
            script = base / "server.py"
            script.write_text("# mock\n", encoding="utf-8")
            other_uid = os.getuid() + 999
            orig_is_dir = Path.is_dir

            def _fake_is_dir(p: Path) -> bool:
                if str(p) == "/proc":
                    return False
                return orig_is_dir(p)

            # Case 1: primary `ps -ww` returns other UID -> rejected
            res_primary = subprocess.CompletedProcess(
                args=[],
                returncode=0,
                stdout=f"{other_uid} S /usr/bin/python3 -I {script} --serve --data-dir {base}\n",
                stderr="",
            )
            with (
                mock.patch.object(Path, "is_dir", _fake_is_dir),
                mock.patch.object(runtime_probe, "is_pid_running", return_value=True),
                mock.patch.object(subprocess, "run", return_value=res_primary),
            ):
                self.assertFalse(
                    runtime_probe.is_task_radar_process(
                        4242,
                        expected_data_dir=base,
                        expected_script=script,
                    )
                )

            # Case 2: primary `ps -ww` fails -> fallback queries `ps -p <pid> -o uid=` and rejects other UID
            def _fallback_ps(cmd: List[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
                if "-ww" in cmd:
                    return subprocess.CompletedProcess(args=cmd, returncode=1, stdout="", stderr="err")
                if "uid=" in cmd:
                    return subprocess.CompletedProcess(args=cmd, returncode=0, stdout=f" {other_uid}\n", stderr="")
                if "command=" in cmd:
                    return subprocess.CompletedProcess(
                        args=cmd,
                        returncode=0,
                        stdout=f"/usr/bin/python3 -I {script} --serve --data-dir {base}\n",
                        stderr="",
                    )
                return subprocess.CompletedProcess(args=cmd, returncode=0, stdout="S\n", stderr="")

            with (
                mock.patch.object(Path, "is_dir", _fake_is_dir),
                mock.patch.object(runtime_probe, "is_pid_running", return_value=True),
                mock.patch.object(subprocess, "run", side_effect=_fallback_ps),
            ):
                self.assertFalse(
                    runtime_probe.is_task_radar_process(
                        4242,
                        expected_data_dir=base,
                        expected_script=script,
                    )
                )

    def test_status_py_stopped_exits_3_without_web_url(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            env = dict(os.environ)
            env["HOME"] = td
            env["COLLIE_DIR"] = str(Path(td) / ".collie")
            env.pop("COLLIE_HOME", None)
            env.pop("COLLIE_CONFIG_FILE", None)
            unused_port = _pick_unused_loopback_port()
            cfg_dir = Path(td) / ".collie" / "task-radar"
            cfg_dir.mkdir(parents=True)
            (cfg_dir / "config.json").write_text(json.dumps({"listen_port": unused_port}), encoding="utf-8")

            res = subprocess.run(
                [sys.executable, "-I", str(PLUGIN_DIR / "status.py")],
                capture_output=True,
                text=True,
                env=env,
                timeout=5.0,
            )
            self.assertEqual(res.returncode, 3)
            data = json.loads(res.stdout.strip())
            self.assertEqual(data["state"], "stopped")
            self.assertNotIn("web_url", data)
            self.assertEqual(data["version"], "0.9.4")


class TestFrontendAndManifestHygiene(unittest.TestCase):
    def test_manifest_config_and_layout_conventions(self) -> None:
        manifest = json.loads((PLUGIN_DIR / "plugin.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["schema_version"], 2)
        self.assertEqual(manifest["version"], "0.9.4")
        self.assertEqual(manifest["name"], "Flock Overview (Task Radar)")
        self.assertNotIn("web_url", manifest)
        self.assertEqual(manifest["permissions"]["access"], "read_write")
        self.assertEqual(manifest["permissions"]["write_confirmation"], "none")
        schema_keys = [item["key"] for item in manifest["config_schema"]]
        self.assertNotIn("theme", schema_keys)

        cfg_example = json.loads((PLUGIN_DIR / "config.example.json").read_text(encoding="utf-8"))
        self.assertNotIn("theme", cfg_example)

        # Shared repo root LICENSE only (no per-plugin LICENSE) and no binary GIFs inside plugin/
        self.assertFalse((PLUGIN_DIR / "LICENSE").exists())
        self.assertEqual(list(PLUGIN_DIR.rglob("*.gif")), [])

        # All versioned modules aligned at 0.9.4
        self.assertEqual(collector.__version__, "0.9.4")
        self.assertEqual(server.__version__, "0.9.4")
        self.assertEqual(status.DEFAULT_VERSION, "0.9.4")

    def test_js_syntax_and_security_hygiene(self) -> None:
        sidebar_js = (STATIC_DIR / "sidebar.js").read_text(encoding="utf-8")
        inject_js = (STATIC_DIR / "inject.js").read_text(encoding="utf-8")
        physics_js = (STATIC_DIR / "physics_engine.js").read_text(encoding="utf-8")

        # Zero postMessage(..., "*") anywhere
        self.assertIsNone(re.search(r'postMessage\s*\([^)]*,\s*["\']\*["\']\s*\)', sidebar_js))
        self.assertIsNone(re.search(r'postMessage\s*\([^)]*,\s*["\']\*["\']\s*\)', inject_js))

        # Strict postMessage origin & source checks
        self.assertIn("ev.origin !== window.location.origin || ev.source !== window.parent", sidebar_js)
        self.assertIn("ev.source !== iframeEl.contentWindow", inject_js)
        self.assertIn("ev.origin !== expectedOrigin", inject_js)
        self.assertNotIn("ev.origin && ev.origin !==", inject_js)

        # Zero unrestricted ?snapshot= URL fetching
        self.assertNotIn('params.get("snapshot")', sidebar_js)
        self.assertNotIn("snapshot=", sidebar_js)

        # NodeList.find fixed via Array.from(...).find
        self.assertIn("Array.from(dom.pipeNodes.querySelectorAll", sidebar_js)
        self.assertIn("Array.from(dom.archiveList.querySelectorAll", sidebar_js)
        self.assertIsNone(re.search(r"querySelectorAll\([^)]*\)\s*\.find\s*\(", sidebar_js))

        # CSS.escape, prefers-reduced-motion, no whole-body MutationObserver
        self.assertIn("CSS.escape", inject_js)
        self.assertIn("prefers-reduced-motion: reduce", sidebar_js)
        self.assertNotIn("obs.observe(document.body", inject_js)
        self.assertNotIn("bodyObs.observe(doc.body", inject_js)

        # Dead/demo/coupled code pruned
        self.assertNotIn("buildDemoSnapshot", sidebar_js)
        self.assertNotIn("DEMO_FLOW_SEQUENCE", sidebar_js)
        self.assertNotIn("DEMO_FLOW_SEQUENCE", physics_js)
        self.assertNotIn("createJellySpring", physics_js)
        self.assertNotIn("createSloshOscillator", physics_js)
        self.assertNotIn("createBubbleEngine", physics_js)
        self.assertNotIn("topic-lanes", inject_js)
        self.assertNotIn("topic-lanes", sidebar_js)
        self.assertNotIn("readCollieThreadsDom", inject_js)
        self.assertNotIn("pushDomSyncToIframe", inject_js)
        self.assertNotIn("syncDomTopics", inject_js)

        # Node syntax check & behavioral smoke test when node is installed
        node_bin = shutil.which("node")
        if node_bin:
            for js_file in ("physics_engine.js", "inject.js", "sidebar.js"):
                res = subprocess.run(
                    [node_bin, "--check", str(STATIC_DIR / js_file)],
                    capture_output=True,
                    text=True,
                    timeout=5.0,
                )
                self.assertEqual(res.returncode, 0, f"node --check failed for {js_file}: {res.stderr}")

            # Verify physics_engine.js herding & diff exports + inject.js postMessage/CSS.escape behavior
            js_probe = (
                f"const P = require({json.dumps(str(STATIC_DIR / 'physics_engine.js'))});"
                f"const I = require({json.dumps(str(STATIC_DIR / 'inject.js'))});"
                "if (typeof P.createJellySpring !== 'undefined') process.exit(10);"
                "if (typeof P.diffTopicBuckets !== 'function') process.exit(11);"
                "const d = P.diffTopicBuckets(new Map([['t1',{id:'t1',title:'A',bucket:'running'}]]),"
                "  [{id:'t1',title:'A',bucket:'done_unarchived'}]);"
                "if (d.transitions.length !== 1 || d.transitions[0].to !== 'done') process.exit(12);"
                "const slots = P.computeMeadowSheepSlots('running', 12);"
                "if (slots.rendered !== 10 || slots.overflow !== 2) process.exit(13);"
                "if (!I.isNativeBypassUrl('?native=1')) process.exit(14);"
                "if (I.PLUGIN_VERSION !== '0.9.4') process.exit(15);"
                "if (typeof I.readCollieThreadsDom !== 'undefined') process.exit(16);"
                "console.log('JS_OK');"
            )
            res = subprocess.run([node_bin, "-e", js_probe], capture_output=True, text=True, timeout=5.0)
            self.assertEqual(res.returncode, 0, f"JS runtime check failed: {res.stderr}")
            self.assertIn("JS_OK", res.stdout)


if __name__ == "__main__":
    unittest.main()

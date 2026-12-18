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
from http.server import BaseHTTPRequestHandler, HTTPServer, ThreadingHTTPServer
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

    def test_active_turn_tids_over_999_chunked_safely(self) -> None:
        """P1-3 regression: >999 trigger IDs in kv['router_active_turn'].triggers are chunked <= 400."""
        with tempfile.TemporaryDirectory() as td:
            cdir = Path(td)
            now = 1_800_005_000.0
            db_path = cdir / "herd.db"
            conn = sqlite3.connect(str(db_path))
            try:
                conn.execute("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)")
                conn.execute("CREATE TABLE approval_tokens (entry_id TEXT, status TEXT, expires_at TEXT, token TEXT)")
                conn.execute(
                    "CREATE TABLE triggers ("
                    "id TEXT PRIMARY KEY, n INTEGER NOT NULL, at INTEGER NOT NULL, "
                    "status TEXT NOT NULL, source TEXT NOT NULL, thread TEXT NOT NULL, data TEXT NOT NULL)"
                )
                conn.execute("CREATE TABLE workers (name TEXT PRIMARY KEY, created_at INTEGER, label TEXT, data TEXT)")
                conn.execute("CREATE TABLE timers (id TEXT PRIMARY KEY, data TEXT)")
                conn.execute(
                    "CREATE TABLE entries ("
                    "n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, at INTEGER, thread TEXT, topic TEXT, data TEXT)"
                )
                total = 1050
                tids = [f"t_bulk_{i}" for i in range(total)]
                conn.execute(
                    "INSERT INTO kv (k, v) VALUES (?, ?)",
                    (
                        "router_active_turn",
                        json.dumps(
                            {
                                "asked_at": collector._format_iso_local(now - 30),
                                "pane_id": "wB1:p1",
                                "triggers": tids,
                            }
                        ),
                    ),
                )
                last_tid = tids[-1]
                conn.execute(
                    "INSERT INTO entries (n, id, at, thread, topic, data) VALUES (?, ?, ?, ?, ?, ?)",
                    (
                        10,
                        "e_bulk_target",
                        int(now - 30),
                        "chat:main",
                        "BulkActiveTurnTopic",
                        json.dumps({"id": "e_bulk_target", "role": "user", "topic": "BulkActiveTurnTopic", "text": "go"}),
                    ),
                )
                conn.execute(
                    "INSERT INTO triggers (id, n, at, status, source, thread, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (
                        last_tid,
                        1050,
                        int(now - 30),
                        "delivered",
                        "chat",
                        "chat:main",
                        json.dumps(
                            {
                                "id": last_tid,
                                "source": "chat",
                                "topic": "BulkActiveTurnTopic",
                                "entry": "e_bulk_target",
                                "ref": "e_bulk_target",
                                "status": "delivered",
                            }
                        ),
                    ),
                )
                conn.commit()
            finally:
                conn.close()

            snap = collector.collect_snapshot(cdir, now_ts=now)
            self.assertFalse(snap.get("degraded"))
            by_t = {t["topic"]: t for t in snap["topics"]}
            self.assertIn("BulkActiveTurnTopic", by_t)
            self.assertTrue(by_t["BulkActiveTurnTopic"]["router_busy"])
            self.assertEqual(by_t["BulkActiveTurnTopic"]["bucket"], "running")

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
                self.assertEqual(degraded_snap["pulse"]["running_tasks_count"], 0)
                self.assertEqual(degraded_snap["pulse"]["router_busy_count"], 0)
                self.assertEqual(set(degraded_snap["pulse"].keys()), set(snap["pulse"].keys()))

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

    def test_direct_24h_sql_retains_deep_active_topics_with_full_latest_entry_id_and_events(self) -> None:
        self.assertFalse(hasattr(collector, "RECENT_MAIN_WINDOW_ENTRIES"))
        with tempfile.TemporaryDirectory() as td:
            cdir = Path(td)
            now = 1_800_000_000.0
            conn = _init_minimal_herd_db(cdir / "herd.db")
            try:
                # An active topic inside the 12h cooldown window, followed by 700 newer chat:main entries
                # (exceeds both the legacy 600-entry window and the 320-entry global feed scan).
                conn.execute(
                    "INSERT INTO entries (id, at, thread, topic, data) VALUES (?, ?, ?, ?, ?)",
                    (
                        "e_deep_1",
                        int(now - 10 * 3600),
                        "chat:main",
                        "DeepActive24hTopic",
                        json.dumps({"id": "e_deep_1", "role": "collie", "topic": "DeepActive24hTopic", "text": "Initial deep milestone."}),
                    ),
                )
                conn.execute(
                    "INSERT INTO entries (id, at, thread, topic, data) VALUES (?, ?, ?, ?, ?)",
                    (
                        "e_deep_2",
                        int(now - 9 * 3600),
                        "chat:main",
                        "DeepActive24hTopic",
                        json.dumps({"id": "e_deep_2", "role": "collie", "topic": "DeepActive24hTopic", "text": "Wrapped up cleanly at depth 700."}),
                    ),
                )
                # Older topics outside the 12h cooldown cutoff (15h and 30h ago)
                conn.execute(
                    "INSERT INTO entries (id, at, thread, topic, data) VALUES (?, ?, ?, ?, ?)",
                    (
                        "e_expired_15h",
                        int(now - 15 * 3600),
                        "chat:main",
                        "Expired15hTopic",
                        json.dumps({"id": "e_expired_15h", "role": "collie", "topic": "Expired15hTopic", "text": "Older than 12h."}),
                    ),
                )
                conn.execute(
                    "INSERT INTO entries (id, at, thread, topic, data) VALUES (?, ?, ?, ?, ?)",
                    (
                        "e_expired_30h",
                        int(now - 30 * 3600),
                        "chat:main",
                        "Expired30hTopic",
                        json.dumps({"id": "e_expired_30h", "role": "collie", "topic": "Expired30hTopic", "text": "Older than 24h."}),
                    ),
                )
                conn.executemany(
                    "INSERT INTO entries (id, at, thread, topic, data) VALUES (?, ?, ?, ?, ?)",
                    [
                        (
                            f"e_busy_{i}",
                            int(now - 3600 + i),
                            "chat:main",
                            "BusyRecentTopic",
                            json.dumps({"id": f"e_busy_{i}", "role": "collie", "topic": "BusyRecentTopic", "text": f"Turn {i}"}),
                        )
                        for i in range(700)
                    ],
                )
                conn.commit()
            finally:
                conn.close()

            tasks_dir = cdir / "router" / "memory" / "tasks"
            tasks_dir.mkdir(parents=True, exist_ok=True)
            (tasks_dir / "dormant-backlog.md").write_text(
                "# DormantBacklogTopic\n"
                "- Goal: Long-term parked item\n"
                "- Status:\n"
                "  - `[ ]` Waiting on future milestone\n"
                "- Next: 暂缓观察\n",
                encoding="utf-8",
            )

            snap = collector.collect_snapshot(cdir, now_ts=now)
            by_topic = {t["topic"]: t for t in snap["topics"]}

            # Active topic within 12h at depth >700 MUST stay in done_unarchived with full latest_entry_id & recent_events
            self.assertEqual(by_topic["DeepActive24hTopic"]["bucket"], "done_unarchived")
            self.assertEqual(by_topic["DeepActive24hTopic"]["latest_entry_id"], "e_deep_2")
            deep_events = by_topic["DeepActive24hTopic"]["notebook"]["recent_events"]
            self.assertGreaterEqual(len(deep_events), 1)
            self.assertEqual(deep_events[0]["entry_id"], "e_deep_2")
            self.assertIn("Wrapped up cleanly at depth 700", deep_events[0]["summary"])

            self.assertEqual(by_topic["BusyRecentTopic"]["bucket"], "done_unarchived")
            self.assertEqual(by_topic["BusyRecentTopic"]["latest_entry_id"], "e_busy_699")
            # Outside 12h cutoff and dormant tasks/*.md MUST stay in archived
            self.assertEqual(by_topic["Expired15hTopic"]["bucket"], "archived")
            self.assertEqual(by_topic["Expired30hTopic"]["bucket"], "archived")
            self.assertEqual(by_topic["DormantBacklogTopic"]["bucket"], "archived")
            self.assertEqual(snap["counts"]["done_unarchived"], 2)

    def test_older_pinned_pending_open_task_and_active_dep_topics_never_starved_of_latest_entry_id_or_events(
        self,
    ) -> None:
        """P0-5 regression: older pinned_topics, open pending cards, open tasks, and active-dep pinned topics
        outside the 24h window MUST receive their true latest_entry_id and recent_events even when newer
        noisy topics have >600 entries."""
        with tempfile.TemporaryDirectory() as td:
            cdir = Path(td)
            now = 1_800_020_000.0
            conn = _init_minimal_herd_db(cdir / "herd.db")
            try:
                conn.execute(
                    "INSERT INTO kv (k, v) VALUES (?, ?)",
                    ("pinned_topics", json.dumps(["TopicPinnedOld"])),
                )
                # 4 older tracked topics (>24h old)
                older_entries = [
                    # 1) Explicitly pinned topic (10 days old)
                    ("e_pin_1", int(now - 10 * 86400 - 60), "chat:main", "TopicPinnedOld", "collie", "Pinned milestone 1"),
                    ("e_pin_2", int(now - 10 * 86400), "chat:main", "TopicPinnedOld", "collie", "Pinned milestone 2"),
                    # 2) Open pending approval card topic (12 days old, with newer follow-up entry)
                    ("e_pend_1", int(now - 12 * 86400 - 60), "chat:main", "TopicPendingOld", "collie", "Need old approval"),
                    ("e_pend_2", int(now - 12 * 86400), "chat:main", "TopicPendingOld", "user", "Still awaiting sign-off"),
                    # 3) Open task topic (9 days old)
                    ("e_task_1", int(now - 9 * 86400 - 60), "chat:main", "TopicOpenTaskOld", "collie", "Task kickoff"),
                    ("e_task_2", int(now - 9 * 86400), "chat:main", "TopicOpenTaskOld", "collie", "Task partial progress"),
                    # 4) Active-dep pinned upstream topic (3 days old, within 7d lookback but outside 24h)
                    ("e_dep_1", int(now - 3 * 86400 - 60), "chat:main", "TopicActiveDepOld", "collie", "Upstream schema v1"),
                    ("e_dep_2", int(now - 3 * 86400), "chat:main", "TopicActiveDepOld", "collie", "Upstream schema ready"),
                    # Downstream active topic depending on TopicActiveDepOld
                    ("e_down_1", int(now - 1800), "chat:main", "TopicActiveDownstream", "user", "Implement consumer"),
                ]
                for eid, ats, thr, top, role, txt in older_entries:
                    payload: Dict[str, Any] = {"id": eid, "role": role, "topic": top, "text": txt}
                    if eid == "e_pend_1":
                        payload["options"] = [{"label": "Approve"}, {"label": "Reject"}]
                    conn.execute(
                        "INSERT INTO entries (id, at, thread, topic, data) VALUES (?, ?, ?, ?, ?)",
                        (eid, ats, thr, top, json.dumps(payload)),
                    )

                # Two noisy topics from 8h-10h ago with 400 entries each (800 > old shared LIMIT 600!)
                for noise_idx, (ntopic, base_t) in enumerate(
                    (("NoisyTopicA", int(now - 10 * 3600)), ("NoisyTopicB", int(now - 8 * 3600)))
                ):
                    conn.executemany(
                        "INSERT INTO entries (id, at, thread, topic, data) VALUES (?, ?, ?, ?, ?)",
                        [
                            (
                                f"e_noise_{noise_idx}_{i}",
                                base_t + i,
                                "chat:main",
                                ntopic,
                                json.dumps({"id": f"e_noise_{noise_idx}_{i}", "role": "collie", "topic": ntopic, "text": f"Noise {i}"}),
                            )
                            for i in range(400)
                        ],
                    )

                # 350 newest entries on SuperBusyNow so global LIMIT 320 only sees SuperBusyNow
                conn.executemany(
                    "INSERT INTO entries (id, at, thread, topic, data) VALUES (?, ?, ?, ?, ?)",
                    [
                        (
                            f"e_now_{i}",
                            int(now - 600 + i),
                            "chat:main",
                            "SuperBusyNow",
                            json.dumps({"id": f"e_now_{i}", "role": "collie", "topic": "SuperBusyNow", "text": f"Live {i}"}),
                        )
                        for i in range(350)
                    ],
                )

                # Live worker on TopicActiveDownstream so TopicActiveDepOld gets Rule 1 active-dep pin
                conn.execute(
                    "INSERT INTO workers (name, created_at, label, data) VALUES (?, ?, ?, ?)",
                    (
                        "hub-live-consumer",
                        int(now - 600),
                        "Consumer build",
                        json.dumps(
                            {
                                "name": "hub-live-consumer",
                                "kind": "codex",
                                "status": "working",
                                "topic": "TopicActiveDownstream",
                                "label": "Consumer build",
                                "created_at": collector._format_iso_local(now - 600),
                            }
                        ),
                    ),
                )
                conn.commit()
            finally:
                conn.close()

            tasks_dir = cdir / "router" / "memory" / "tasks"
            tasks_dir.mkdir(parents=True, exist_ok=True)
            (tasks_dir / "open-old.md").write_text(
                "# TopicOpenTaskOld\n"
                "- Goal: Complete older tracked task\n"
                "- Status:\n"
                "  - `[~]` Running verification\n"
                "- Next: Finish rollout checks\n",
                encoding="utf-8",
            )
            (tasks_dir / "downstream.md").write_text(
                "# TopicActiveDownstream\n"
                "- Depends on: TopicActiveDepOld\n"
                "- Goal: Integrate upstream schema\n"
                "- Status:\n"
                "  - `[~]` Integrating\n",
                encoding="utf-8",
            )

            snap = collector.collect_snapshot(cdir, now_ts=now)
            self.assertFalse(snap.get("degraded"))
            by_t = {t["topic"]: t for t in snap["topics"]}

            # ALL 4 older topics MUST have their exact latest_entry_id and non-empty recent_events!
            self.assertEqual(by_t["TopicPinnedOld"]["bucket"], "done_unarchived")
            self.assertTrue(by_t["TopicPinnedOld"]["pinned"])
            self.assertEqual(by_t["TopicPinnedOld"]["latest_entry_id"], "e_pin_2")
            self.assertEqual(by_t["TopicPinnedOld"]["notebook"]["recent_events"][0]["entry_id"], "e_pin_2")

            self.assertEqual(by_t["TopicPendingOld"]["bucket"], "pending")
            self.assertEqual(by_t["TopicPendingOld"]["latest_entry_id"], "e_pend_2")
            self.assertEqual(by_t["TopicPendingOld"]["notebook"]["recent_events"][0]["entry_id"], "e_pend_2")

            self.assertEqual(by_t["TopicOpenTaskOld"]["latest_entry_id"], "e_task_2")
            self.assertEqual(by_t["TopicOpenTaskOld"]["notebook"]["recent_events"][0]["entry_id"], "e_task_2")

            self.assertEqual(by_t["TopicActiveDepOld"]["bucket"], "done_unarchived")
            self.assertTrue(by_t["TopicActiveDepOld"]["pinned_by_active_dep"])
            self.assertEqual(by_t["TopicActiveDepOld"]["latest_entry_id"], "e_dep_2")
            self.assertEqual(by_t["TopicActiveDepOld"]["notebook"]["recent_events"][0]["entry_id"], "e_dep_2")

            # Noisy recent topics also remain intact
            self.assertEqual(by_t["NoisyTopicA"]["latest_entry_id"], "e_noise_0_399")
            self.assertEqual(by_t["NoisyTopicB"]["latest_entry_id"], "e_noise_1_399")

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

    def test_router_active_turn_and_queued_trigger_classify_topic_as_running_without_stale_false_positives(
        self,
    ) -> None:
        """Bug 2 regression: active Router turn / queued trigger classifies topic as running ('Collie 处理中'),
        while answered, completed, old delivered, candidate, and stale triggers do NOT cause false positives."""
        with tempfile.TemporaryDirectory() as td:
            cdir = Path(td)
            now = 1_800_050_000
            asked_iso = collector._format_iso_local(now - 20)
            db_path = cdir / "herd.db"
            conn = sqlite3.connect(str(db_path))
            try:
                conn.execute("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)")
                conn.execute(
                    "CREATE TABLE approval_tokens (entry_id TEXT, status TEXT, expires_at TEXT, token TEXT)"
                )
                conn.execute(
                    "CREATE TABLE triggers ("
                    "id TEXT PRIMARY KEY, n INTEGER NOT NULL, at INTEGER NOT NULL, "
                    "status TEXT NOT NULL, source TEXT NOT NULL, thread TEXT NOT NULL, data TEXT NOT NULL)"
                )
                conn.execute(
                    "CREATE TABLE workers (name TEXT PRIMARY KEY, created_at INTEGER, label TEXT, data TEXT)"
                )
                conn.execute("CREATE TABLE timers (id TEXT PRIMARY KEY, data TEXT)")
                conn.execute(
                    "CREATE TABLE entries ("
                    "n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, at INTEGER, thread TEXT, topic TEXT, data TEXT)"
                )

                # One active worker on WorkerTopic (so active workers = 1)
                conn.execute(
                    "INSERT INTO workers (name, created_at, label, data) VALUES (?, ?, ?, ?)",
                    (
                        "hub-active-worker",
                        now - 120,
                        "Active worker",
                        json.dumps(
                            {
                                "name": "hub-active-worker",
                                "status": "working",
                                "topic": "WorkerTopic",
                                "created_at": now - 120,
                            }
                        ),
                    ),
                )

                # Base recent chat:main entries across topics
                entries_seed = [
                    (100, "e100", now - 90, "chat:main", "TopicAnswered", {"id": "e100", "role": "user", "topic": "TopicAnswered", "text": "check status"}),
                    (101, "e101", now - 60, "chat:main", "TopicThinking", {"id": "e101", "role": "user", "topic": "TopicThinking", "text": "investigate latency"}),
                    # Collie already replied to TopicAnswered after deliver_after=100
                    (102, "e102", now - 40, "chat:main", "TopicAnswered", {"id": "e102", "role": "collie", "topic": "TopicAnswered", "re": {"entry": "e100"}, "text": "all green"}),
                    (103, "e103", now - 180, "chat:main", "TopicOldDelivered", {"id": "e103", "role": "collie", "topic": "TopicOldDelivered", "text": "completed earlier"}),
                    (104, "e104", now - 50, "chat:main", "TopicEntryResolved", {"id": "e104", "role": "user", "topic": "TopicEntryResolved", "text": "please check"}),
                    (105, "e105", now - 30, "chat:main", "TopicPendingAndBusy", {"id": "e105", "role": "collie", "topic": "TopicPendingAndBusy", "text": "approve?", "options": [{"label": "Go"}]}),
                    (106, "e106", now - 25, "chat:main", "TopicQueued", {"id": "e106", "role": "user", "topic": "TopicQueued", "text": "queued follow-up"}),
                    (107, "e107", now - 7200, "chat:main", "TopicStaleQueued", {"id": "e107", "role": "user", "topic": "TopicStaleQueued", "text": "old"}),
                    (108, "e108", now - 30, "chat:main", "TopicCandidate", {"id": "e108", "role": "user", "topic": "TopicCandidate", "text": "webhook"}),
                ]
                for n_val, eid, at_v, thr, top, payload in entries_seed:
                    conn.execute(
                        "INSERT INTO entries (n, id, at, thread, topic, data) VALUES (?, ?, ?, ?, ?, ?)",
                        (n_val, eid, at_v, thr, top, json.dumps(payload)),
                    )

                triggers_seed = [
                    # In router_active_turn, already answered (n=102 > deliver_after 100)
                    ("t10", 100, now - 90, "delivered", "chat", "chat:main", {"id": "t10", "source": "chat", "topic": "TopicAnswered", "entry": "e100", "status": "delivered"}),
                    # In router_active_turn, NOT yet answered (no role=collie entry with n > 101)
                    ("t11", 101, now - 60, "delivered", "chat", "chat:main", {"id": "t11", "source": "chat", "topic": "TopicThinking", "entry": "e101", "status": "delivered"}),
                    # Queued trigger waiting for Router delivery
                    ("t12", 106, now - 25, "queued", "chat", "chat:main", {"id": "t12", "source": "chat", "topic": "TopicQueued", "entry": "e106", "status": "queued"}),
                    # Queued trigger with empty topic in JSON -> resolved via entries.id='e104'
                    ("t13", 104, now - 50, "queued", "chat", "chat:main", {"id": "t13", "source": "chat", "topic": "", "entry": "e104", "status": "queued"}),
                    # Old delivered trigger NOT in router_active_turn -> MUST NOT be running
                    ("t14", 103, now - 180, "delivered", "chat", "chat:main", {"id": "t14", "source": "chat", "topic": "TopicOldDelivered", "entry": "e103", "status": "delivered"}),
                    # Stale queued trigger (> 30m old) -> MUST NOT be running
                    ("t15", 107, now - 7200, "queued", "chat", "chat:main", {"id": "t15", "source": "chat", "topic": "TopicStaleQueued", "entry": "e107", "status": "queued"}),
                    # Policy candidate trigger -> MUST NOT be running
                    ("t16", 108, now - 30, "queued", "webhook", "chat:main", {"id": "t16", "source": "webhook", "topic": "TopicCandidate", "action": "candidate", "status": "queued"}),
                    # Pending approval topic also queued -> priority requires_action > running
                    ("t17", 109, now - 15, "queued", "chat", "chat:main", {"id": "t17", "source": "chat", "topic": "TopicPendingAndBusy", "entry": "e105", "status": "queued"}),
                ]
                for tid, n_v, at_v, st_v, src_v, thr_v, payload in triggers_seed:
                    conn.execute(
                        "INSERT INTO triggers (id, n, at, status, source, thread, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
                        (tid, n_v, at_v, st_v, src_v, thr_v, json.dumps(payload)),
                    )

                conn.execute(
                    "INSERT INTO kv (k, v) VALUES (?, ?)",
                    ("pending_ids", json.dumps(["e105"])),
                )
                conn.execute(
                    "INSERT INTO kv (k, v) VALUES (?, ?)",
                    (
                        "router_active_turn",
                        json.dumps(
                            {
                                "asked_at": asked_iso,
                                "pane_id": "wR1:p1",
                                "triggers": ["t10", "t11"],
                                "deliver_after": {"t10": 100, "t11": 101},
                            }
                        ),
                    ),
                )
                conn.commit()

                snap1 = collector.collect_snapshot(cdir, now_ts=now)
                by_topic1 = {t["topic"]: t for t in snap1["topics"]}
                fp1 = collector.snapshot_fingerprint(snap1)

                # Running topics: WorkerTopic + TopicThinking + TopicQueued + TopicEntryResolved = 4
                self.assertEqual(snap1["counts"]["running"], 4)
                self.assertEqual(snap1["counts"]["pending"], 1)

                self.assertEqual(by_topic1["WorkerTopic"]["bucket"], "running")
                self.assertFalse(by_topic1["WorkerTopic"]["router_busy"])

                self.assertEqual(by_topic1["TopicThinking"]["bucket"], "running")
                self.assertEqual(by_topic1["TopicThinking"]["state"], "running")
                self.assertTrue(by_topic1["TopicThinking"]["router_busy"])
                self.assertEqual(by_topic1["TopicThinking"]["router_busy_cue"], "Collie 处理中")

                self.assertEqual(by_topic1["TopicQueued"]["bucket"], "running")
                self.assertTrue(by_topic1["TopicQueued"]["router_busy"])
                self.assertEqual(by_topic1["TopicQueued"]["router_busy_cue"], "Collie 处理中")

                self.assertEqual(by_topic1["TopicEntryResolved"]["bucket"], "running")
                self.assertTrue(by_topic1["TopicEntryResolved"]["router_busy"])

                # Non-running controls: answered, old delivered, stale queued, candidate, pending-priority
                self.assertEqual(by_topic1["TopicAnswered"]["bucket"], "done_unarchived")
                self.assertFalse(by_topic1["TopicAnswered"]["router_busy"])

                self.assertEqual(by_topic1["TopicOldDelivered"]["bucket"], "done_unarchived")
                self.assertFalse(by_topic1["TopicOldDelivered"]["router_busy"])

                self.assertEqual(by_topic1["TopicStaleQueued"]["bucket"], "done_unarchived")
                self.assertFalse(by_topic1["TopicStaleQueued"]["router_busy"])

                self.assertEqual(by_topic1["TopicCandidate"]["bucket"], "done_unarchived")
                self.assertFalse(by_topic1["TopicCandidate"]["router_busy"])

                self.assertEqual(by_topic1["TopicPendingAndBusy"]["bucket"], "pending")
                self.assertEqual(by_topic1["TopicPendingAndBusy"]["state"], "requires_action")

                # Phase 2: Collie replies to TopicThinking (n=110 > deliver_after 101) -> immediately exits running
                conn.execute(
                    "INSERT INTO entries (n, id, at, thread, topic, data) VALUES (?, ?, ?, ?, ?, ?)",
                    (
                        110,
                        "e110",
                        now - 5,
                        "chat:main",
                        "TopicThinking",
                        json.dumps({"id": "e110", "role": "collie", "topic": "TopicThinking", "re": {"entry": "e101"}, "text": "root cause found"}),
                    ),
                )
                conn.execute("UPDATE triggers SET status = 'delivered' WHERE id IN ('t12', 't13', 't17')")
                conn.commit()

                snap2 = collector.collect_snapshot(cdir, now_ts=now)
                by_topic2 = {t["topic"]: t for t in snap2["topics"]}
                fp2 = collector.snapshot_fingerprint(snap2)
                self.assertNotEqual(fp1, fp2)
                self.assertEqual(snap2["counts"]["running"], 1)
                self.assertEqual(by_topic2["TopicThinking"]["bucket"], "done_unarchived")
                self.assertFalse(by_topic2["TopicThinking"]["router_busy"])
                self.assertEqual(by_topic2["TopicQueued"]["bucket"], "done_unarchived")
                self.assertFalse(by_topic2["TopicQueued"]["router_busy"])

                # Phase 3: Orphaned router_active_turn where seen_panes.done_since[pane_id] >= asked_at -> NOT running
                conn.execute(
                    "INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)",
                    (
                        "router_active_turn",
                        json.dumps(
                            {
                                "asked_at": collector._format_iso_local(now - 30),
                                "pane_id": "wR1:p1",
                                "triggers": ["t14"],
                            }
                        ),
                    ),
                )
                conn.execute(
                    "INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)",
                    (
                        "seen_panes",
                        json.dumps({"done_since": {"wR1:p1": collector._format_iso_local(now - 10)}}),
                    ),
                )
                conn.commit()

                snap3 = collector.collect_snapshot(cdir, now_ts=now)
                by_topic3 = {t["topic"]: t for t in snap3["topics"]}
                self.assertEqual(snap3["counts"]["running"], 1)
                self.assertFalse(by_topic3["TopicOldDelivered"]["router_busy"])

                # Phase 4: Stale router_active_turn older than 30 min -> NOT running
                conn.execute("DELETE FROM kv WHERE k = 'seen_panes'")
                conn.execute(
                    "INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)",
                    (
                        "router_active_turn",
                        json.dumps(
                            {
                                "asked_at": collector._format_iso_local(now - 3600),
                                "pane_id": "wR1:p1",
                                "triggers": ["t14"],
                            }
                        ),
                    ),
                )
                conn.commit()

                snap4 = collector.collect_snapshot(cdir, now_ts=now)
                by_topic4 = {t["topic"]: t for t in snap4["topics"]}
                self.assertEqual(snap4["counts"]["running"], 1)
                self.assertFalse(by_topic4["TopicOldDelivered"]["router_busy"])
            finally:
                conn.close()

    def test_multi_trigger_active_turn_mid_turn_followup_and_topic_resolution_chain(self) -> None:
        """Bug A regression: mid-turn follow-up trigger stays busy when an earlier trigger on the same
        topic is replied to; topic resolution follows trigger.topic -> entry/re.entry -> ref -> thread,
        while untopicked system routines and brand-new untopicked chat:main root messages never hijack topics."""
        with tempfile.TemporaryDirectory() as td:
            cdir = Path(td)
            now = 1_800_060_000
            asked_iso = collector._format_iso_local(now - 90)
            db_path = cdir / "herd.db"
            conn = sqlite3.connect(str(db_path))
            try:
                conn.execute("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)")
                conn.execute(
                    "CREATE TABLE approval_tokens (entry_id TEXT, status TEXT, expires_at TEXT, token TEXT)"
                )
                conn.execute(
                    "CREATE TABLE triggers ("
                    "id TEXT PRIMARY KEY, n INTEGER NOT NULL, at INTEGER NOT NULL, "
                    "status TEXT NOT NULL, source TEXT NOT NULL, thread TEXT NOT NULL, data TEXT NOT NULL)"
                )
                conn.execute(
                    "CREATE TABLE workers (name TEXT PRIMARY KEY, created_at INTEGER, label TEXT, data TEXT)"
                )
                conn.execute("CREATE TABLE timers (id TEXT PRIMARY KEY, data TEXT)")
                conn.execute(
                    "CREATE TABLE entries ("
                    "n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, at INTEGER, thread TEXT, topic TEXT, data TEXT)"
                )

                entries_seed = [
                    (200, "e200", now - 95, "chat:main", "TopicMultiTurn", {"id": "e200", "role": "user", "topic": "TopicMultiTurn", "text": "first prompt"}),
                    # Mid-turn follow-up whose topic column is still empty, referencing e200 via re.entry
                    (202, "e202", now - 50, "chat:main", "", {"id": "e202", "role": "user", "re": {"entry": "e200"}, "text": "second follow-up"}),
                    # Collie replies to e200 (t201) at n=204 (> deliver_after[t203]=202) BEFORE answering e202 (t203)
                    (204, "e204", now - 35, "chat:main", "TopicMultiTurn", {"id": "e204", "role": "collie", "topic": "TopicMultiTurn", "re": {"entry": "e200"}, "text": "reply to first prompt"}),
                    # Dedicated non-main thread entry for thread fallback test
                    (205, "e205", now - 60, "github:org/repo#9", "TopicThreadFallback", {"id": "e205", "role": "user", "topic": "TopicThreadFallback", "text": "pr comment"}),
                    # Latest completed chat:main topic (must NOT be hijacked by system routine or untopicked root msg)
                    (206, "e206", now - 20, "chat:main", "TopicUnrelatedRecent", {"id": "e206", "role": "collie", "topic": "TopicUnrelatedRecent", "text": "done"}),
                    # Brand-new untopicked root message on chat:main with re=None
                    (207, "e207", now - 10, "chat:main", "", {"id": "e207", "role": "user", "text": "brand new question"}),
                ]
                for n_val, eid, at_v, thr, top, payload in entries_seed:
                    conn.execute(
                        "INSERT INTO entries (n, id, at, thread, topic, data) VALUES (?, ?, ?, ?, ?, ?)",
                        (n_val, eid, at_v, thr, top, json.dumps(payload)),
                    )

                triggers_seed = [
                    ("t201", 201, now - 95, "delivered", "chat", "chat:main", {"id": "t201", "source": "chat", "topic": "", "entry": "e200", "ref": "e200", "status": "delivered"}),
                    ("t203", 203, now - 50, "delivered", "chat", "chat:main", {"id": "t203", "source": "chat", "topic": "", "entry": "e202", "ref": "e202", "status": "delivered"}),
                    ("t205", 205, now - 40, "delivered", "webhook", "github:org/repo#9", {"id": "t205", "source": "webhook", "topic": "", "entry": "", "ref": "", "status": "delivered"}),
                    ("t207", 207, now - 10, "delivered", "chat", "chat:main", {"id": "t207", "source": "chat", "topic": "", "entry": "e207", "ref": "e207", "status": "delivered"}),
                    ("t208", 208, now - 15, "queued", "system", "chat:main", {"id": "t208", "source": "system", "topic": "", "entry": "", "ref": "routine:proactive_checkin", "status": "queued"}),
                ]
                for tid, n_v, at_v, st_v, src_v, thr_v, payload in triggers_seed:
                    conn.execute(
                        "INSERT INTO triggers (id, n, at, status, source, thread, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
                        (tid, n_v, at_v, st_v, src_v, thr_v, json.dumps(payload)),
                    )

                conn.execute(
                    "INSERT INTO kv (k, v) VALUES (?, ?)",
                    (
                        "router_active_turn",
                        json.dumps(
                            {
                                "asked_at": asked_iso,
                                "pane_id": "wR2:p1",
                                "triggers": ["t201", "t203", "t205", "t207"],
                                "deliver_after": {"t201": 200, "t203": 202, "t205": 205, "t207": 207},
                            }
                        ),
                    ),
                )
                conn.commit()

                # Phase 1: e204 replied to e200 (t201) ONLY; t203 (e202) MUST keep TopicMultiTurn running!
                snap1 = collector.collect_snapshot(cdir, now_ts=now)
                by_t1 = {t["topic"]: t for t in snap1["topics"]}
                self.assertEqual(snap1["counts"]["running"], 2)
                self.assertEqual(by_t1["TopicMultiTurn"]["bucket"], "running")
                self.assertTrue(by_t1["TopicMultiTurn"]["router_busy"])
                self.assertEqual(by_t1["TopicThreadFallback"]["bucket"], "running")
                self.assertTrue(by_t1["TopicThreadFallback"]["router_busy"])
                self.assertFalse(by_t1["TopicUnrelatedRecent"]["router_busy"])
                self.assertNotEqual(by_t1["TopicUnrelatedRecent"]["bucket"], "running")

                # Phase 2: Collie explicitly replies to e202 -> TopicMultiTurn clears immediately
                conn.execute(
                    "INSERT INTO entries (n, id, at, thread, topic, data) VALUES (?, ?, ?, ?, ?, ?)",
                    (
                        209,
                        "e209",
                        now - 5,
                        "chat:main",
                        "TopicMultiTurn",
                        json.dumps({"id": "e209", "role": "collie", "topic": "TopicMultiTurn", "re": {"entry": "e202"}, "text": "reply to follow-up"}),
                    ),
                )
                conn.commit()

                snap2 = collector.collect_snapshot(cdir, now_ts=now)
                by_t2 = {t["topic"]: t for t in snap2["topics"]}
                self.assertEqual(snap2["counts"]["running"], 1)
                self.assertFalse(by_t2["TopicMultiTurn"]["router_busy"])
                self.assertTrue(by_t2["TopicThreadFallback"]["router_busy"])

                # Phase 3: Router turn finishes (seen_panes.done_since >= asked_at) -> all active_turn topics clear
                conn.execute(
                    "INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)",
                    ("seen_panes", json.dumps({"done_since": {"wR2:p1": collector._format_iso_local(now - 1)}})),
                )
                conn.commit()

                snap3 = collector.collect_snapshot(cdir, now_ts=now)
                by_t3 = {t["topic"]: t for t in snap3["topics"]}
                self.assertEqual(snap3["counts"]["running"], 0)
                self.assertFalse(by_t3["TopicThreadFallback"]["router_busy"])
            finally:
                conn.close()

    def test_untopicked_chat_main_triggers_never_hijack_unrelated_finished_topic(self) -> None:
        """P0-4 regression: untopicked chat:main triggers (including empty entry/ref) in router_active_turn
        or queued state MUST NEVER hijack an unrelated finished chat:main topic into running."""
        with tempfile.TemporaryDirectory() as td:
            cdir = Path(td)
            now = 1_800_065_000
            db_path = cdir / "herd.db"
            conn = sqlite3.connect(str(db_path))
            try:
                conn.execute("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)")
                conn.execute("CREATE TABLE approval_tokens (entry_id TEXT, status TEXT, expires_at TEXT, token TEXT)")
                conn.execute(
                    "CREATE TABLE triggers ("
                    "id TEXT PRIMARY KEY, n INTEGER NOT NULL, at INTEGER NOT NULL, "
                    "status TEXT NOT NULL, source TEXT NOT NULL, thread TEXT NOT NULL, data TEXT NOT NULL)"
                )
                conn.execute("CREATE TABLE workers (name TEXT PRIMARY KEY, created_at INTEGER, label TEXT, data TEXT)")
                conn.execute("CREATE TABLE timers (id TEXT PRIMARY KEY, data TEXT)")
                conn.execute(
                    "CREATE TABLE entries ("
                    "n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, at INTEGER, thread TEXT, topic TEXT, data TEXT)"
                )

                # Latest finished topic on chat:main + dedicated non-main thread topic + worker-linked topic
                entries_seed = [
                    (300, "e300", now - 120, "chat:main", "TopicFinishedUnrelated", {"id": "e300", "role": "collie", "topic": "TopicFinishedUnrelated", "text": "All done!"}),
                    (301, "e301", now - 90, "chat:main", "", {"id": "e301", "role": "user", "text": "Untopicked root message"}),
                    (302, "e302", now - 80, "github:org/repo#42", "TopicDedicatedThread", {"id": "e302", "role": "user", "topic": "TopicDedicatedThread", "text": "PR event"}),
                    (303, "e303", now - 70, "chat:main", "TopicWorkerLinked", {"id": "e303", "role": "user", "topic": "TopicWorkerLinked", "text": "Spawn worker"}),
                ]
                for n_val, eid, at_v, thr, top, payload in entries_seed:
                    conn.execute(
                        "INSERT INTO entries (n, id, at, thread, topic, data) VALUES (?, ?, ?, ?, ?, ?)",
                        (n_val, eid, at_v, thr, top, json.dumps(payload)),
                    )

                conn.execute(
                    "INSERT INTO workers (name, created_at, label, data) VALUES (?, ?, ?, ?)",
                    (
                        "hub-w-linked",
                        int(now - 65),
                        "Done worker",
                        json.dumps(
                            {
                                "name": "hub-w-linked",
                                "kind": "codex",
                                "status": "gone",
                                "ended": True,
                                "topic": "TopicWorkerLinked",
                                "label": "Done worker",
                                "created_at": collector._format_iso_local(now - 65),
                                "report_at": collector._format_iso_local(now - 25),
                            }
                        ),
                    ),
                )

                triggers_seed = [
                    # Untopicked chat:main active_turn trigger WITH EMPTY entry AND EMPTY ref (exact P0-4 bug!)
                    ("t301", 301, now - 20, "delivered", "chat", "chat:main", {"id": "t301", "source": "chat", "topic": "", "entry": "", "ref": "", "status": "delivered"}),
                    # Untopicked chat:main queued trigger WITH EMPTY entry AND EMPTY ref
                    ("t302", 302, now - 18, "queued", "chat", "chat:main", {"id": "t302", "source": "chat", "topic": "", "entry": "", "ref": "", "status": "queued"}),
                    # Untopicked chat:main active_turn trigger pointing to untopicked entry e301
                    ("t303", 303, now - 15, "delivered", "chat", "chat:main", {"id": "t303", "source": "chat", "topic": "", "entry": "e301", "ref": "e301", "status": "delivered"}),
                    # Legitimate dedicated non-main thread trigger -> MUST map to TopicDedicatedThread
                    ("t304", 304, now - 12, "delivered", "webhook", "github:org/repo#42", {"id": "t304", "source": "webhook", "topic": "", "entry": "", "ref": "", "status": "delivered"}),
                    # Legitimate worker ref trigger on chat:main -> MUST map to TopicWorkerLinked
                    ("t305", 305, now - 10, "delivered", "worker", "chat:main", {"id": "t305", "source": "worker", "topic": "", "entry": "", "ref": "hub-w-linked", "status": "delivered"}),
                ]
                for tid, n_v, at_v, st_v, src_v, thr_v, payload in triggers_seed:
                    conn.execute(
                        "INSERT INTO triggers (id, n, at, status, source, thread, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
                        (tid, n_v, at_v, st_v, src_v, thr_v, json.dumps(payload)),
                    )

                conn.execute(
                    "INSERT INTO kv (k, v) VALUES (?, ?)",
                    (
                        "router_active_turn",
                        json.dumps(
                            {
                                "asked_at": collector._format_iso_local(now - 25),
                                "pane_id": "wR9:p1",
                                "triggers": ["t301", "t303", "t304", "t305"],
                                "deliver_after": {"t301": 300, "t303": 301, "t304": 302, "t305": 303},
                            }
                        ),
                    ),
                )
                conn.commit()

                snap = collector.collect_snapshot(cdir, now_ts=now)
                by_t = {t["topic"]: t for t in snap["topics"]}
                # Unrelated finished chat:main topic MUST NOT be hijacked into running!
                self.assertEqual(by_t["TopicFinishedUnrelated"]["bucket"], "done_unarchived")
                self.assertFalse(by_t["TopicFinishedUnrelated"]["router_busy"])
                # Explicit links MUST still resolve cleanly
                self.assertEqual(by_t["TopicDedicatedThread"]["bucket"], "running")
                self.assertTrue(by_t["TopicDedicatedThread"]["router_busy"])
                self.assertEqual(by_t["TopicWorkerLinked"]["bucket"], "running")
                self.assertTrue(by_t["TopicWorkerLinked"]["router_busy"])
                self.assertEqual(snap["counts"]["running"], 2)
            finally:
                conn.close()

    def test_native_last_read_entry_id_and_pinned_topics_unread_vs_archived_parity(self) -> None:
        """3-Rule Anti-Miss Retention Policy regression:
        - Rule 1: Active dependency pin overrides >12h age, read cursor, and tasks/done/*.md until active downstream finishes.
        - Rule 2: 12h cooldown window + unread highlight (advancing global last_read_entry_id flips unread=False without
                  instantly archiving topics within 12h; >12h without pin/dep/unread/one-shot-timer/active-task archives).
        - Rule 3: Explicit closure via tasks/done/*.md (mtime + 300s >= last_at) immediately archives when not pinned
                  by Rule 1 or pinned_topics."""
        with tempfile.TemporaryDirectory() as td:
            cdir = Path(td)
            now = 1_800_070_000
            db_path = cdir / "herd.db"
            conn = sqlite3.connect(str(db_path))
            try:
                conn.execute("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)")
                conn.execute(
                    "CREATE TABLE approval_tokens (entry_id TEXT, status TEXT, expires_at TEXT, token TEXT)"
                )
                conn.execute(
                    "CREATE TABLE triggers ("
                    "id TEXT PRIMARY KEY, n INTEGER NOT NULL, at INTEGER NOT NULL, "
                    "status TEXT NOT NULL, source TEXT NOT NULL, thread TEXT NOT NULL, data TEXT NOT NULL)"
                )
                conn.execute(
                    "CREATE TABLE workers (name TEXT PRIMARY KEY, created_at INTEGER, label TEXT, data TEXT)"
                )
                conn.execute("CREATE TABLE timers (id TEXT PRIMARY KEY, data TEXT)")
                conn.execute(
                    "CREATE TABLE entries ("
                    "n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, at INTEGER, thread TEXT, topic TEXT, data TEXT)"
                )

                def _add_entries(topic: str, seq_start: int, roles: List[str], end_at: int) -> None:
                    for i, role in enumerate(roles):
                        n_val = seq_start + i
                        at_val = end_at - (len(roles) - 1 - i) * 30
                        conn.execute(
                            "INSERT INTO entries (n, id, at, thread, topic, data) VALUES (?, ?, ?, ?, ?, ?)",
                            (
                                n_val,
                                f"e{n_val}",
                                at_val,
                                "chat:main",
                                topic,
                                json.dumps({"id": f"e{n_val}", "role": role, "topic": topic, "text": f"{topic} turn {i}"}),
                            ),
                        )

                # 1) Old pinned topic (4 days ago, read) -> MUST stay done_unarchived
                _add_entries("TopicPinnedOld", 150, ["user", "collie", "collie"], now - 4 * 86400)
                # 2) Rule 1: Upstream done topic >12h old (48h ago), read, AND has tasks/done/*.md,
                #    depended on by active running TopicActiveDownstream -> MUST stay done_unarchived!
                _add_entries("TopicUpstreamDepPinned", 160, ["user", "collie"], now - 48 * 3600)
                _add_entries("TopicActiveDownstream", 170, ["user", "collie"], now - 10 * 60)
                # 3) Parked task topic >12h old (15h ago, read) -> MUST land in archived
                _add_entries("TopicParkedTask", 250, ["user", "collie"], now - 15 * 3600)
                # 4) Active non-parked open task topic >12h old (15h ago, read, within 24h recent) -> MUST stay done_unarchived
                _add_entries("TopicActiveTask", 260, ["user", "collie", "collie"], now - 15 * 3600)
                # 5) Recurring timer topic >12h old (15h ago, read) -> MUST land in archived
                _add_entries("TopicRecurringTimer", 270, ["user", "collie", "collie"], now - 15 * 3600)
                # 6) One-shot waiting timer topic >12h old (15h ago, read) -> MUST stay done_unarchived
                _add_entries("TopicOneShotTimer", 280, ["user", "collie", "collie"], now - 15 * 3600)
                # 7) Read topic >12h old (15h ago, no dep/pin/unread/timer/task) -> MUST auto-archive
                _add_entries("TopicReadOldOver12h", 291, ["user", "collie", "user", "collie"], now - 15 * 3600)
                # 8) Rule 2: Read topic within 12h (2h ago, even 2-entry stub!) -> MUST stay done_unarchived
                _add_entries("TopicReadWithin12h", 301, ["user", "collie"], now - 2 * 3600)
                # 9) Rule 3: Explicitly closed via tasks/done/*.md (10m ago, no active dep, not pinned) -> MUST immediately archive
                _add_entries("TopicExplicitDoneClosed", 307, ["user", "collie", "user", "collie"], now - 10 * 60)
                # --- read cursor watermark: e310 ---
                # 10) Unread topic within 12h (45m ago, e312 > e310) -> stays done_unarchived with unread=True;
                #     after cursor advances to e330, unread flips to False but STILL stays done_unarchived (within 12h!)
                _add_entries("TopicUnreadWithin12h", 311, ["user", "collie"], now - 45 * 60)
                # 11) Unread topic >12h old (16h ago, e314 > e310) -> stays done_unarchived while unread=True;
                #     after cursor advances past e314, unread=False and >12h -> auto-archives!
                _add_entries("TopicUnreadOver12h", 313, ["user", "collie"], now - 16 * 3600)
                # 12) Latest non-event entry after cursor is user (>12h old, 15h ago) -> NOT unread & >12h -> archived
                _add_entries("TopicUserLastOver12h", 315, ["collie", "user"], now - 15 * 3600)
                # 13) Rule 3: Explicitly closed via tasks/done/*.md even with unread entry (5m ago, no active dep) -> archived
                _add_entries("TopicExplicitDoneClosedUnread", 317, ["user", "collie"], now - 5 * 60)
                # 14) Rule 3 exception: Explicitly closed via tasks/done/*.md BUT in pinned_topics -> stays done_unarchived
                _add_entries("TopicExplicitDoneButPinned", 319, ["user", "collie"], now - 20 * 3600)
                # 15) Rule 3 post-closure revival: tasks/done/*.md exists from 2h ago, but new chat:main activity arrived 5m ago
                #     (`last_at > done_md_mtime + 300s`) -> NOT explicitly archived -> stays done_unarchived within 12h!
                _add_entries("TopicRevivedAfterDoneMd", 321, ["user", "collie"], now - 5 * 60)
                # 16) Rule 1 via pending downstream: upstream done topic (48h old + done.md) depended on by a `pending` topic
                _add_entries("TopicUpstreamPendingDepPinned", 165, ["user", "collie"], now - 48 * 3600)
                conn.execute(
                    "INSERT INTO entries (n, id, at, thread, topic, data) VALUES (?, ?, ?, ?, ?, ?)",
                    (
                        325,
                        "e325",
                        now - 600,
                        "chat:main",
                        "TopicPendingDownstream",
                        json.dumps(
                            {
                                "id": "e325",
                                "role": "collie",
                                "topic": "TopicPendingDownstream",
                                "text": "等待拍板确认\n- Depends-On: TopicUpstreamPendingDepPinned",
                                "options": [{"label": "批准"}, {"label": "拒绝"}],
                            }
                        ),
                    ),
                )

                # Active flying worker on TopicActiveDownstream (triggers Rule 1 pin on TopicUpstreamDepPinned)
                conn.execute(
                    "INSERT INTO workers (name, created_at, label, data) VALUES (?, ?, ?, ?)",
                    (
                        "hub-downstream-worker",
                        int(now - 300),
                        "Running downstream work",
                        json.dumps(
                            {
                                "name": "hub-downstream-worker",
                                "kind": "codex",
                                "status": "working",
                                "topic": "TopicActiveDownstream",
                                "label": "Running downstream work",
                                "created_at": collector._format_iso_local(now - 300),
                            }
                        ),
                    ),
                )

                conn.execute(
                    "INSERT INTO timers (id, data) VALUES (?, ?)",
                    (
                        "m2001",
                        json.dumps(
                            {
                                "id": "m2001",
                                "enabled": True,
                                "once": True,
                                "topic": "TopicOneShotTimer",
                                "spec": "in 20m",
                                "next_run": collector._format_iso_local(now + 1200),
                                "text": "Follow up in 20m",
                            }
                        ),
                    ),
                )
                conn.execute(
                    "INSERT INTO timers (id, data) VALUES (?, ?)",
                    (
                        "m2002",
                        json.dumps(
                            {
                                "id": "m2002",
                                "enabled": True,
                                "topic": "TopicRecurringTimer",
                                "spec": "daily 09:00",
                                "next_run": collector._format_iso_local(now + 3600),
                                "text": "Daily digest",
                            }
                        ),
                    ),
                )
                conn.execute("INSERT INTO kv (k, v) VALUES (?, ?)", ("last_read_entry_id", "e310"))
                conn.execute(
                    "INSERT INTO kv (k, v) VALUES (?, ?)",
                    ("pinned_topics", json.dumps(["topic:TopicPinnedOld", "topic:TopicExplicitDoneButPinned"])),
                )
                conn.commit()

                tasks_dir = cdir / "router" / "memory" / "tasks"
                done_dir = tasks_dir / "done"
                done_dir.mkdir(parents=True, exist_ok=True)
                (tasks_dir / "downstream-active.md").write_text(
                    "# TopicActiveDownstream\n- Goal: Build on upstream\n- Depends-On: TopicUpstreamDepPinned\n- Next: Verify output\n",
                    encoding="utf-8",
                )
                (tasks_dir / "active-work.md").write_text(
                    "# TopicActiveTask\n- Goal: Ongoing milestone\n- Status:\n  - `[ ]` Finish phase 2\n- Next: Run integration check\n",
                    encoding="utf-8",
                )
                (tasks_dir / "parked-work.md").write_text(
                    "# TopicParkedTask\n- Goal: Deferred item\n- Status:\n  - `[ ]` Parked\n- Next: 暂缓留档观察，待人类通知启动。\n",
                    encoding="utf-8",
                )
                done_up_md = done_dir / "upstream-dep-pinned.md"
                done_up_md.write_text("# TopicUpstreamDepPinned\n- Status:\n  - `[x]` Done\n", encoding="utf-8")
                os.utime(done_up_md, (now - 48 * 3600, now - 48 * 3600))

                done_closed_md = done_dir / "explicit-done-closed.md"
                done_closed_md.write_text("# TopicExplicitDoneClosed\n- Status:\n  - `[x]` Done\n", encoding="utf-8")
                os.utime(done_closed_md, (now - 10 * 60, now - 10 * 60))

                done_closed_unread_md = done_dir / "explicit-done-closed-unread.md"
                done_closed_unread_md.write_text("# TopicExplicitDoneClosedUnread\n- Status:\n  - `[x]` Done\n", encoding="utf-8")
                os.utime(done_closed_unread_md, (now - 5 * 60, now - 5 * 60))

                done_pinned_md = done_dir / "explicit-done-but-pinned.md"
                done_pinned_md.write_text("# TopicExplicitDoneButPinned\n- Status:\n  - `[x]` Done\n", encoding="utf-8")
                os.utime(done_pinned_md, (now - 20 * 3600, now - 20 * 3600))

                done_revived_md = done_dir / "revived-after-done-md.md"
                done_revived_md.write_text("# TopicRevivedAfterDoneMd\n- Status:\n  - `[x]` Done\n", encoding="utf-8")
                os.utime(done_revived_md, (now - 2 * 3600, now - 2 * 3600))

                done_pending_up_md = done_dir / "upstream-pending-dep-pinned.md"
                done_pending_up_md.write_text("# TopicUpstreamPendingDepPinned\n- Status:\n  - `[x]` Done\n", encoding="utf-8")
                os.utime(done_pending_up_md, (now - 48 * 3600, now - 48 * 3600))

                snap1 = collector.collect_snapshot(cdir, now_ts=now)
                by_t1 = {t["topic"]: t for t in snap1["topics"]}
                fp1 = collector.snapshot_fingerprint(snap1)

                self.assertEqual(by_t1["TopicActiveDownstream"]["bucket"], "running")
                self.assertEqual(by_t1["TopicPendingDownstream"]["bucket"], "pending")

                expected_unarchived_1 = {
                    "TopicPinnedOld",
                    "TopicUpstreamDepPinned",
                    "TopicUpstreamPendingDepPinned",
                    "TopicActiveTask",
                    "TopicOneShotTimer",
                    "TopicReadWithin12h",
                    "TopicUnreadWithin12h",
                    "TopicUnreadOver12h",
                    "TopicExplicitDoneButPinned",
                    "TopicRevivedAfterDoneMd",
                }
                expected_archived_1 = {
                    "TopicParkedTask",
                    "TopicRecurringTimer",
                    "TopicReadOldOver12h",
                    "TopicExplicitDoneClosed",
                    "TopicUserLastOver12h",
                    "TopicExplicitDoneClosedUnread",
                }
                for name in expected_unarchived_1:
                    self.assertEqual(by_t1[name]["bucket"], "done_unarchived", f"{name} expected done_unarchived")
                for name in expected_archived_1:
                    self.assertEqual(by_t1[name]["bucket"], "archived", f"{name} expected archived")

                # Verify exposed booleans: pinned_by_active_dep, pinned, unread
                self.assertTrue(by_t1["TopicUpstreamDepPinned"]["pinned_by_active_dep"])
                self.assertTrue(by_t1["TopicUpstreamPendingDepPinned"]["pinned_by_active_dep"])
                self.assertFalse(by_t1["TopicReadWithin12h"]["pinned_by_active_dep"])
                self.assertTrue(by_t1["TopicPinnedOld"]["pinned"])
                self.assertTrue(by_t1["TopicUnreadWithin12h"]["unread"])
                self.assertTrue(by_t1["TopicUnreadOver12h"]["unread"])
                self.assertFalse(by_t1["TopicReadWithin12h"]["unread"])
                self.assertFalse(by_t1["TopicUserLastOver12h"]["unread"])
                self.assertEqual(snap1["counts"]["done_unarchived"], len(expected_unarchived_1))
                self.assertEqual(snap1["counts"]["archived"], len(expected_archived_1))

                # Phase 2: Advance global last_read_entry_id past all entries (e330)
                # - TopicUnreadWithin12h (45m old): unread flips False, MUST STAY done_unarchived (Rule 2 12h cooldown!)
                # - TopicUnreadOver12h (16h old): unread flips False, now >12h -> MUST auto-archive!
                # - TopicUpstreamDepPinned (48h old): Rule 1 still holds -> MUST STAY done_unarchived!
                conn.execute("UPDATE kv SET v = ? WHERE k = 'last_read_entry_id'", ("e330",))
                conn.commit()

                snap2 = collector.collect_snapshot(cdir, now_ts=now)
                by_t2 = {t["topic"]: t for t in snap2["topics"]}
                fp2 = collector.snapshot_fingerprint(snap2)
                self.assertNotEqual(fp1, fp2)
                self.assertEqual(by_t2["TopicUnreadWithin12h"]["bucket"], "done_unarchived")
                self.assertFalse(by_t2["TopicUnreadWithin12h"]["unread"])
                self.assertEqual(by_t2["TopicUnreadOver12h"]["bucket"], "archived")
                self.assertFalse(by_t2["TopicUnreadOver12h"]["unread"])
                self.assertEqual(by_t2["TopicUpstreamDepPinned"]["bucket"], "done_unarchived")
                self.assertTrue(by_t2["TopicUpstreamDepPinned"]["pinned_by_active_dep"])
                self.assertEqual(by_t2["TopicPinnedOld"]["bucket"], "done_unarchived")

                # Phase 3: Downstream active worker finishes -> Rule 1 active-dep pin releases ->
                # TopicUpstreamDepPinned (>12h & tasks/done/*.md) cleanly auto-archives!
                conn.execute(
                    "UPDATE workers SET data = ? WHERE name = 'hub-downstream-worker'",
                    (
                        json.dumps(
                            {
                                "name": "hub-downstream-worker",
                                "kind": "codex",
                                "status": "gone",
                                "ended": True,
                                "topic": "TopicActiveDownstream",
                                "label": "Running downstream work",
                                "created_at": collector._format_iso_local(now - 300),
                                "report_at": collector._format_iso_local(now - 10),
                            }
                        ),
                    ),
                )
                conn.commit()

                snap3 = collector.collect_snapshot(cdir, now_ts=now)
                by_t3 = {t["topic"]: t for t in snap3["topics"]}
                fp3 = collector.snapshot_fingerprint(snap3)
                self.assertNotEqual(fp2, fp3)
                self.assertEqual(by_t3["TopicActiveDownstream"]["bucket"], "done_unarchived")
                self.assertFalse(by_t3["TopicUpstreamDepPinned"]["pinned_by_active_dep"])
                self.assertEqual(by_t3["TopicUpstreamDepPinned"]["bucket"], "archived")
            finally:
                conn.close()

    def test_collector_exposes_swarm_worker_fields_machine_aliases_and_router_busy_elapsed(self) -> None:
        """Collector exposes name/label/status/state/elapsed_sec/machine/machine_label/kind on both
        topic['workers'] and topic['notebook']['recent_workers'] (up to 5, sorted flying->lost->home),
        plus router_busy_elapsed_sec on topic & pulse longest_running_sec."""
        now = 1_800_030_000.0
        with tempfile.TemporaryDirectory() as td:
            cdir = Path(td)
            db_path = cdir / "herd.db"
            conn = sqlite3.connect(str(db_path))
            try:
                conn.execute("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)")
                conn.execute(
                    "CREATE TABLE entries ("
                    "n INTEGER PRIMARY KEY, id TEXT UNIQUE, at REAL, thread TEXT, topic TEXT, data TEXT)"
                )
                conn.execute(
                    "CREATE TABLE workers (name TEXT PRIMARY KEY, created_at INTEGER, label TEXT, data TEXT)"
                )
                conn.execute(
                    "CREATE TABLE triggers ("
                    "id TEXT PRIMARY KEY, n INTEGER, at REAL, status TEXT, source TEXT, thread TEXT, data TEXT)"
                )

                conn.execute(
                    "INSERT INTO kv (k, v) VALUES (?, ?)",
                    ("machine_aliases", json.dumps({"": "local-box", "remote-node-01": "mac"})),
                )
                conn.execute(
                    "INSERT INTO kv (k, v) VALUES (?, ?)",
                    (
                        "router_active_turn",
                        json.dumps(
                            {
                                "asked_at": collector._format_iso_local(now - 35),
                                "pane_id": "wR1:p9",
                                "triggers": ["t901"],
                                "deliver_after": {"t901": 902},
                            }
                        ),
                    ),
                )
                conn.execute(
                    "INSERT INTO triggers (id, n, at, status, source, thread, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (
                        "t901",
                        902,
                        now - 35,
                        "delivered",
                        "chat",
                        "chat:main",
                        json.dumps(
                            {
                                "id": "t901",
                                "source": "chat",
                                "status": "delivered",
                                "topic": "RouterOnlyTopic",
                                "entry": "e902",
                                "at": collector._format_iso_local(now - 35),
                            }
                        ),
                    ),
                )

                for idx, tname in enumerate(["SwarmTopic", "RouterOnlyTopic"], start=1):
                    eid = f"e{900 + idx}"
                    conn.execute(
                        "INSERT INTO entries (n, id, at, thread, topic, data) VALUES (?, ?, ?, ?, ?, ?)",
                        (
                            900 + idx,
                            eid,
                            now - 35,
                            "chat:main",
                            tname,
                            json.dumps({"id": eid, "role": "user", "topic": tname, "text": f"msg {tname}"}),
                        ),
                    )

                # 6 workers on SwarmTopic: 2 flying (1 remote with alias), 1 lost, 3 home -> recent_workers caps at 5
                workers_seed = [
                    ("hub-live-1", now - 720, "核心编译", "working", False, "hub", "codex", None),
                    ("mac-live-2", now - 252, "远端校验", "working", False, "remote-node-01", "claude", None),
                    ("hub-lost-3", now - 600, "失败探测", "failed", True, "hub", "codex", now - 500),
                    ("hub-done-4", now - 900, "完成任务4", "gone", True, "hub", "codex", now - 800),
                    ("hub-done-5", now - 1200, "完成任务5", "gone", True, "hub", "codex", now - 1100),
                    ("hub-done-6", now - 1500, "完成任务6", "gone", True, "hub", "codex", now - 1400),
                ]
                for name, cts, lbl, st, ended, mach, kind, rts in workers_seed:
                    payload = {
                        "name": name,
                        "kind": kind,
                        "status": st,
                        "ended": ended,
                        "topic": "SwarmTopic",
                        "label": lbl,
                        "machine": mach,
                        "created_at": collector._format_iso_local(cts),
                    }
                    if rts is not None:
                        payload["report_at"] = collector._format_iso_local(rts)
                    conn.execute(
                        "INSERT INTO workers (name, created_at, label, data) VALUES (?, ?, ?, ?)",
                        (name, int(cts), lbl, json.dumps(payload)),
                    )
                conn.commit()
            finally:
                conn.close()

            snap = collector.collect_snapshot(cdir, now_ts=now)
            by_t = {t["topic"]: t for t in snap["topics"]}

            # Verify topic['workers'] exposes full schema including state/machine/machine_label/kind
            swarm_t = by_t["SwarmTopic"]
            self.assertEqual(len(swarm_t["workers"]), 2)
            w_by_name = {w["name"]: w for w in swarm_t["workers"]}
            for req_key in ("name", "kind", "status", "state", "label", "machine", "machine_label", "elapsed_sec"):
                self.assertIn(req_key, w_by_name["hub-live-1"])
                self.assertIn(req_key, w_by_name["mac-live-2"])
            self.assertEqual(w_by_name["hub-live-1"]["state"], "flying")
            self.assertEqual(w_by_name["hub-live-1"]["machine"], "hub")
            self.assertEqual(w_by_name["hub-live-1"]["machine_label"], "")
            self.assertEqual(w_by_name["mac-live-2"]["machine"], "remote-node-01")
            self.assertEqual(w_by_name["mac-live-2"]["machine_label"], "mac")

            # Verify topic['notebook']['recent_workers'] exposes up to 5 with full fields sorted flying->lost->home
            rec_w = swarm_t["notebook"]["recent_workers"]
            self.assertEqual(len(rec_w), 5)
            self.assertEqual([w["state"] for w in rec_w], ["flying", "flying", "lost", "home", "home"])
            self.assertEqual(rec_w[0]["label"], "远端校验")
            self.assertEqual(rec_w[0]["machine_label"], "mac")
            self.assertEqual(rec_w[0]["kind"], "claude")

            # Verify router_busy_elapsed_sec exposed on topic and pulse running_tasks_count == 2
            rb_t = by_t["RouterOnlyTopic"]
            self.assertTrue(rb_t["router_busy"])
            self.assertEqual(rb_t["router_busy_elapsed_sec"], 35)
            self.assertEqual(rb_t["router_busy_since_sec"], 35)
            self.assertEqual(snap["pulse"]["running_tasks_count"], 2)
            self.assertEqual(snap["pulse"]["running_workers_count"], 2)
            self.assertEqual(snap["pulse"]["router_busy_count"], 1)
            self.assertEqual(snap["pulse"]["longest_running_sec"], 720)

    def test_entries_and_triggers_polling_queries_use_sqlite_indexes_no_full_scan(self) -> None:
        """PR #5 review fix 1: polling queries on entries(topic, at) and triggers(status) must query
        raw columns (no TRIM(topic) / LOWER(status) in SQL) so SQLite uses Collie's real indexes
        with zero full-table SCAN entries / SCAN triggers."""
        now = 1_800_040_000.0
        with tempfile.TemporaryDirectory() as td:
            cdir = Path(td)
            db_path = cdir / "herd.db"
            conn = sqlite3.connect(str(db_path))
            try:
                conn.execute("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)")
                conn.execute(
                    "CREATE TABLE entries ("
                    "id TEXT PRIMARY KEY, n INTEGER NOT NULL, at INTEGER NOT NULL, "
                    "thread TEXT NOT NULL, data TEXT NOT NULL, topic TEXT)"
                )
                conn.execute(
                    "CREATE TABLE triggers ("
                    "id TEXT PRIMARY KEY, n INTEGER NOT NULL, at INTEGER NOT NULL, "
                    "status TEXT NOT NULL, source TEXT NOT NULL, thread TEXT NOT NULL, data TEXT NOT NULL)"
                )
                # Collie's real covering indexes on raw columns
                conn.execute("CREATE INDEX idx_entries_topic_at ON entries(topic, at)")
                conn.execute("CREATE INDEX idx_triggers_status ON triggers(status)")

                conn.execute(
                    "INSERT INTO kv (k, v) VALUES (?, ?)",
                    ("pinned_topics", json.dumps(["OlderPinnedTopic"])),
                )
                # Older pinned topic (> 14 days ago, outside 320-row window -> exercises 6a pinned + 6e per-topic hydration)
                conn.execute(
                    "INSERT INTO entries (id, n, at, thread, data, topic) VALUES (?, ?, ?, ?, ?, ?)",
                    (
                        "e1",
                        1,
                        int(now - 14 * 86400),
                        "chat:main",
                        json.dumps({"id": "e1", "role": "collie", "topic": "OlderPinnedTopic", "text": "pinned summary"}),
                        "OlderPinnedTopic",
                    ),
                )
                # Recent active topics + enough rows to populate index statistics
                for i in range(2, 40):
                    tname = f"ActiveTopic{i % 5}"
                    conn.execute(
                        "INSERT INTO entries (id, n, at, thread, data, topic) VALUES (?, ?, ?, ?, ?, ?)",
                        (
                            f"e{i}",
                            i,
                            int(now - 600 + i),
                            "chat:main",
                            json.dumps({"id": f"e{i}", "role": "collie", "topic": tname, "text": f"update {i}"}),
                            tname,
                        ),
                    )
                # Queued trigger (uppercase + lowercase variants) beyond LIMIT 200 recent delivered triggers
                for i in range(1, 210):
                    conn.execute(
                        "INSERT INTO triggers (id, n, at, status, source, thread, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
                        (
                            f"t_done_{i}",
                            100 + i,
                            int(now - 300 + i),
                            "delivered",
                            "chat",
                            "chat:main",
                            json.dumps({"id": f"t_done_{i}", "status": "delivered", "topic": "ActiveTopic0"}),
                        ),
                    )
                conn.execute(
                    "INSERT INTO triggers (id, n, at, status, source, thread, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (
                        "t_queued_old_n",
                        50,
                        int(now - 120),
                        "QUEUED",
                        "chat",
                        "chat:main",
                        json.dumps({"id": "t_queued_old_n", "status": "QUEUED", "topic": "ActiveTopic1", "at": collector._format_iso_local(now - 120)}),
                    ),
                )
                conn.commit()
            finally:
                conn.close()

            recorded_queries: List[Tuple[str, Tuple[Any, ...]]] = []
            orig_open = collector.open_herd_db_readonly

            class _RecordingConn:
                def __init__(self, inner: sqlite3.Connection) -> None:
                    self._inner = inner

                def execute(self, sql: str, params: Any = ()) -> sqlite3.Cursor:
                    recorded_queries.append((sql, tuple(params) if params else ()))
                    return self._inner.execute(sql, params)

                def close(self) -> None:
                    self._inner.close()

            def _wrapped_open(path: Path) -> Any:
                inner = orig_open(path)
                return _RecordingConn(inner) if inner is not None else None

            # Pass 1: modern SQLite window-function path
            with mock.patch.object(collector, "open_herd_db_readonly", side_effect=_wrapped_open):
                snap = collector.collect_snapshot(cdir, now_ts=now)

            by_t = {t["topic"]: t for t in snap["topics"]}
            self.assertIn("OlderPinnedTopic", by_t)
            self.assertEqual(by_t["OlderPinnedTopic"]["latest_entry_id"], "e1")
            self.assertIn("ActiveTopic1", by_t)
            self.assertTrue(by_t["ActiveTopic1"]["router_busy"])
            self.assertEqual(by_t["ActiveTopic1"]["bucket"], "running")

            # Pass 2: pre-3.25 fallback path (`topic = ?`)
            with (
                mock.patch.object(collector, "open_herd_db_readonly", side_effect=_wrapped_open),
                mock.patch.object(collector.sqlite3, "sqlite_version_info", (3, 24, 0)),
            ):
                snap_fb = collector.collect_snapshot(cdir, now_ts=now)
            self.assertIn("OlderPinnedTopic", {t["topic"] for t in snap_fb["topics"]})

            # Assert ZERO SQL queries use TRIM(topic) or LOWER(status)
            for sql, _params in recorded_queries:
                upper_sql = sql.upper()
                self.assertNotIn("TRIM(TOPIC)", upper_sql, f"SQL bypasses index with TRIM(topic): {sql}")
                self.assertNotIn("LOWER(STATUS)", upper_sql, f"SQL bypasses index with LOWER(status): {sql}")

            # Verify EXPLAIN QUERY PLAN on every indexed polling query on triggers(status) and entries(topic, at)
            check_conn = sqlite3.connect(str(db_path))
            try:
                checked_triggers_status = 0
                checked_entries_topic = 0
                seen_sql: Set[str] = set()
                for sql, params in recorded_queries:
                    norm = " ".join(sql.split())
                    if norm in seen_sql:
                        continue
                    seen_sql.add(norm)
                    if "FROM triggers" in norm and "status IN" in norm:
                        checked_triggers_status += 1
                        plan_lines = [r[3] for r in check_conn.execute(f"EXPLAIN QUERY PLAN {sql}", params).fetchall()]
                        joined = " | ".join(plan_lines)
                        self.assertNotIn("SCAN triggers", joined, f"triggers query full-table scanned: {norm} -> {joined}")
                        self.assertIn("idx_triggers_status", joined, f"triggers query missed idx_triggers_status: {norm} -> {joined}")
                    elif "FROM entries" in norm and (
                        "GROUP BY topic" in norm
                        or "DISTINCT topic" in norm
                        or "PARTITION BY topic" in norm
                        or "topic = ?" in norm
                    ):
                        checked_entries_topic += 1
                        plan_lines = [r[3] for r in check_conn.execute(f"EXPLAIN QUERY PLAN {sql}", params).fetchall()]
                        joined = " | ".join(plan_lines)
                        self.assertNotIn("SCAN entries", joined, f"entries query full-table scanned: {norm} -> {joined}")
                        self.assertIn("idx_entries_topic_at", joined, f"entries query missed idx_entries_topic_at: {norm} -> {joined}")

                self.assertGreaterEqual(checked_triggers_status, 1, "expected to verify triggers(status) polling query")
                # Recent topics 6a + recent_main 6a + pinned 6a + DISTINCT 6e + window IN 6e + fallback = 6e
                self.assertGreaterEqual(checked_entries_topic, 6, f"expected >=6 entries(topic) queries, got {checked_entries_topic}")
            finally:
                check_conn.close()

    def test_unread_detection_skips_in_place_collie_entries(self) -> None:
        """Opt 1: unread detection must skip `in_place` entries just like `collie_replies_after`."""
        now = 1_800_045_000.0
        with tempfile.TemporaryDirectory() as td:
            cdir = Path(td)
            db_path = cdir / "herd.db"
            conn = sqlite3.connect(str(db_path))
            try:
                conn.execute("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)")
                conn.execute(
                    "CREATE TABLE entries ("
                    "n INTEGER PRIMARY KEY, id TEXT UNIQUE, at REAL, thread TEXT, topic TEXT, data TEXT)"
                )
                conn.execute("INSERT INTO kv (k, v) VALUES (?, ?)", ("last_read_entry_id", "e100"))
                rows = [
                    # 1. Read user message (n<=100) + newer in_place collie mutation (n>100) -> must NOT mark unread
                    (90, "e90", now - 600, "chat:main", "TopicInPlaceOnly", {"id": "e90", "role": "user", "topic": "TopicInPlaceOnly", "text": "hello"}),
                    (101, "e101", now - 120, "chat:main", "TopicInPlaceOnly", {"id": "e101", "role": "collie", "in_place": True, "topic": "TopicInPlaceOnly", "text": "card updated"}),
                    # 2. Unread-range user turn + newer in_place collie mutation -> still read (user spoke last)
                    (102, "e102", now - 110, "chat:main", "TopicUserThenInPlace", {"id": "e102", "role": "user", "topic": "TopicUserThenInPlace", "text": "follow up"}),
                    (103, "e103", now - 100, "chat:main", "TopicUserThenInPlace", {"id": "e103", "role": "collie", "in_place": True, "topic": "TopicUserThenInPlace", "text": "status edit"}),
                    # 3. Real unread collie reply + newer in_place mutation -> stays unread
                    (104, "e104", now - 90, "chat:main", "TopicCollieThenInPlace", {"id": "e104", "role": "collie", "topic": "TopicCollieThenInPlace", "text": "real answer"}),
                    (105, "e105", now - 80, "chat:main", "TopicCollieThenInPlace", {"id": "e105", "role": "collie", "in_place": True, "topic": "TopicCollieThenInPlace", "text": "edit"}),
                ]
                for n, eid, at_v, thr, topic, payload in rows:
                    conn.execute(
                        "INSERT INTO entries (n, id, at, thread, topic, data) VALUES (?, ?, ?, ?, ?, ?)",
                        (n, eid, at_v, thr, topic, json.dumps(payload)),
                    )
                conn.commit()
            finally:
                conn.close()

            snap = collector.collect_snapshot(cdir, now_ts=now)
            by_t = {t["topic"]: t for t in snap["topics"]}
            self.assertFalse(by_t["TopicInPlaceOnly"]["unread"])
            self.assertFalse(by_t["TopicUserThenInPlace"]["unread"])
            self.assertTrue(by_t["TopicCollieThenInPlace"]["unread"])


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
                    self.assertIn(b"?v=0.9.6", body)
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
        self.assertIn(b'/_task_radar/static/inject.js?v=0.9.6', injected)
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
                        self.assertIn(b"/_task_radar/static/inject.js?v=0.9.6", b_norm)
                    finally:
                        conn.close()
                finally:
                    self._stop_server(srv, t)
        finally:
            up.shutdown()
            up.server_close()
            up_t.join(timeout=2.0)

    def _start_mock_http(
        self,
        *,
        html_body: bytes,
        json_tag: str = "mock",
        extra_headers: Dict[str, str] | None = None,
    ) -> Tuple[ThreadingHTTPServer, int, List[Tuple[str, Dict[str, str]]], threading.Thread]:
        hits: List[Tuple[str, Dict[str, str]]] = []
        hdrs_extra = dict(extra_headers or {})

        class _MockHandler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                pass

            def do_GET(self) -> None:
                captured = {k.lower(): v for k, v in self.headers.items()}
                hits.append((self.path, captured))
                if self.path.startswith("/api/"):
                    payload = json.dumps(
                        {
                            "from": json_tag,
                            "hop": captured.get("x-task-radar-hop", ""),
                            "origin": captured.get("x-task-radar-origin", ""),
                        }
                    ).encode("utf-8")
                    ctype = "application/json; charset=utf-8"
                else:
                    payload = html_body
                    ctype = "text/html; charset=utf-8"
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(payload)))
                for ek, ev in hdrs_extra.items():
                    self.send_header(ek, ev)
                self.end_headers()
                self.wfile.write(payload)

        srv = ThreadingHTTPServer(("127.0.0.1", 0), _MockHandler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        t.start()
        return srv, port, hits, t

    def _stop_mock_http(self, srv: ThreadingHTTPServer, t: threading.Thread) -> None:
        srv.shutdown()
        srv.server_close()
        t.join(timeout=2.0)

    def _write_mock_plugin(
        self,
        collie_dir: Path,
        plugin_id: str,
        *,
        kind: str = "service",
        web_url: str | None = None,
        runtime_port: int | None = None,
        config_port: int | None = None,
        schema_port: int | None = None,
        disabled: bool = False,
    ) -> None:
        pdir = collie_dir / "plugins" / plugin_id
        pdir.mkdir(parents=True, exist_ok=True)
        manifest: Dict[str, Any] = {
            "schema_version": 2,
            "id": plugin_id,
            "name": f"Mock {plugin_id}",
            "kind": kind,
            "version": "1.0.0",
        }
        if web_url is not None:
            manifest["web_url"] = web_url
        if schema_port is not None:
            manifest["config_schema"] = [{"key": "listen_port", "type": "number", "default": schema_port}]
        (pdir / "plugin.json").write_text(json.dumps(manifest), encoding="utf-8")
        if disabled:
            (pdir / ".disabled").write_text("1\n", encoding="utf-8")
        if runtime_port is not None or config_port is not None:
            ddir = collie_dir / plugin_id
            ddir.mkdir(parents=True, exist_ok=True)
            if runtime_port is not None:
                (ddir / "runtime.json").write_text(
                    json.dumps({"pid": os.getpid(), "port": runtime_port}),
                    encoding="utf-8",
                )
            if config_port is not None:
                (ddir / "config.json").write_text(
                    json.dumps({"listen_port": config_port}),
                    encoding="utf-8",
                )

    def test_auto_upstream_discovers_running_peer_loopback_ui_proxy_and_prefers_default_web(self) -> None:
        collie_shell_a = (
            b'<!DOCTYPE html><html><head><title>Collie</title></head>'
            b'<body><div id="side-full"><nav id="nav-collie"></nav></div>'
            b'<div data-peer="alpha-proxy"></div></body></html>'
        )
        collie_shell_b = (
            b'<!DOCTYPE html><html><head><title>Collie</title></head>'
            b'<body><div id="side-full"><nav id="nav-collie"></nav></div>'
            b'<div data-peer="beta-proxy"></div></body></html>'
        )
        native_shell = (
            b'<!DOCTYPE html><html><head><title>Collie</title></head>'
            b'<body><div id="side-full"><nav id="nav-collie"></nav></div>'
            b'<div data-peer="native-hub"></div></body></html>'
        )

        alpha_srv, alpha_port, alpha_hits, alpha_t = self._start_mock_http(html_body=collie_shell_a, json_tag="alpha")
        beta_srv, beta_port, beta_hits, beta_t = self._start_mock_http(html_body=collie_shell_b, json_tag="beta")
        native_srv, native_port, native_hits, native_t = self._start_mock_http(
            html_body=native_shell, json_tag="native"
        )
        try:
            with tempfile.TemporaryDirectory() as td:
                cdir = Path(td) / ".collie"
                cdir.mkdir(parents=True)
                # Configure default_web_plugin = beta-ui-proxy in herd.db (strictly read-only discovery)
                db = _init_minimal_herd_db(cdir / "herd.db")
                db.execute(
                    "INSERT INTO kv(k, v) VALUES (?, ?)",
                    ("settings", json.dumps({"default_web_plugin": "beta-ui-proxy"})),
                )
                db.commit()
                db.close()

                # alpha exposes static web_url; beta omits static web_url and exposes port via runtime.json
                self._write_mock_plugin(cdir, "alpha-ui-proxy", web_url=f"http://127.0.0.1:{alpha_port}/")
                self._write_mock_plugin(cdir, "beta-ui-proxy", runtime_port=beta_port, schema_port=beta_port)

                for raw_mode in ("auto", "AUTO", ""):
                    srv, t = self._start_server(
                        cdir,
                        upstream_url=raw_mode,
                        fallback_upstream_url=f"http://127.0.0.1:{native_port}",
                    )
                    try:
                        self.assertEqual(srv.upstream_mode, "auto")
                        self.assertEqual(srv.upstream_url, f"http://127.0.0.1:{beta_port}")
                        self.assertEqual(srv.fallback_upstream_url, f"http://127.0.0.1:{native_port}")
                        self.assertEqual(srv.auto_discovered_plugin, "beta-ui-proxy")

                        conn = http.client.HTTPConnection("127.0.0.1", srv.bound_port, timeout=3.0)
                        try:
                            conn.request("GET", "/_task_radar/api/health")
                            h_resp = conn.getresponse()
                            h_data = json.loads(h_resp.read().decode("utf-8"))
                            self.assertEqual(h_resp.status, 200)
                            self.assertEqual(h_resp.getheader("X-Task-Radar-Self"), srv.instance_id)
                            self.assertEqual(h_data["upstream_mode"], "auto")
                            self.assertEqual(h_data["upstream"], f"http://127.0.0.1:{beta_port}")
                            self.assertEqual(h_data["fallback_upstream"], f"http://127.0.0.1:{native_port}")

                            conn.request("GET", "/")
                            r_root = conn.getresponse()
                            b_root = r_root.read()
                            self.assertEqual(r_root.status, 200)
                            self.assertEqual(r_root.getheader("X-Task-Radar-Self"), srv.instance_id)
                            self.assertIn(b'data-peer="beta-proxy"', b_root)
                            self.assertIn(b"/_task_radar/static/inject.js?v=0.9.6", b_root)
                        finally:
                            conn.close()
                    finally:
                        self._stop_server(srv, t)

                # Every probe and proxied request to beta carried loop-guard headers
                self.assertGreaterEqual(len(beta_hits), 6)
                self.assertTrue(all(hdrs.get("x-task-radar-hop") == "1" for _, hdrs in beta_hits))
                self.assertTrue(all(hdrs.get("x-task-radar-origin") == "test-inst-001" for _, hdrs in beta_hits))
                # alpha was never needed because default_web_plugin (beta) verified first
                self.assertEqual(len(alpha_hits), 0)
                self.assertEqual(len(native_hits), 0)
        finally:
            self._stop_mock_http(alpha_srv, alpha_t)
            self._stop_mock_http(beta_srv, beta_t)
            self._stop_mock_http(native_srv, native_t)

    def test_auto_upstream_skips_standalone_dashboard_self_marker_unreachable_and_non_loopback(self) -> None:
        # Strict loopback URL validator rejects non-loopback, https, credentials, and malformed inputs
        for bad_url in (
            "http://192.0.2.55:8080/",
            "http://10.0.0.1:8080/",
            "http://evil.example.com:8080/",
            "https://127.0.0.1:8443/",
            "http://user:pass@127.0.0.1:9000/",
            "http://127.0.0.1.evil.com:9000/",
            "http://[::ffff:127.0.0.1]:9000/",
            "javascript:alert(1)",
            "",
        ):
            self.assertIsNone(server.validate_strict_loopback_http_url(bad_url), f"must reject {bad_url}")

        self.assertEqual(
            server.validate_strict_loopback_http_url("http://localhost:19001/"),
            ("127.0.0.1", 19001, "http://127.0.0.1:19001"),
        )
        self.assertEqual(
            server.validate_strict_loopback_http_url("http://[::1]:19002/"),
            ("::1", 19002, "http://[::1]:19002"),
        )

        # Standalone non-Collie dashboard: 200 text/html mentioning "Collie" in title, but ZERO Collie Hub shell IDs
        standalone_html = (
            "<!DOCTYPE html><html><head><title>Metrics Dashboard · Collie</title></head>"
            "<body><main id='metrics-root'><h1>Leaderboard</h1></main></body></html>"
        ).encode("utf-8")
        # Another task-radar instance emitting X-Task-Radar-Self header
        collie_shell_html = (
            b'<!DOCTYPE html><html><head><title>Collie</title></head>'
            b'<body><div id="side-full"><nav id="nav-collie"></nav></div>'
            b'<div data-peer="valid-peer"></div></body></html>'
        )
        dash_srv, dash_port, dash_hits, dash_t = self._start_mock_http(html_body=standalone_html, json_tag="dash")
        self_srv, self_port, self_hits, self_t = self._start_mock_http(
            html_body=collie_shell_html,
            json_tag="other-radar",
            extra_headers={"X-Task-Radar-Self": "other-radar-inst-999"},
        )
        good_srv, good_port, good_hits, good_t = self._start_mock_http(html_body=collie_shell_html, json_tag="good")
        native_srv, native_port, _native_hits, native_t = self._start_mock_http(
            html_body=collie_shell_html, json_tag="native"
        )
        dead_port = _pick_unused_loopback_port()
        try:
            with tempfile.TemporaryDirectory() as td:
                cdir = Path(td) / ".collie"
                cdir.mkdir(parents=True)
                self._write_mock_plugin(cdir, "a-non-loopback", web_url="http://192.0.2.55:8080/")
                self._write_mock_plugin(cdir, "b-https-loopback", web_url=f"https://127.0.0.1:{good_port}/")
                self._write_mock_plugin(cdir, "c-unreachable", web_url=f"http://127.0.0.1:{dead_port}/")
                self._write_mock_plugin(cdir, "d-standalone-dash", web_url=f"http://127.0.0.1:{dash_port}/")
                self._write_mock_plugin(cdir, "e-other-radar", web_url=f"http://127.0.0.1:{self_port}/")
                self._write_mock_plugin(cdir, "f-disabled-peer", web_url=f"http://127.0.0.1:{good_port}/", disabled=True)
                self._write_mock_plugin(cdir, "g-bridge-kind", kind="bridge", web_url=f"http://127.0.0.1:{good_port}/")
                self._write_mock_plugin(cdir, "h-native-port", web_url=f"http://127.0.0.1:{native_port}/")
                self._write_mock_plugin(cdir, "z-valid-peer", web_url=f"http://127.0.0.1:{good_port}/")

                srv, t = self._start_server(
                    cdir,
                    upstream_url="auto",
                    fallback_upstream_url=f"http://127.0.0.1:{native_port}",
                )
                try:
                    self.assertEqual(srv.upstream_mode, "auto")
                    self.assertEqual(srv.upstream_url, f"http://127.0.0.1:{good_port}")
                    self.assertEqual(srv.auto_discovered_plugin, "z-valid-peer")
                    # Both standalone dashboard and self-marked peer were probed and rejected
                    self.assertEqual(len(dash_hits), 1)
                    self.assertEqual(len(self_hits), 1)
                    self.assertEqual(len(good_hits), 1)
                finally:
                    self._stop_server(srv, t)
        finally:
            self._stop_mock_http(dash_srv, dash_t)
            self._stop_mock_http(self_srv, self_t)
            self._stop_mock_http(good_srv, good_t)
            self._stop_mock_http(native_srv, native_t)

    def test_auto_upstream_falls_back_cleanly_to_native_hub_when_no_ui_proxy_running(self) -> None:
        standalone_html = b"<!DOCTYPE html><html><head><title>Standalone App</title></head><body>ok</body></html>"
        native_html = (
            b'<!DOCTYPE html><html><head><title>Collie</title></head>'
            b'<body><div id="side-full"><nav id="nav-collie"></nav></div>'
            b'<div data-peer="native-direct"></div></body></html>'
        )
        dash_srv, dash_port, _dash_hits, dash_t = self._start_mock_http(html_body=standalone_html, json_tag="dash")
        native_srv, native_port, native_hits, native_t = self._start_mock_http(
            html_body=native_html, json_tag="native"
        )
        dead_port = _pick_unused_loopback_port()
        try:
            with tempfile.TemporaryDirectory() as td:
                cdir = Path(td) / ".collie"
                cdir.mkdir(parents=True)
                self._write_mock_plugin(cdir, "standalone-app", web_url=f"http://127.0.0.1:{dash_port}/")
                self._write_mock_plugin(cdir, "stopped-proxy", runtime_port=dead_port)

                srv, t = self._start_server(
                    cdir,
                    upstream_url="auto",
                    fallback_upstream_url=f"http://127.0.0.1:{native_port}",
                )
                try:
                    self.assertEqual(srv.upstream_mode, "auto")
                    self.assertEqual(srv.upstream_url, f"http://127.0.0.1:{native_port}")
                    self.assertEqual(srv.fallback_upstream_url, f"http://127.0.0.1:{native_port}")
                    self.assertIsNone(srv.auto_discovered_plugin)

                    conn = http.client.HTTPConnection("127.0.0.1", srv.bound_port, timeout=3.0)
                    try:
                        conn.request("GET", "/api/ping")
                        resp = conn.getresponse()
                        data = json.loads(resp.read().decode("utf-8"))
                        self.assertEqual(resp.status, 200)
                        self.assertEqual(data["from"], "native")
                    finally:
                        conn.close()
                    self.assertEqual(len(native_hits), 1)
                finally:
                    self._stop_server(srv, t)
        finally:
            self._stop_mock_http(dash_srv, dash_t)
            self._stop_mock_http(native_srv, native_t)

    def test_explicit_upstream_overrides_auto_cleanly(self) -> None:
        collie_shell = (
            b'<!DOCTYPE html><html><head><title>Collie</title></head>'
            b'<body><div id="side-full"><nav id="nav-collie"></nav></div></body></html>'
        )
        peer_srv, peer_port, peer_hits, peer_t = self._start_mock_http(html_body=collie_shell, json_tag="peer")
        explicit_srv, explicit_port, explicit_hits, explicit_t = self._start_mock_http(
            html_body=collie_shell, json_tag="explicit"
        )
        native_srv, native_port, _native_hits, native_t = self._start_mock_http(
            html_body=collie_shell, json_tag="native"
        )
        try:
            with tempfile.TemporaryDirectory() as td:
                cdir = Path(td) / ".collie"
                cdir.mkdir(parents=True)
                self._write_mock_plugin(cdir, "peer-ui-proxy", web_url=f"http://127.0.0.1:{peer_port}/")

                srv, t = self._start_server(
                    cdir,
                    upstream_url=f"http://127.0.0.1:{explicit_port}",
                    fallback_upstream_url=f"http://127.0.0.1:{native_port}",
                )
                try:
                    self.assertEqual(srv.upstream_mode, "explicit")
                    self.assertEqual(srv.upstream_url, f"http://127.0.0.1:{explicit_port}")
                    conn = http.client.HTTPConnection("127.0.0.1", srv.bound_port, timeout=3.0)
                    try:
                        conn.request("GET", "/_task_radar/api/health")
                        h_resp = conn.getresponse()
                        h_data = json.loads(h_resp.read().decode("utf-8"))
                        self.assertEqual(h_data["upstream_mode"], "explicit")
                        self.assertEqual(h_data["upstream"], f"http://127.0.0.1:{explicit_port}")

                        conn.request("GET", "/api/check")
                        resp = conn.getresponse()
                        data = json.loads(resp.read().decode("utf-8"))
                        self.assertEqual(resp.status, 200)
                        self.assertEqual(data["from"], "explicit")
                    finally:
                        conn.close()
                    self.assertEqual(len(explicit_hits), 1)
                    self.assertEqual(len(peer_hits), 0)
                finally:
                    self._stop_server(srv, t)
        finally:
            self._stop_mock_http(peer_srv, peer_t)
            self._stop_mock_http(explicit_srv, explicit_t)
            self._stop_mock_http(native_srv, native_t)

    def test_loop_breaker_origin_hop_and_real_cycle_fallback_immediately(self) -> None:
        native_html = (
            b'<!DOCTYPE html><html><head><title>Collie</title></head>'
            b'<body><div id="side-full"></div><div data-src="fallback"></div></body></html>'
        )
        fb_srv, fb_port, fb_hits, fb_t = self._start_mock_http(html_body=native_html, json_tag="fallback")

        # Looping peer proxy that forwards every request back to task-radar's bound_port
        loop_target_port: List[int] = [0]
        loop_peer_hits: List[Dict[str, str]] = []

        class _LoopingPeerHandler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                pass

            def do_GET(self) -> None:
                captured = {k.lower(): v for k, v in self.headers.items()}
                loop_peer_hits.append(captured)
                target = loop_target_port[0]
                fwd_hdrs: Dict[str, str] = {"Host": f"127.0.0.1:{target}", "Connection": "close"}
                for h in ("X-Task-Radar-Hop", "X-Task-Radar-Origin"):
                    val = self.headers.get(h)
                    if val is not None:
                        fwd_hdrs[h] = val
                c = http.client.HTTPConnection("127.0.0.1", target, timeout=3.0)
                try:
                    c.request("GET", self.path, headers=fwd_hdrs)
                    r = c.getresponse()
                    data = r.read()
                    self.send_response(r.status)
                    self.send_header("Content-Type", r.getheader("Content-Type") or "application/json")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                finally:
                    c.close()

        loop_srv = ThreadingHTTPServer(("127.0.0.1", 0), _LoopingPeerHandler)
        loop_port = loop_srv.server_address[1]
        loop_t = threading.Thread(target=loop_srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        loop_t.start()

        try:
            with tempfile.TemporaryDirectory() as td:
                cdir = Path(td) / ".collie"
                cdir.mkdir(parents=True)
                srv, t = self._start_server(
                    cdir,
                    upstream_url=f"http://127.0.0.1:{loop_port}",
                    fallback_upstream_url=f"http://127.0.0.1:{fb_port}",
                )
                loop_target_port[0] = srv.bound_port
                try:
                    conn = http.client.HTTPConnection("127.0.0.1", srv.bound_port, timeout=4.0)
                    try:
                        # 1) Inbound X-Task-Radar-Origin == self -> bypasses primary directly to fallback
                        conn.request("GET", "/api/loop-origin", headers={"X-Task-Radar-Origin": srv.instance_id})
                        r1 = conn.getresponse()
                        d1 = json.loads(r1.read().decode("utf-8"))
                        self.assertEqual(r1.status, 200)
                        self.assertEqual(d1["from"], "fallback")
                        self.assertEqual(d1["hop"], "1")
                        self.assertEqual(len(loop_peer_hits), 0)

                        # 2) Inbound X-Task-Radar-Hop >= 2 -> bypasses primary directly to fallback
                        conn.request("GET", "/api/loop-hop", headers={"X-Task-Radar-Hop": "2"})
                        r2 = conn.getresponse()
                        d2 = json.loads(r2.read().decode("utf-8"))
                        self.assertEqual(r2.status, 200)
                        self.assertEqual(d2["from"], "fallback")
                        self.assertEqual(d2["hop"], "3")
                        self.assertEqual(len(loop_peer_hits), 0)

                        # 3) Real live 2-proxy cycle: client -> task-radar -> looping_peer -> task-radar -> fallback
                        conn.request("GET", "/api/real-cycle")
                        r3 = conn.getresponse()
                        d3 = json.loads(r3.read().decode("utf-8"))
                        self.assertEqual(r3.status, 200)
                        self.assertEqual(d3["from"], "fallback")
                        self.assertEqual(d3["hop"], "2")
                        self.assertIn(srv.instance_id, d3["origin"])
                        # Looping peer was hit exactly once; second entry into task-radar broke the cycle cleanly
                        self.assertEqual(len(loop_peer_hits), 1)
                        self.assertEqual(loop_peer_hits[0].get("x-task-radar-hop"), "1")
                        self.assertEqual(loop_peer_hits[0].get("x-task-radar-origin"), srv.instance_id)

                        # 4) Hard emergency abort at hop >= 4
                        conn.request("GET", "/api/hard-loop", headers={"X-Task-Radar-Hop": "4"})
                        r4 = conn.getresponse()
                        d4 = json.loads(r4.read().decode("utf-8"))
                        self.assertEqual(r4.status, 508)
                        self.assertEqual(d4["error"], "proxy_loop_detected")
                    finally:
                        conn.close()

                    # 5) WebSocket upgrade with X-Task-Radar-Hop: 2 also bypasses primary directly to fallback
                    ws_received: List[bytes] = []
                    ws_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                    ws_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                    ws_sock.bind(("127.0.0.1", 0))
                    ws_sock.listen(2)
                    ws_fb_port = ws_sock.getsockname()[1]

                    def _ws_fb_once() -> None:
                        ws_sock.settimeout(3.0)
                        try:
                            cli, _ = ws_sock.accept()
                            try:
                                cli.settimeout(2.0)
                                req_bytes = cli.recv(4096)
                                ws_received.append(req_bytes)
                                cli.sendall(
                                    b"HTTP/1.1 101 Switching Protocols\r\n"
                                    b"Upgrade: websocket\r\n"
                                    b"Connection: Upgrade\r\n\r\n"
                                )
                            finally:
                                cli.close()
                        except OSError:
                            pass

                    ws_t = threading.Thread(target=_ws_fb_once, daemon=True)
                    ws_t.start()
                    srv_ws, t_ws = self._start_server(
                        cdir,
                        upstream_url=f"http://127.0.0.1:{loop_port}",
                        fallback_upstream_url=f"http://127.0.0.1:{ws_fb_port}",
                    )
                    try:
                        with socket.create_connection(("127.0.0.1", srv_ws.bound_port), timeout=3.0) as cs:
                            cs.settimeout(3.0)
                            cs.sendall(
                                (
                                    f"GET /ws HTTP/1.1\r\n"
                                    f"Host: 127.0.0.1:{srv_ws.bound_port}\r\n"
                                    f"Upgrade: websocket\r\n"
                                    f"Connection: Upgrade\r\n"
                                    f"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
                                    f"Sec-WebSocket-Version: 13\r\n"
                                    f"X-Task-Radar-Hop: 2\r\n\r\n"
                                ).encode("ascii")
                            )
                            ws_resp = cs.recv(4096)
                        self.assertIn(b"101 Switching Protocols", ws_resp)
                    finally:
                        self._stop_server(srv_ws, t_ws)
                        ws_t.join(timeout=2.0)
                        ws_sock.close()

                    self.assertEqual(len(ws_received), 1)
                    self.assertIn(b"X-Task-Radar-Hop: 3", ws_received[0])
                    self.assertIn(f"X-Task-Radar-Origin: {srv_ws.instance_id}".encode("ascii"), ws_received[0])
                    # Primary looping peer was NOT touched by the looped WS request
                    self.assertEqual(len(loop_peer_hits), 1)
                    self.assertEqual(len(fb_hits), 3)
                finally:
                    self._stop_server(srv, t)
        finally:
            self._stop_mock_http(loop_srv, loop_t)
            self._stop_mock_http(fb_srv, fb_t)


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
            self.assertEqual(data["version"], "0.9.6")

    def test_status_py_exposes_upstream_mode_and_resolved_upstream(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            cdir = Path(td) / ".collie"
            ddir = cdir / "task-radar"
            ddir.mkdir(parents=True)
            listen_port = _pick_unused_loopback_port()
            peer_port = _pick_unused_loopback_port()
            inst_id = "inst-status-auto-1"
            (ddir / "config.json").write_text(
                json.dumps({"listen_port": listen_port, "upstream_url": "auto"}),
                encoding="utf-8",
            )
            (ddir / "daemon.pid").write_text(f"{os.getpid()}\n", encoding="utf-8")
            (ddir / "runtime.json").write_text(
                json.dumps(
                    {
                        "pid": os.getpid(),
                        "port": listen_port,
                        "instance_id": inst_id,
                        "upstream_mode": "auto",
                        "upstream_url": f"http://127.0.0.1:{peer_port}",
                        "started_at": time.time() - 12,
                    }
                ),
                encoding="utf-8",
            )
            fake_health = {
                "ok": True,
                "plugin": "task-radar",
                "pid": os.getpid(),
                "port": listen_port,
                "bound_port": listen_port,
                "instance_id": inst_id,
                "started_at": time.time() - 12,
                "upstream_mode": "auto",
                "upstream": f"http://127.0.0.1:{peer_port}",
                "sse_clients": 1,
            }
            captured: List[Dict[str, Any]] = []
            with (
                mock.patch.dict(
                    os.environ,
                    {"HOME": td, "COLLIE_DIR": str(cdir)},
                    clear=False,
                ),
                mock.patch.object(status, "_probe_pid_file", return_value=(os.getpid(), True)),
                mock.patch.object(status, "_is_task_radar_process", return_value=True),
                mock.patch.object(status, "_probe_health", return_value=(True, fake_health)),
                mock.patch.object(
                    status,
                    "_emit",
                    side_effect=lambda payload, code: (captured.append(payload) or code),
                ),
            ):
                os.environ.pop("COLLIE_HOME", None)
                os.environ.pop("COLLIE_CONFIG_FILE", None)
                rc = status.main()
            self.assertEqual(rc, 0)
            self.assertEqual(len(captured), 1)
            out = captured[0]
            self.assertEqual(out["state"], "running")
            self.assertEqual(out["upstream_mode"], "auto")
            self.assertEqual(out["upstream"], f"http://127.0.0.1:{peer_port}")
            self.assertIn(f"-> http://127.0.0.1:{peer_port} [auto]", out["summary"])


class TestFrontendAndManifestHygiene(unittest.TestCase):
    def test_manifest_config_and_layout_conventions(self) -> None:
        manifest = json.loads((PLUGIN_DIR / "plugin.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["schema_version"], 2)
        self.assertEqual(manifest["version"], "0.9.6")
        self.assertEqual(manifest["name"], "牧群总览")
        self.assertNotIn("web_url", manifest)
        self.assertEqual(manifest["permissions"]["access"], "read_write")
        self.assertEqual(manifest["permissions"]["write_confirmation"], "none")
        schema_keys = [item["key"] for item in manifest["config_schema"]]
        self.assertNotIn("theme", schema_keys)
        schema_by_key = {item["key"]: item for item in manifest["config_schema"]}
        self.assertEqual(schema_by_key["upstream_url"]["default"], "auto")

        cfg_example = json.loads((PLUGIN_DIR / "config.example.json").read_text(encoding="utf-8"))
        self.assertNotIn("theme", cfg_example)
        self.assertEqual(cfg_example["upstream_url"], "auto")

        # Shared repo root LICENSE only (no per-plugin LICENSE) and no binary GIFs inside plugin/
        self.assertFalse((PLUGIN_DIR / "LICENSE").exists())
        self.assertEqual(list(PLUGIN_DIR.rglob("*.gif")), [])

        # All versioned modules aligned at 0.9.6
        self.assertEqual(collector.__version__, "0.9.6")
        self.assertEqual(server.__version__, "0.9.6")
        self.assertEqual(status.DEFAULT_VERSION, "0.9.6")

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

        # NodeList / HTMLCollection safety: zero .querySelectorAll(...).find(...) and zero Array.isArray(...children)
        self.assertIn("Array.from(dom.pipeNodes.querySelectorAll", sidebar_js)
        self.assertIn("Array.from(dom.archiveList.querySelectorAll", sidebar_js)
        self.assertIsNone(re.search(r"querySelectorAll\([^)]*\)\s*\.find\s*\(", sidebar_js))
        self.assertIsNone(re.search(r"Array\.isArray\s*\([^)]*\.children\b", sidebar_js))
        self.assertIsNone(re.search(r"Array\.isArray\s*\([^)]*\.children\b", inject_js))

        # CSS.escape, prefers-reduced-motion, no whole-body MutationObserver
        self.assertIn("CSS.escape", inject_js)
        self.assertIn("prefers-reduced-motion: reduce", sidebar_js)
        self.assertNotIn("obs.observe(document.body", inject_js)
        self.assertNotIn("bodyObs.observe(doc.body", inject_js)

        # Dead/demo/coupled/DOM-sync code completely pruned (collector.py is sole source of truth)
        self.assertNotIn("buildDemoSnapshot", sidebar_js)
        self.assertNotIn("DEMO_FLOW_SEQUENCE", sidebar_js)
        self.assertNotIn("DEMO_FLOW_SEQUENCE", physics_js)
        self.assertNotIn("createJellySpring", physics_js)
        self.assertNotIn("createSloshOscillator", physics_js)
        self.assertNotIn("createBubbleEngine", physics_js)
        self.assertNotIn("expandedArchivedTopic", sidebar_js)
        self.assertNotIn("recentFlowMeta", sidebar_js)
        self.assertNotIn("readCollieThreadsDom", inject_js)
        self.assertNotIn("readNativeThreadsDom", inject_js)
        self.assertNotIn("syncNativeThreads", inject_js)
        self.assertNotIn("task-radar-dom-sync", inject_js)
        self.assertNotIn("task-radar-dom-sync", sidebar_js)
        self.assertNotIn("applyDomSyncMessage", sidebar_js)
        self.assertNotIn("state.domSync", inject_js)
        self.assertNotIn("state.domSync", sidebar_js)
        self.assertNotIn("pushDomSyncToIframe", inject_js)
        self.assertNotIn("syncDomTopics", inject_js)

        # Zero nested <button> inside <div role="button">
        self.assertNotIn('setAttribute("role", "button")', sidebar_js)

        # Opt 3: .pipe-expand-btn:hover and :focus-visible must use bucket semantic --tr-row-accent* tokens
        sidebar_css = (STATIC_DIR / "sidebar.css").read_text(encoding="utf-8")
        hover_m = re.search(r"\.pipe-expand-btn:hover\s*\{([^}]*)\}", sidebar_css)
        self.assertIsNotNone(hover_m)
        hover_body = hover_m.group(1) if hover_m else ""
        self.assertIn("var(--tr-row-accent-bg", hover_body)
        self.assertIn("var(--tr-row-accent-border", hover_body)
        self.assertIn("var(--tr-row-accent,", hover_body)
        self.assertNotIn("--tr-cobalt-ink", hover_body)
        focus_m = re.search(r"\.pipe-expand-btn:focus-visible\s*\{([^}]*)\}", sidebar_css)
        self.assertIsNotNone(focus_m)
        focus_body = focus_m.group(1) if focus_m else ""
        self.assertIn("var(--tr-row-accent", focus_body)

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
                "if (I.PLUGIN_VERSION !== '0.9.6') process.exit(15);"
                "if (typeof I.readCollieThreadsDom !== 'undefined') process.exit(16);"
                "if (typeof I.readNativeThreadsDom !== 'undefined') process.exit(17);"
                "if (I.LOCAL_ARCHIVE_STORAGE_KEY !== 'taskRadar.archivedTopics.v1') process.exit(18);"
                "if (typeof I.applyLocalArchiveToCounts !== 'function') process.exit(19);"
                "console.log('JS_OK');"
            )
            res = subprocess.run([node_bin, "-e", js_probe], capture_output=True, text=True, timeout=5.0)
            self.assertEqual(res.returncode, 0, f"JS runtime check failed: {res.stderr}")
            self.assertIn("JS_OK", res.stdout)

    def test_inject_strict_postmessage_and_local_archive_parity_via_node(self) -> None:
        node_bin = shutil.which("node")
        if not node_bin:
            self.skipTest("node is not installed")

        harness = r"""
const assert = require("assert");
const inject = require(process.argv[1]);

function makeHtmlCollection(backing) {
  return new Proxy({}, {
    get(_t, prop) {
      if (prop === Symbol.iterator) {
        return function* () { for (let i = 0; i < backing.length; i++) yield backing[i]; };
      }
      if (prop === "length") return backing.length;
      if (prop === "item") return (idx) => (idx >= 0 && idx < backing.length ? backing[idx] : null);
      if (prop === Symbol.toStringTag) return "HTMLCollection";
      if (typeof prop === "string" && /^\d+$/.test(prop)) return backing[Number(prop)];
      return undefined;
    },
    has(_t, prop) {
      if (prop === "length" || prop === "item" || prop === Symbol.iterator) return true;
      if (typeof prop === "string" && /^\d+$/.test(prop)) {
        const n = Number(prop);
        return n >= 0 && n < backing.length;
      }
      return false;
    },
    ownKeys() { return backing.map((_, i) => String(i)); },
    getOwnPropertyDescriptor(_t, prop) {
      if (typeof prop === "string" && /^\d+$/.test(prop)) {
        const n = Number(prop);
        if (n >= 0 && n < backing.length) return { enumerable: true, configurable: true, value: backing[n] };
      }
      return undefined;
    },
  });
}

function makeEl(tag, opts = {}) {
  const attrs = Object.assign({}, opts.attrs || {});
  const _children = [];
  const children = makeHtmlCollection(_children);
  const listeners = {};
  const el = {
    tagName: String(tag || "div").toUpperCase(),
    id: opts.id || "",
    className: opts.className || "",
    hidden: Boolean(opts.hidden),
    textContent: opts.textContent || "",
    children,
    parentElement: null,
    nextSibling: null,
    dataset: Object.assign({}, opts.dataset || {}),
    contentWindow: opts.contentWindow || null,
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k); },
    setAttribute(k, v) {
      attrs[k] = String(v);
      if (k === "id") el.id = String(v);
    },
    removeAttribute(k) { delete attrs[k]; },
    appendChild(c) {
      if (_children.length > 0) _children[_children.length - 1].nextSibling = c;
      c.parentElement = el;
      c.nextSibling = null;
      _children.push(c);
      return c;
    },
    insertBefore(c, ref) {
      const idx = ref ? _children.indexOf(ref) : -1;
      if (idx < 0) return el.appendChild(c);
      c.parentElement = el;
      _children.splice(idx, 0, c);
      for (let i = 0; i < _children.length; i++) {
        _children[i].nextSibling = _children[i + 1] || null;
      }
      return c;
    },
    addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
    dispatch(ev, arg) { (listeners[ev] || []).forEach((fn) => fn(arg)); },
    querySelector(sel) {
      const found = el.querySelectorAll(sel);
      return found.length > 0 ? found[0] : null;
    },
    querySelectorAll(sel) {
      const out = [];
      const matches = (node) => {
        if (sel === ".tr-summary") return node.className.split(/\s+/).includes("tr-summary");
        if (sel === ".tr-action") return node.className.split(/\s+/).includes("tr-action");
        if (sel === "header.side-head") return node.tagName === "HEADER" && node.className.includes("side-head");
        if (sel === "nav.side-nav") return node.tagName === "NAV" && node.className.includes("side-nav");
        if (sel === "[data-tr-folded]") return node.hasAttribute("data-tr-folded");
        return false;
      };
      const walk = (n) => {
        for (const ch of n.children || []) {
          if (matches(ch)) out.push(ch);
          walk(ch);
        }
      };
      walk(el);
      return out;
    },
  };
  return el;
}

// Build mock Collie sidebar DOM (preserving #nav-collie, #nav-auto, #side-plugins, footer.side-foot)
const head = makeEl("head");
const sideFull = makeEl("div", { id: "side-full" });
const sideHead = makeEl("header", { className: "side-head" });
const sideNav = makeEl("nav", { className: "side-nav" });
const navCollie = makeEl("a", { id: "nav-collie" });
const navAuto = makeEl("a", { id: "nav-auto" });
sideNav.appendChild(navCollie);
sideNav.appendChild(navAuto);
const sideScroll = makeEl("div", { className: "side-scroll" });
const sidePlugins = makeEl("div", { id: "side-plugins" });
const sideFoot = makeEl("footer", { className: "side-foot" });
sideFull.appendChild(sideHead);
sideFull.appendChild(sideNav);
sideFull.appendChild(sideScroll);
sideFull.appendChild(sidePlugins);
sideFull.appendChild(sideFoot);

const postedMessages = [];
const fakeIframeWin = {
  postMessage(payload, targetOrigin) {
    postedMessages.push({ payload, targetOrigin });
  },
};

const winListeners = {};
const doc = {
  head,
  documentElement: makeEl("html", { attrs: { "data-theme": "light", "data-coat": "warm" } }),
  getElementById(id) {
    const walk = (n) => {
      if (n.id === id) return n;
      for (const ch of n.children || []) {
        const hit = walk(ch);
        if (hit) return hit;
      }
      return null;
    };
    return walk(sideFull) || walk(head);
  },
  createElement(tag) {
    const el = makeEl(tag);
    if (String(tag).toLowerCase() === "iframe") {
      el.contentWindow = fakeIframeWin;
    }
    return el;
  },
  querySelector(sel) { return sideFull.querySelector(sel); },
  querySelectorAll(sel) { return sideFull.querySelectorAll(sel); },
};

// 1. Mount controller: verify zero DOM sync, strict same-origin postMessage, chrome preservation
assert.strictEqual(typeof inject.readNativeThreadsDom, "undefined");
const origin = "http://127.0.0.1:17799";
const nowSec = 1800000000;
const nowMs = nowSec * 1000;
const archiveStore = {
  donealpha: { title: "DoneAlpha", archivedAt: nowSec - 600, lastAt: nowSec - 1000, latestEntryId: "e100" },
  donebeta: { title: "DoneBeta", archivedAt: nowSec - 600, lastAt: nowSec - 1000, latestEntryId: "e200" },
  doneexpired: { title: "DoneExpired", archivedAt: nowSec - 31 * 86400, lastAt: nowSec - 31 * 86400, latestEntryId: "e50" },
};
const win = {
  location: { origin, pathname: "/", search: "", href: origin + "/" },
  addEventListener(ev, fn) { (winListeners[ev] = winListeners[ev] || []).push(fn); },
  localStorage: {
    getItem(k) { return k === inject.LOCAL_ARCHIVE_STORAGE_KEY ? JSON.stringify(archiveStore) : null; },
  },
};
const ctrl = inject.mountController({ document: doc, window: win, disableNetwork: true });
assert(ctrl);
assert.strictEqual(typeof ctrl.syncNativeThreads, "undefined");
assert.strictEqual(typeof ctrl.getDomSync, "undefined");

ctrl.setExpanded(true);
assert.strictEqual(sideScroll.getAttribute("data-tr-folded"), "1");
assert.strictEqual(navCollie.getAttribute("data-tr-folded"), null);
assert.strictEqual(navAuto.getAttribute("data-tr-folded"), null);
assert.strictEqual(sidePlugins.getAttribute("data-tr-folded"), null);
assert.strictEqual(sideFoot.getAttribute("data-tr-folded"), null);

// Zero task-radar-dom-sync messages & strict same-origin targetOrigin on every postMessage
assert.strictEqual(
  postedMessages.filter((m) => m.payload && String(m.payload.type || "").includes("dom-sync")).length,
  0
);
for (const m of postedMessages) {
  assert.strictEqual(m.targetOrigin, origin, "must never post with wildcard '*'");
  assert.notStrictEqual(m.targetOrigin, "*");
}

// Foreign origin or wrong source MUST be rejected
for (const fn of winListeners.message || []) {
  fn({ origin: "http://evil.example:9999", source: fakeIframeWin, data: { type: "task-radar-counts", counts: { pending: 99, running: 99, done: 99 } } });
  fn({ origin, source: {}, data: { type: "task-radar-counts", counts: { pending: 88, running: 88, done: 88 } } });
}
assert.deepStrictEqual(ctrl.getCounts(), { pending: 0, running: 0, done: 0, archived: 0 });

// Valid same-origin + exact iframe source updates toggle counts
for (const fn of winListeners.message || []) {
  fn({ origin, source: fakeIframeWin, data: { type: "task-radar-counts", counts: { pending: 2, running: 1, done: 3, archived: 4 } } });
}
assert.deepStrictEqual(ctrl.getCounts(), { pending: 2, running: 1, done: 3, archived: 4 });

// 2. Parity test for applyLocalArchiveToCounts: latestEntryId auto-restore + hasOwnProperty guard + 30d TTL
const adjusted = inject.applyLocalArchiveToCounts(
  { counts: { pending: 1, running: 1, done_unarchived: 4, archived: 1 } },
  [
    // Still archived: same lastAt and same latestEntryId
    { id: "topic:DoneAlpha", title: "DoneAlpha", bucket: "done_unarchived", last_at_ts: nowSec - 1000, latest_entry_id: "e100" },
    // Auto-restored by newer latestEntryId EVEN THOUGH last_at_ts is identical!
    { id: "topic:DoneBeta", title: "DoneBeta", bucket: "done_unarchived", last_at_ts: nowSec - 1000, notebook: { latest_entry_id: "e205" } },
    // Expired (>30 days archivedAt) -> must NOT hide
    { id: "topic:DoneExpired", title: "DoneExpired", bucket: "done_unarchived", last_at_ts: nowSec - 31 * 86400, latest_entry_id: "e50" },
    // Prototype property name ('toString' / 'constructor') -> hasOwnProperty guard prevents false hit
    { id: "topic:toString", title: "toString", bucket: "done_unarchived", last_at_ts: nowSec - 500, latest_entry_id: "e9" },
  ],
  win,
  { nowMs }
);
// Only DoneAlpha is hidden -> done: 4 - 1 = 3, archived: 1 + 1 = 2
assert.deepStrictEqual(adjusted, { pending: 1, running: 1, done: 3, archived: 2 });
console.log("INJECT_PARITY_OK");
"""
        res = subprocess.run(
            [node_bin, "-e", harness, str(STATIC_DIR / "inject.js")],
            capture_output=True,
            text=True,
            timeout=5.0,
        )
        self.assertEqual(res.returncode, 0, f"inject.js parity test failed: {res.stderr}\n{res.stdout}")
        self.assertIn("INJECT_PARITY_OK", res.stdout)

    def test_local_archive_auto_restore_and_manual_restore_via_node(self) -> None:
        node_bin = shutil.which("node")
        if not node_bin:
            self.skipTest("node is not installed")

        harness = r"""
const assert = require("assert");
const fs = require("fs");
const vm = require("vm");

const physicsSrc = fs.readFileSync(process.argv[1], "utf8");
const sidebarSrc = fs.readFileSync(process.argv[2], "utf8");

function makeHtmlCollection(backing) {
  return new Proxy({}, {
    get(_t, prop) {
      if (prop === Symbol.iterator) {
        return function* () { for (let i = 0; i < backing.length; i++) yield backing[i]; };
      }
      if (prop === "length") return backing.length;
      if (prop === "item") return (idx) => (idx >= 0 && idx < backing.length ? backing[idx] : null);
      if (prop === Symbol.toStringTag) return "HTMLCollection";
      if (typeof prop === "string" && /^\d+$/.test(prop)) return backing[Number(prop)];
      return undefined;
    },
    has(_t, prop) {
      if (prop === "length" || prop === "item" || prop === Symbol.iterator) return true;
      if (typeof prop === "string" && /^\d+$/.test(prop)) {
        const n = Number(prop);
        return n >= 0 && n < backing.length;
      }
      return false;
    },
    ownKeys() { return backing.map((_, i) => String(i)); },
    getOwnPropertyDescriptor(_t, prop) {
      if (typeof prop === "string" && /^\d+$/.test(prop)) {
        const n = Number(prop);
        if (n >= 0 && n < backing.length) return { enumerable: true, configurable: true, value: backing[n] };
      }
      return undefined;
    },
  });
}

function makeNode(tag, id) {
  const attrs = {};
  const listeners = {};
  const classes = new Set();
  const _children = [];
  const childrenCol = makeHtmlCollection(_children);
  const node = {
    tagName: String(tag || "div").toUpperCase(),
    id: id || "",
    hidden: false,
    title: "",
    textContent: "",
    dataset: {},
    style: { setProperty() {} },
    children: childrenCol,
    childNodes: childrenCol,
    classList: {
      add(...cs) { cs.forEach((c) => classes.add(c)); },
      remove(...cs) { cs.forEach((c) => classes.delete(c)); },
      toggle(c, force) {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c); else classes.add(c);
        } else if (force) classes.add(c); else classes.delete(c);
      },
      contains(c) { return classes.has(c); },
    },
    get className() { return Array.from(classes).join(" "); },
    set className(v) {
      classes.clear();
      String(v || "").split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
    },
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
    removeAttribute(k) { delete attrs[k]; },
    appendChild(c) {
      if (c && c._isFrag) {
        for (const sub of c.children) node.appendChild(sub);
        return c;
      }
      c.parentElement = node;
      _children.push(c);
      return c;
    },
    append(...items) { items.forEach((i) => node.appendChild(i)); },
    replaceChildren(...items) {
      _children.length = 0;
      items.forEach((i) => node.appendChild(i));
    },
    addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
    hasListener(ev) { return Boolean(listeners[ev] && listeners[ev].length > 0); },
    click(evObj) {
      const ev = Object.assign({ stopPropagation() { ev._stopped = true; }, preventDefault() { ev._prevented = true; } }, evObj || {});
      (listeners.click || []).forEach((fn) => fn(ev));
      return ev;
    },
    dispatchKeydown(key) {
      const ev = { key, stopPropagation() { ev._stopped = true; }, preventDefault() { ev._prevented = true; } };
      // Simulate browser event bubbling from target up to ancestors
      let cur = node;
      while (cur) {
        if (cur._listeners && cur._listeners.keydown) {
          cur._listeners.keydown.forEach((fn) => fn(ev));
        }
        if (ev._stopped) break;
        cur = cur.parentElement;
      }
      // Native <button type="button"> activates ONLY itself on Enter/Space (not sibling buttons)
      if (node.tagName === "BUTTON" && (key === "Enter" || key === " ")) {
        node.click();
      }
      return ev;
    },
    _listeners: listeners,
    parentElement: null,
    getBoundingClientRect() { return { left: 0, top: 0, bottom: 20, width: 260, height: 126 }; },
    querySelector(sel) { return node.querySelectorAll(sel)[0] || null; },
    querySelectorAll(sel) {
      const out = [];
      const clsMatch = sel.startsWith(".") ? sel.slice(1) : null;
      const walk = (n) => {
        for (const ch of n.children || []) {
          if (clsMatch && ch.classList && ch.classList.contains(clsMatch)) out.push(ch);
          walk(ch);
        }
      };
      walk(node);
      return out;
    },
  };
  return node;
}

const byId = new Map();
for (const id of [
  "radar-rail", "live-pill", "live-dot", "live-label", "btn-tab-all", "count-all",
  "tanks-bay", "tanks-stage", "tanks-canvas", "btn-capillary-dep", "burette-readouts",
  "burette-col-pending", "burette-col-running", "burette-col-done",
  "burette-num-pending", "burette-num-running", "burette-num-done",
  "flow-toast", "flow-toast-from-dot", "flow-toast-from", "flow-toast-to", "flow-toast-title",
  "pulse-strip", "pulse-running", "pulse-running-text", "pulse-schedule", "pulse-schedule-text",
  "pulse-done-today", "pulse-today-text", "dep-filter-bar", "dep-filter-text", "btn-dep-filter-clear",
  "pipe-scroll", "pipe-stage", "pipe-svg", "pipe-nodes", "pipe-empty",
  "archive-footer", "btn-archive-toggle", "count-archived", "archive-caret", "archive-list",
]) {
  byId.set(id, makeNode("div", id));
}
// Minimal 2D canvas stub
byId.get("tanks-canvas").getContext = () => null;

const storageBacking = new Map();
const storageMock = {
  getItem(k) { return storageBacking.has(k) ? storageBacking.get(k) : null; },
  setItem(k, v) { storageBacking.set(k, String(v)); },
  removeItem(k) { storageBacking.delete(k); },
};

const parentPosts = [];
const ORIGIN = "http://127.0.0.1:17799";

const mockDoc = {
  readyState: "complete",
  visibilityState: "visible",
  documentElement: makeNode("html"),
  getElementById(id) { return byId.get(id) || null; },
  createElement(tag) { return makeNode(tag); },
  createElementNS(_ns, tag) { return makeNode(tag); },
  createDocumentFragment() {
    const f = makeNode("frag");
    f._isFrag = true;
    return f;
  },
  addEventListener() {},
};

const sandbox = {
  console,
  Math,
  Date,
  Number,
  String,
  Boolean,
  Array,
  Object,
  Map,
  Set,
  JSON,
  URLSearchParams,
  document: mockDoc,
  localStorage: storageMock,
  setTimeout: () => 1,
  clearTimeout: () => {},
  setInterval: () => 1,
  clearInterval: () => {},
  requestAnimationFrame: () => 1,
  cancelAnimationFrame: () => {},
  fetch: () => new Promise(() => {}),
  addEventListener() {},
  location: { origin: ORIGIN, pathname: "/_task_radar/sidebar.html", search: "", href: ORIGIN + "/_task_radar/sidebar.html" },
  parent: {
    postMessage(payload, targetOrigin) {
      parentPosts.push({ payload, targetOrigin });
    },
  },
  matchMedia: () => ({ matches: true, addEventListener() {} }),
  devicePixelRatio: 1,
  __TASK_RADAR_BOOTSTRAP__: {
    counts: { pending: 1, running: 1, done_unarchived: 2, archived: 1 },
    topics: [
      { id: "topic:PendingOne", title: "PendingOne", topic: "PendingOne", bucket: "pending", state: "requires_action", last_at_ts: 1800000010, latest_entry_id: "e10" },
      { id: "topic:RunningOne", title: "RunningOne", topic: "RunningOne", bucket: "running", state: "running", last_at_ts: 1800000020, latest_entry_id: "e20" },
      { id: "topic:DoneAlpha", title: "DoneAlpha", topic: "DoneAlpha", bucket: "done_unarchived", state: "done", last_at_ts: 1800000100, latest_entry_id: "e100" },
      { id: "topic:DoneBeta", title: "DoneBeta", topic: "DoneBeta", bucket: "done_unarchived", state: "done", last_at_ts: 1800000110, latest_entry_id: "e110" },
      { id: "topic:BackendOld", title: "BackendOld", topic: "BackendOld", bucket: "archived", state: "done", last_at_ts: 1799800000, latest_entry_id: "e05" },
    ],
  },
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
sandbox.self = sandbox;

vm.createContext(sandbox);
vm.runInContext(physicsSrc, sandbox);
vm.runInContext(sidebarSrc, sandbox);

const S = sandbox.TaskRadarSidebar;
const eqCounts = (expected) => assert.deepStrictEqual(JSON.parse(JSON.stringify(S.getLiveCounts())), expected);
assert.strictEqual(S.PLUGIN_VERSION, "0.9.6");
assert.strictEqual(S.LOCAL_ARCHIVE_STORAGE_KEY, "taskRadar.archivedTopics.v1");
assert.strictEqual(S.LOCAL_ARCHIVE_TTL_MS, 30 * 86400 * 1000);
assert.strictEqual(typeof S.applyDomSyncMessage, "undefined");
eqCounts({ pending: 1, running: 1, done: 2, archived: 1 });
assert.strictEqual(byId.get("count-all").textContent, "4");
assert.strictEqual(byId.get("count-archived").textContent, "1");

// 1. Verify `×` archive button exists ONLY on done_unarchived rows (single sibling button, zero duplicates)
const pipeNodes = byId.get("pipe-nodes");
assert.strictEqual(Array.isArray(pipeNodes.children), false, "mock children must emulate real browser HTMLCollection");
const doneRows = Array.from(pipeNodes.children).filter((n) => n.dataset.bucket === "done");
const activeRows = Array.from(pipeNodes.children).filter((n) => n.dataset.bucket !== "done");
assert.strictEqual(doneRows.length, 2);
for (const n of activeRows) {
  assert.strictEqual(n.querySelectorAll(".topic-archive-btn").length, 0, "pending/running must not have archive X");
}
const alphaRow = doneRows.find((n) => n.dataset.topic === "topic:DoneAlpha");
assert(alphaRow);
assert.strictEqual(alphaRow.querySelectorAll(".topic-archive-btn").length, 1, "done row has single sibling archive X button");
assert.strictEqual(alphaRow.querySelectorAll(".nb-locate-btn").length, 0, "redundant bottom locate button must be removed");
const archBtn = alphaRow.querySelector(".topic-archive-btn");
assert(archBtn, "done_unarchived card must render .topic-archive-btn");
assert.strictEqual(archBtn.title, "归档话题");
assert.strictEqual(archBtn.getAttribute("aria-label"), "归档此话题");

// 2. Click `×` on DoneAlpha -> archives locally, updates counts, posts to parent with exact origin
parentPosts.length = 0;
const clickEv = archBtn.click();
assert.strictEqual(clickEv._stopped, true, "archive click must stopPropagation");

const stored1 = JSON.parse(storageMock.getItem("taskRadar.archivedTopics.v1"));
assert(stored1.donealpha && stored1.donealpha.title === "DoneAlpha" && stored1.donealpha.latestEntryId === "e100");
eqCounts({ pending: 1, running: 1, done: 1, archived: 2 });
assert.strictEqual(byId.get("count-all").textContent, "3");
assert.strictEqual(byId.get("burette-num-done").textContent, "01");
assert.strictEqual(byId.get("count-archived").textContent, "2");

const countPosts = parentPosts.filter((m) => m.payload && m.payload.type === "task-radar-counts");
assert(countPosts.length >= 1, "must post updated counts to inject.js");
const latestCountPost = countPosts[countPosts.length - 1];
assert.strictEqual(latestCountPost.targetOrigin, ORIGIN);
assert.strictEqual(latestCountPost.payload.counts.done, 1);
assert.strictEqual(latestCountPost.payload.counts.archived, 2);

// Archived drawer has BackendOld (no restore btn) and DoneAlpha (has subtle `恢复` btn)
const archList = byId.get("archive-list");
assert.strictEqual(archList.children.length, 2);
const backendEntry = Array.from(archList.children).find((n) => n.dataset.topic === "topic:BackendOld");
const localEntry = Array.from(archList.children).find((n) => n.dataset.topic === "topic:DoneAlpha");
assert(backendEntry && backendEntry.querySelectorAll(".topic-restore-btn").length === 0);
assert(localEntry && localEntry.querySelectorAll(".topic-restore-btn").length >= 1);

// 3. Auto-restore Case A: DoneAlpha moves to `running` in fresh snapshot -> auto-deleted from storage & reappears
S.applyBackendSnapshot({
  counts: { pending: 1, running: 2, done_unarchived: 1, archived: 1 },
  topics: [
    { id: "topic:PendingOne", title: "PendingOne", topic: "PendingOne", bucket: "pending", state: "requires_action", last_at_ts: 1800000010, latest_entry_id: "e10" },
    { id: "topic:RunningOne", title: "RunningOne", topic: "RunningOne", bucket: "running", state: "running", last_at_ts: 1800000020, latest_entry_id: "e20" },
    { id: "topic:DoneAlpha", title: "DoneAlpha", topic: "DoneAlpha", bucket: "running", state: "running", last_at_ts: 1800000100, latest_entry_id: "e100" },
    { id: "topic:DoneBeta", title: "DoneBeta", topic: "DoneBeta", bucket: "done_unarchived", state: "done", last_at_ts: 1800000110, latest_entry_id: "e110" },
    { id: "topic:BackendOld", title: "BackendOld", topic: "BackendOld", bucket: "archived", state: "done", last_at_ts: 1799800000, latest_entry_id: "e05" },
  ],
});
const storedAfterRun = JSON.parse(storageMock.getItem("taskRadar.archivedTopics.v1"));
assert.strictEqual(storedAfterRun.donealpha, undefined, "moving to running must auto-restore");
eqCounts({ pending: 1, running: 2, done: 1, archived: 1 });

// 4. Auto-restore Case B: Archive DoneBeta, then newer activity (`latest_entry_id` / `last_at_ts`) arrives -> auto-restores
const betaRow = Array.from(byId.get("pipe-nodes").children).find((n) => n.dataset.topic === "topic:DoneBeta");
betaRow.querySelector(".topic-archive-btn").click();
eqCounts({ pending: 1, running: 2, done: 0, archived: 2 });

S.applyBackendSnapshot({
  counts: { pending: 1, running: 2, done_unarchived: 1, archived: 1 },
  topics: [
    { id: "topic:PendingOne", title: "PendingOne", topic: "PendingOne", bucket: "pending", state: "requires_action", last_at_ts: 1800000010, latest_entry_id: "e10" },
    { id: "topic:RunningOne", title: "RunningOne", topic: "RunningOne", bucket: "running", state: "running", last_at_ts: 1800000020, latest_entry_id: "e20" },
    { id: "topic:DoneAlpha", title: "DoneAlpha", topic: "DoneAlpha", bucket: "running", state: "running", last_at_ts: 1800000100, latest_entry_id: "e100" },
    {
      id: "topic:DoneBeta",
      title: "DoneBeta",
      topic: "DoneBeta",
      bucket: "done_unarchived",
      state: "done",
      last_at_ts: 1800000999,
      latest_entry_id: "e115",
      notebook: {
        recent_workers: [
          { name: "hub-beta-worker", label: "Beta任务", state: "home", status: "gone", elapsed_sec: 120 },
        ],
      },
    },
    { id: "topic:BackendOld", title: "BackendOld", topic: "BackendOld", bucket: "archived", state: "done", last_at_ts: 1799800000, latest_entry_id: "e05" },
  ],
});
const storedAfterActivity = JSON.parse(storageMock.getItem("taskRadar.archivedTopics.v1"));
assert.strictEqual(storedAfterActivity.donebeta, undefined, "newer activity must auto-restore");
eqCounts({ pending: 1, running: 2, done: 1, archived: 1 });

// 5. Manual restore via `恢复` button inside archived drawer
const betaRow2 = Array.from(byId.get("pipe-nodes").children).find((n) => n.dataset.topic === "topic:DoneBeta");
betaRow2.querySelector(".topic-archive-btn").click();
eqCounts({ pending: 1, running: 2, done: 0, archived: 2 });
const archivedBetaEntry = Array.from(byId.get("archive-list").children).find((n) => n.dataset.topic === "topic:DoneBeta");
assert(archivedBetaEntry);
const restoreBtn = archivedBetaEntry.querySelector(".topic-restore-btn");
assert(restoreBtn && restoreBtn.textContent === "恢复");
const restoreEv = restoreBtn.click();
assert.strictEqual(restoreEv._stopped, true, "restore click must stopPropagation");
eqCounts({ pending: 1, running: 2, done: 1, archived: 1 });
assert.strictEqual(JSON.parse(storageMock.getItem("taskRadar.archivedTopics.v1")).donebeta, undefined);

// 6. Sibling <button> ARIA & keyboard regression: zero <div role="button"> nesting; Enter/Space on action button does NOT trigger parent/sibling expand
function assertNoRoleButtonDivs(root) {
  const walk = (n) => {
    if (n.tagName === "DIV") {
      assert.notStrictEqual(n.getAttribute("role"), "button", `DIV.${n.className} must never have role="button"`);
      assert.strictEqual(n.getAttribute("tabindex"), null, `DIV.${n.className} must not have tabindex`);
    }
    for (const ch of n.children || []) walk(ch);
  };
  walk(root);
}
assertNoRoleButtonDivs(byId.get("pipe-nodes"));
assertNoRoleButtonDivs(byId.get("archive-list"));

const pipeBetaNode = Array.from(byId.get("pipe-nodes").children).find((n) => n.dataset.topic === "topic:DoneBeta");
const pipeBetaRow = pipeBetaNode.querySelector(".pipe-row");
assert.strictEqual(pipeBetaRow.tagName, "DIV");
assert.strictEqual(pipeBetaRow.hasListener("keydown"), false, ".pipe-row container must not have manual keydown simulation");
const pipeBetaTrigger = pipeBetaRow.querySelector(".pipe-row-trigger");
const pipeBetaExpand = pipeBetaRow.querySelector(".pipe-expand-btn");
const pipeBetaArchBtn = pipeBetaRow.querySelector(".topic-archive-btn");
assert.strictEqual(pipeBetaTrigger.tagName, "BUTTON");
assert.strictEqual(pipeBetaExpand.tagName, "BUTTON");
assert.strictEqual(pipeBetaArchBtn.tagName, "BUTTON");
assert.strictEqual(pipeBetaTrigger.parentElement, pipeBetaRow);
assert.strictEqual(pipeBetaExpand.parentElement, pipeBetaRow);
assert.strictEqual(pipeBetaArchBtn.parentElement, pipeBetaRow);
assert.strictEqual(pipeBetaTrigger.querySelector(".topic-archive-btn"), null, "archive button must be sibling, not nested inside trigger");
assert.strictEqual(pipeBetaTrigger.querySelector(".pipe-expand-btn"), null, "expand chevron button must be sibling, not nested inside trigger");

// Pressing Enter on sibling archive button archives DoneBeta WITHOUT expanding it!
pipeBetaArchBtn.dispatchKeydown("Enter");
assert.strictEqual(pipeBetaNode.classList.contains("is-selected"), false, "Enter on archive button must not trigger parent expand");
eqCounts({ pending: 1, running: 2, done: 0, archived: 2 });

// Archived row: plain flex DIV + sibling trigger <button> + sibling restore <button> (NO expand button in archive); Space restores cleanly!
assertNoRoleButtonDivs(byId.get("archive-list"));
const archBetaWrap = Array.from(byId.get("archive-list").children).find((n) => n.dataset.topic === "topic:DoneBeta");
const archBetaRow = archBetaWrap.querySelector(".archive-row");
assert.strictEqual(archBetaRow.tagName, "DIV");
assert.strictEqual(archBetaRow.hasListener("keydown"), false, ".archive-row must not have manual keydown simulation");
const archBetaTrigger = archBetaRow.querySelector(".archive-row-trigger");
const archBetaExpand = archBetaRow.querySelector(".pipe-expand-btn");
const archBetaRestore = archBetaRow.querySelector(".topic-restore-btn");
assert.strictEqual(archBetaTrigger.tagName, "BUTTON");
assert.strictEqual(archBetaExpand, null, "archived rows must NOT render an expand button");
assert.strictEqual(archBetaRestore.tagName, "BUTTON");
assert.strictEqual(archBetaTrigger.parentElement, archBetaRow);
assert.strictEqual(archBetaRestore.parentElement, archBetaRow);
// Verify archived list is sorted strictly reverse-chronologically (DoneBeta 1800000110 before BackendOld 1799800000)
assert.strictEqual(byId.get("archive-list").children[0].dataset.topic, "topic:DoneBeta");
assert.strictEqual(byId.get("archive-list").children[1].dataset.topic, "topic:BackendOld");
archBetaRestore.dispatchKeydown(" ");
eqCounts({ pending: 1, running: 2, done: 1, archived: 1 });

// 7. Protect `depended_by_active` / `pinned_by_active_dep` Done topics: hide `×` and reject programmatic archive
S.applyBackendSnapshot({
  counts: { pending: 0, running: 1, done_unarchived: 2, archived: 0 },
  topics: [
    {
      id: "topic:ActiveConsumer",
      title: "ActiveConsumer",
      topic: "ActiveConsumer",
      bucket: "running",
      state: "running",
      depends_on: [{ topic: "PinnedDepDone", bucket: "done_unarchived" }],
      last_at_ts: 1800001200,
      latest_entry_id: "e300",
    },
    {
      id: "topic:PinnedDepDone",
      title: "PinnedDepDone",
      topic: "PinnedDepDone",
      bucket: "done_unarchived",
      state: "done",
      pinned_by_active_dep: true,
      depended_by: [{ topic: "ActiveConsumer", bucket: "running" }],
      last_at_ts: 1800001100,
      latest_entry_id: "e290",
    },
    {
      id: "topic:IndependentDone",
      title: "IndependentDone",
      topic: "IndependentDone",
      bucket: "done_unarchived",
      state: "done",
      last_at_ts: 1800001050,
      latest_entry_id: "e280",
    },
  ],
});
const pinnedDoneEl = Array.from(byId.get("pipe-nodes").children).find((n) => n.dataset.topic === "topic:PinnedDepDone");
const indepDoneEl = Array.from(byId.get("pipe-nodes").children).find((n) => n.dataset.topic === "topic:IndependentDone");
assert(pinnedDoneEl && indepDoneEl);
assert.strictEqual(pinnedDoneEl.querySelectorAll(".topic-archive-btn").length, 0, "depended_by_active Done topic MUST hide X archive button");
assert.strictEqual(indepDoneEl.querySelectorAll(".topic-archive-btn").length, 1, "non-depended Done topic MUST keep single X archive button");
const pinnedTopicObj = S.getEffectiveSnapshot().topics.find((t) => t.id === "topic:PinnedDepDone");
assert.strictEqual(S.archiveTopicLocally(pinnedTopicObj), false, "programmatic archive of depended_by_active topic must be rejected");

// 8. Automatic localStorage pruning: (a) 30-day expired entries (both sec & ms), (b) topic moving to backend `archived`
const nowMs = Date.now();
const nowSec = Math.floor(nowMs / 1000);
storageMock.setItem(
  S.LOCAL_ARCHIVE_STORAGE_KEY,
  JSON.stringify({
    expiredsec: { title: "ExpiredSec", archivedAt: nowSec - 31 * 86400, lastAt: nowSec - 32 * 86400, latestEntryId: "e1" },
    expiredms: { title: "ExpiredMs", archivedAt: nowMs - 31 * 86400 * 1000, lastAt: nowSec - 32 * 86400, latestEntryId: "e2" },
    naturallyarchived: { title: "NaturallyArchived", archivedAt: nowSec - 3600, lastAt: nowSec - 7200, latestEntryId: "e3" },
    freshkept: { title: "FreshKept", archivedAt: nowSec - 3600, lastAt: nowSec - 3600, latestEntryId: "e4" },
  })
);
S.applyBackendSnapshot({
  counts: { pending: 0, running: 0, done_unarchived: 1, archived: 1 },
  topics: [
    { id: "topic:NaturallyArchived", title: "NaturallyArchived", topic: "NaturallyArchived", bucket: "archived", state: "done", last_at_ts: nowSec - 7200, latest_entry_id: "e3" },
    { id: "topic:FreshKept", title: "FreshKept", topic: "FreshKept", bucket: "done_unarchived", state: "done", last_at_ts: nowSec - 3600, latest_entry_id: "e4" },
  ],
});
const prunedStore = JSON.parse(storageMock.getItem(S.LOCAL_ARCHIVE_STORAGE_KEY));
assert.strictEqual(prunedStore.expiredsec, undefined, ">30d entry (sec) must be pruned");
assert.strictEqual(prunedStore.expiredms, undefined, ">30d entry (ms) must be pruned");
assert.strictEqual(prunedStore.naturallyarchived, undefined, "backend-archived topic must be pruned from localStorage");
assert(prunedStore.freshkept && prunedStore.freshkept.title === "FreshKept", "fresh local archive entry must be retained");
eqCounts({ pending: 0, running: 0, done: 0, archived: 2 });
const natArchEntry = Array.from(byId.get("archive-list").children).find((n) => n.dataset.topic === "topic:NaturallyArchived");
assert(natArchEntry && natArchEntry.querySelectorAll(".topic-restore-btn").length === 0, "naturally backend-archived topic must not show local restore button");

// 9. Restricted storage context (localStorage throws) must fail-safe without crashing
sandbox.localStorage = {
  getItem() { throw new Error("SecurityError"); },
  setItem() { throw new Error("SecurityError"); },
};
S.applyBackendSnapshot({
  counts: { pending: 0, running: 1, done_unarchived: 1, archived: 0 },
  topics: [
    { id: "topic:RunningOne", title: "RunningOne", topic: "RunningOne", bucket: "running", state: "running", last_at_ts: 1800000020, latest_entry_id: "e20" },
    { id: "topic:DoneBeta", title: "DoneBeta", topic: "DoneBeta", bucket: "done_unarchived", state: "done", last_at_ts: 1800000999, latest_entry_id: "e115" },
  ],
});
assert.strictEqual(S.archiveTopicLocally({ id: "topic:DoneBeta", title: "DoneBeta", last_at_ts: 1800000999, latest_entry_id: "e115" }), true);
assert.strictEqual(S.getLiveCounts().done, 0);
assert.strictEqual(S.restoreTopicLocally({ id: "topic:DoneBeta", title: "DoneBeta" }), true);
assert.strictEqual(S.getLiveCounts().done, 1);

for (const m of parentPosts) {
  assert.strictEqual(m.targetOrigin, ORIGIN);
  assert.notStrictEqual(m.targetOrigin, "*");
}
console.log("LOCAL_ARCHIVE_RESTORE_OK");
"""
        res = subprocess.run(
            [
                node_bin,
                "-e",
                harness,
                str(STATIC_DIR / "physics_engine.js"),
                str(STATIC_DIR / "sidebar.js"),
            ],
            capture_output=True,
            text=True,
            timeout=5.0,
        )
        self.assertEqual(res.returncode, 0, f"sidebar.js local archive test failed: {res.stderr}\n{res.stdout}")
        self.assertIn("LOCAL_ARCHIVE_RESTORE_OK", res.stdout)

    def test_sibling_button_aria_and_keyboard_regression_via_node(self) -> None:
        node_bin = shutil.which("node")
        if not node_bin:
            self.skipTest("node is not installed")

        harness = r"""
const assert = require("assert");
const fs = require("fs");
const vm = require("vm");

const physicsSrc = fs.readFileSync(process.argv[1], "utf8");
const sidebarSrc = fs.readFileSync(process.argv[2], "utf8");

function makeHtmlCollection(backing) {
  return new Proxy({}, {
    get(_t, prop) {
      if (prop === Symbol.iterator) {
        return function* () { for (let i = 0; i < backing.length; i++) yield backing[i]; };
      }
      if (prop === "length") return backing.length;
      if (prop === "item") return (idx) => (idx >= 0 && idx < backing.length ? backing[idx] : null);
      if (prop === Symbol.toStringTag) return "HTMLCollection";
      if (typeof prop === "string" && /^\d+$/.test(prop)) return backing[Number(prop)];
      return undefined;
    },
    has(_t, prop) {
      if (prop === "length" || prop === "item" || prop === Symbol.iterator) return true;
      if (typeof prop === "string" && /^\d+$/.test(prop)) {
        const n = Number(prop);
        return n >= 0 && n < backing.length;
      }
      return false;
    },
    ownKeys() { return backing.map((_, i) => String(i)); },
    getOwnPropertyDescriptor(_t, prop) {
      if (typeof prop === "string" && /^\d+$/.test(prop)) {
        const n = Number(prop);
        if (n >= 0 && n < backing.length) return { enumerable: true, configurable: true, value: backing[n] };
      }
      return undefined;
    },
  });
}

function makeNode(tag, id) {
  const attrs = {};
  const listeners = {};
  const classes = new Set();
  const _children = [];
  const childrenCol = makeHtmlCollection(_children);
  const node = {
    tagName: String(tag || "div").toUpperCase(),
    id: id || "",
    type: "",
    hidden: false,
    title: "",
    textContent: "",
    dataset: {},
    style: { setProperty() {} },
    children: childrenCol,
    childNodes: childrenCol,
    parentElement: null,
    _listeners: listeners,
    classList: {
      add(...cs) { cs.forEach((c) => classes.add(c)); },
      remove(...cs) { cs.forEach((c) => classes.delete(c)); },
      toggle(c, force) {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c); else classes.add(c);
        } else if (force) classes.add(c); else classes.delete(c);
      },
      contains(c) { return classes.has(c); },
    },
    get className() { return Array.from(classes).join(" "); },
    set className(v) {
      classes.clear();
      String(v || "").split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
    },
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
    removeAttribute(k) { delete attrs[k]; },
    appendChild(c) {
      if (c && c._isFrag) {
        for (const sub of c.children) node.appendChild(sub);
        return c;
      }
      c.parentElement = node;
      _children.push(c);
      return c;
    },
    append(...items) { items.forEach((i) => node.appendChild(i)); },
    replaceChildren(...items) {
      _children.length = 0;
      items.forEach((i) => node.appendChild(i));
    },
    addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
    click(evObj) {
      const ev = Object.assign({ stopPropagation() { ev._stopped = true; }, preventDefault() { ev._prevented = true; } }, evObj || {});
      (listeners.click || []).forEach((fn) => fn(ev));
      return ev;
    },
    pressKey(key) {
      const ev = { key, stopPropagation() { ev._stopped = true; }, preventDefault() { ev._prevented = true; } };
      let cur = node;
      while (cur) {
        if (cur._listeners && cur._listeners.keydown) {
          cur._listeners.keydown.forEach((fn) => fn(ev));
        }
        if (ev._stopped) break;
        cur = cur.parentElement;
      }
      if (node.tagName === "BUTTON" && (key === "Enter" || key === " ")) {
        node.click();
      }
      return ev;
    },
    getBoundingClientRect() { return { left: 0, top: 0, bottom: 20, width: 260, height: 126 }; },
    querySelector(sel) { return node.querySelectorAll(sel)[0] || null; },
    querySelectorAll(sel) {
      const out = [];
      const clsMatch = sel.startsWith(".") ? sel.slice(1) : null;
      const walk = (n) => {
        for (const ch of n.children || []) {
          if (clsMatch && ch.classList && ch.classList.contains(clsMatch)) out.push(ch);
          walk(ch);
        }
      };
      walk(node);
      return out;
    },
  };
  return node;
}

const byId = new Map();
for (const id of [
  "radar-rail", "live-pill", "live-dot", "live-label", "btn-tab-all", "count-all",
  "tanks-bay", "tanks-stage", "tanks-canvas", "btn-capillary-dep", "burette-readouts",
  "burette-col-pending", "burette-col-running", "burette-col-done",
  "burette-num-pending", "burette-num-running", "burette-num-done",
  "flow-toast", "flow-toast-from-dot", "flow-toast-from", "flow-toast-to", "flow-toast-title",
  "pulse-strip", "pulse-running", "pulse-running-text", "pulse-schedule", "pulse-schedule-text",
  "pulse-done-today", "pulse-today-text", "dep-filter-bar", "dep-filter-text", "btn-dep-filter-clear",
  "pipe-scroll", "pipe-stage", "pipe-svg", "pipe-nodes", "pipe-empty",
  "archive-footer", "btn-archive-toggle", "count-archived", "archive-caret", "archive-list",
]) {
  byId.set(id, makeNode("div", id));
}
byId.get("tanks-canvas").getContext = () => null;

const store = new Map();
const sandbox = {
  console, Math, Date, Number, String, Boolean, Array, Object, Map, Set, JSON, URLSearchParams,
  document: {
    readyState: "complete",
    visibilityState: "visible",
    documentElement: makeNode("html"),
    getElementById(id) { return byId.get(id) || null; },
    createElement(tag) { return makeNode(tag); },
    createElementNS(_ns, tag) { return makeNode(tag); },
    createDocumentFragment() { const f = makeNode("frag"); f._isFrag = true; return f; },
    addEventListener() {},
  },
  localStorage: {
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
  },
  setTimeout: () => 1, clearTimeout: () => {},
  setInterval: () => 1, clearInterval: () => {},
  requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
  fetch: () => new Promise(() => {}),
  addEventListener() {},
  location: { origin: "http://127.0.0.1:17799", pathname: "/_task_radar/sidebar.html", search: "", href: "http://127.0.0.1:17799/_task_radar/sidebar.html" },
  parent: { postMessage() {} },
  matchMedia: () => ({ matches: true, addEventListener() {} }),
  devicePixelRatio: 1,
  __TASK_RADAR_BOOTSTRAP__: {
    counts: { pending: 0, running: 0, done_unarchived: 2, archived: 0 },
    topics: [
      {
        id: "topic:KeyboardDone",
        title: "KeyboardDone",
        topic: "KeyboardDone",
        bucket: "done_unarchived",
        state: "done",
        last_at_ts: 1800000200,
        latest_entry_id: "e55",
        notebook: {
          recent_workers: [
            { name: "hub-kb-worker", label: "键盘校验任务", status: "gone", state: "home", elapsed_sec: 85 },
          ],
        },
      },
      {
        id: "topic:PlainChatDone",
        title: "PlainChatDone",
        topic: "PlainChatDone",
        bucket: "done_unarchived",
        state: "done",
        last_at_ts: 1800000100,
        latest_entry_id: "e54",
      },
    ],
  },
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
sandbox.self = sandbox;
vm.createContext(sandbox);
vm.runInContext(physicsSrc, sandbox);
vm.runInContext(sidebarSrc, sandbox);

function assertZeroNestedButtonsOrRoleButtons(root) {
  const walk = (n, insideButton) => {
    if (n.tagName === "DIV") {
      assert.notStrictEqual(n.getAttribute("role"), "button", `DIV.${n.className} must not have role="button"`);
      assert.strictEqual(n.getAttribute("tabindex"), null, `DIV.${n.className} must not have tabindex`);
    }
    if (n.tagName === "BUTTON") {
      assert.strictEqual(insideButton, false, `Nested <button> detected inside another <button>: .${n.className}`);
    }
    const nextInside = insideButton || n.tagName === "BUTTON";
    for (const ch of n.children || []) walk(ch, nextInside);
  };
  walk(root, false);
}

const pipeNodes = byId.get("pipe-nodes");
const archiveList = byId.get("archive-list");
assertZeroNestedButtonsOrRoleButtons(pipeNodes);

// 0. Plain chat done topic with zero workers/router_busy/timers/deps has NO .pipe-expand-btn and NO .topic-notebook
const plainNode = Array.from(pipeNodes.children).find((n) => n.dataset.topic === "topic:PlainChatDone");
const plainRow = plainNode.querySelector(".pipe-row");
assert.strictEqual(plainRow.children.length, 2, "plain done row only has trigger + hover-revealed archive X");
assert(plainRow.children[0].classList.contains("pipe-row-trigger"));
assert(plainRow.children[1].classList.contains("topic-archive-btn"));
assert.strictEqual(plainNode.querySelector(".pipe-expand-btn"), null, "plain chat topic must NOT show expand button");
assert.strictEqual(plainNode.querySelector(".topic-notebook"), null, "plain chat topic must NOT render empty drawer");

// 1. Expandable .pipe-row: plain DIV with 3 sibling <button type="button"> children (trigger + SVG chevron + archive)
const nodeEl = Array.from(pipeNodes.children).find((n) => n.dataset.topic === "topic:KeyboardDone");
const pipeRow = nodeEl.querySelector(".pipe-row");
assert.strictEqual(pipeRow.tagName, "DIV");
assert(pipeRow.classList.contains("has-expand") && pipeRow.classList.contains("has-archive"));
assert.strictEqual(pipeRow.children.length, 3);
assert.strictEqual(pipeRow.children[0].tagName, "BUTTON");
assert.strictEqual(pipeRow.children[0].type, "button");
assert.strictEqual(pipeRow.children[1].tagName, "BUTTON");
assert.strictEqual(pipeRow.children[1].type, "button");
assert.strictEqual(pipeRow.children[2].tagName, "BUTTON");
assert.strictEqual(pipeRow.children[2].type, "button");
assert(pipeRow.children[0].classList.contains("pipe-row-trigger"));
assert(pipeRow.children[1].classList.contains("pipe-expand-btn"));
assert(pipeRow.children[2].classList.contains("topic-archive-btn"));
assert.strictEqual(pipeRow.children[1].getAttribute("aria-expanded"), "false");
assert.strictEqual(pipeRow.children[1].textContent, "", "chevron button must use SVG icon, zero '摘要 ▾' text");
const chevronSvg = pipeRow.children[1].querySelector(".pipe-expand-chevron");
assert(chevronSvg && chevronSvg.tagName === "SVG", "expand button must render crisp <svg> chevron");
assert.strictEqual(pipeRow.children[1].title, "展开 Subagent 状态");
assert.strictEqual(nodeEl.querySelector(".nb-locate-btn"), null, "redundant bottom locate button must not exist");

// 2. Enter/Space on sibling SVG chevron toggles Subagent status panel WITHOUT clobbering <svg> or invoking locate
pipeRow.children[1].pressKey("Enter");
assert.strictEqual(nodeEl.classList.contains("is-selected"), true);
assert.strictEqual(pipeRow.children[1].getAttribute("aria-expanded"), "true");
assert(pipeRow.children[1].querySelector(".pipe-expand-chevron"), "<svg> chevron must survive expand toggle");
assert.strictEqual(pipeRow.children[1].title, "收起 Subagent 状态");
assert.strictEqual(nodeEl.querySelector(".topic-notebook").hidden, false);
pipeRow.children[1].pressKey(" ");
assert.strictEqual(nodeEl.classList.contains("is-selected"), false);
assert.strictEqual(pipeRow.children[1].getAttribute("aria-expanded"), "false");
assert(pipeRow.children[1].querySelector(".pipe-expand-chevron"), "<svg> chevron must survive collapse toggle");
assert.strictEqual(nodeEl.querySelector(".topic-notebook").hidden, true);

// 3. Space on sibling .topic-archive-btn archives WITHOUT triggering expand on .pipe-expand-btn
pipeRow.children[2].pressKey(" ");
assert.strictEqual(nodeEl.classList.contains("is-selected"), false, "Space on .topic-archive-btn must not expand row");
assert.strictEqual(sandbox.TaskRadarSidebar.getLiveCounts().done, 1);
assert.strictEqual(sandbox.TaskRadarSidebar.getLiveCounts().archived, 1);

// 4. Archived .archive-row: plain DIV with 2 sibling <button type="button"> children (trigger + restore; NO expand button in archive); Enter on .topic-restore-btn restores cleanly
assertZeroNestedButtonsOrRoleButtons(archiveList);
const archWrap = archiveList.children[0];
const archRow = archWrap.querySelector(".archive-row");
assert.strictEqual(archRow.tagName, "DIV");
assert.strictEqual(archRow.children.length, 2);
assert.strictEqual(archRow.children[0].tagName, "BUTTON");
assert.strictEqual(archRow.children[0].type, "button");
assert.strictEqual(archRow.children[1].tagName, "BUTTON");
assert.strictEqual(archRow.children[1].type, "button");
assert(archRow.children[0].classList.contains("archive-row-trigger"));
assert(archRow.children[1].classList.contains("topic-restore-btn"));
assert.strictEqual(archRow.querySelector(".pipe-expand-btn"), null, "archived rows must NOT render expand chevron");

archRow.children[1].pressKey("Enter");
assert.strictEqual(sandbox.TaskRadarSidebar.getLiveCounts().done, 2);
assert.strictEqual(sandbox.TaskRadarSidebar.getLiveCounts().archived, 0);
console.log("SIBLING_BUTTON_KEYBOARD_OK");
"""
        res = subprocess.run(
            [
                node_bin,
                "-e",
                harness,
                str(STATIC_DIR / "physics_engine.js"),
                str(STATIC_DIR / "sidebar.js"),
            ],
            capture_output=True,
            text=True,
            timeout=5.0,
        )
        self.assertEqual(res.returncode, 0, f"sibling button keyboard test failed: {res.stderr}\n{res.stdout}")
        self.assertIn("SIBLING_BUTTON_KEYBOARD_OK", res.stdout)

    def test_locate_topic_prefers_collie_threads_list_pick_and_title_in_inject_js_via_node(self) -> None:
        """Bug 1 regression (inject.js): match #collie-threads-list .th-pop-item via data-th-pick,
        data-th-latest/data-th-focus/data-thread-root/data-root-id, or child .th-pop-title text/title attr,
        preferring native thread drawer over main-chat scroll, and honestly returning ok=false when missing."""
        node_bin = shutil.which("node")
        if not node_bin:
            self.skipTest("node binary not installed")

        harness = r"""
const assert = require("assert");
const inject = require(process.argv[1]);

function makeHtmlCollection(backing) {
  return new Proxy({}, {
    get(_t, prop) {
      if (prop === Symbol.iterator) {
        return function* () { for (let i = 0; i < backing.length; i++) yield backing[i]; };
      }
      if (prop === "length") return backing.length;
      if (prop === "item") return (idx) => (idx >= 0 && idx < backing.length ? backing[idx] : null);
      if (prop === Symbol.toStringTag) return "HTMLCollection";
      if (typeof prop === "string" && /^\d+$/.test(prop)) return backing[Number(prop)];
      return undefined;
    },
    has(_t, prop) {
      if (prop === "length" || prop === "item" || prop === Symbol.iterator) return true;
      if (typeof prop === "string" && /^\d+$/.test(prop)) {
        const n = Number(prop);
        return n >= 0 && n < backing.length;
      }
      return false;
    },
    ownKeys() { return backing.map((_, i) => String(i)); },
    getOwnPropertyDescriptor(_t, prop) {
      if (typeof prop === "string" && /^\d+$/.test(prop)) {
        const n = Number(prop);
        if (n >= 0 && n < backing.length) return { enumerable: true, configurable: true, value: backing[n] };
      }
      return undefined;
    },
  });
}

function makeEl(tag, opts) {
  opts = opts || {};
  const attrs = Object.assign({}, opts.attrs || {});
  const classes = new Set((opts.className || "").split(/\s+/).filter(Boolean));
  const listeners = {};
  const _children = [];
  const el = {
    tagName: tag.toUpperCase(),
    id: opts.id || "",
    dataset: Object.assign({}, opts.dataset || {}),
    children: makeHtmlCollection(_children),
    parentElement: null,
    clicked: 0,
    scrolled: 0,
    _text: opts.textContent || "",
    get textContent() {
      if (_children.length === 0) return el._text;
      return [el._text, ..._children.map((c) => c.textContent)].filter(Boolean).join(" ");
    },
    set textContent(v) { el._text = String(v || ""); _children.length = 0; },
    classList: {
      add(c) { classes.add(c); },
      remove(c) { classes.delete(c); },
      contains(c) { return classes.has(c); },
    },
    get className() { return Array.from(classes).join(" "); },
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k); },
    removeAttribute(k) { delete attrs[k]; },
    appendChild(c) { c.parentElement = el; _children.push(c); return c; },
    addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
    click() {
      el.clicked += 1;
      (listeners.click || []).forEach((fn) => fn({ target: el }));
    },
    scrollIntoView() { el.scrolled += 1; },
    _matchesSimple(part) {
      const s = part.trim();
      if (!s) return false;
      // Parse tag / .class / [attr="val"] / [attr]
      let rest = s;
      const tagM = rest.match(/^([a-zA-Z0-9_-]+)/);
      if (tagM) {
        if (el.tagName !== tagM[1].toUpperCase()) return false;
        rest = rest.slice(tagM[1].length);
      }
      const clsMatches = [...rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)];
      for (const m of clsMatches) {
        if (!classes.has(m[1])) return false;
      }
      const attrMatches = [...rest.matchAll(/\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g)];
      for (const m of attrMatches) {
        const val = el.getAttribute(m[1]);
        if (m[2] !== undefined) {
          if (val !== m[2]) return false;
        } else {
          if (!el.hasAttribute(m[1])) return false;
        }
      }
      return true;
    },
    querySelectorAll(selector) {
      const parts = selector.split(",").map((x) => x.trim()).filter(Boolean);
      const out = [];
      const walk = (n) => {
        for (const ch of n.children) {
          if (parts.some((p) => ch._matchesSimple(p))) out.push(ch);
          walk(ch);
        }
      };
      walk(el);
      return out;
    },
    querySelector(selector) {
      return el.querySelectorAll(selector)[0] || null;
    },
  };
  return el;
}

const body = makeEl("body");
const navCollie = makeEl("a", { id: "nav-collie", attrs: { "aria-current": "page" } });
const threadsList = makeEl("div", { id: "collie-threads-list" });

// Row 1: exact live Collie Hub DOM shape (<button class="th-pop-item" data-th-pick="e11851" ...> + .th-pop-title + .th-pop-meta-info)
const row1 = makeEl("button", {
  className: "th-pop-item is-active",
  attrs: {
    "data-th-pick": "e11851",
    "data-th-latest": "e11900",
    "data-th-focus": "e11900",
    "title": "Alpha Pipeline · 2026-12-18",
  },
  dataset: { thPick: "e11851", thLatest: "e11900", thFocus: "e11900" },
});
row1.appendChild(makeEl("div", { className: "th-pop-title", textContent: "Alpha Pipeline" }));
row1.appendChild(makeEl("div", { className: "th-pop-meta-info", textContent: "进行中 · 2 分钟前" }));
threadsList.appendChild(row1);

// Row 2: matched via child .th-pop-title[title] attribute + data-root-id, with truncated visible text
const row2 = makeEl("button", {
  className: "th-pop-item",
  attrs: { "data-root-id": "e20010" },
  dataset: { rootId: "e20010" },
});
row2.appendChild(makeEl("div", {
  className: "th-pop-title",
  textContent: "Beta Release…",
  attrs: { title: "Beta Release Checklist" },
}));
row2.appendChild(makeEl("div", { className: "th-pop-meta-info", textContent: "已完成 · 1 小时前" }));
threadsList.appendChild(row2);

// Row 3: inside collapsed [inert] inactive section
const inactiveToggle = makeEl("button", {
  className: "np-th-inactive-toggle",
  attrs: { "data-th-inactive-toggle": "", "aria-expanded": "false" },
});
const inactiveBody = makeEl("div", { id: "np-th-inactive-list", attrs: { inert: "" } });
inactiveToggle.addEventListener("click", () => {
  inactiveToggle.setAttribute("aria-expanded", "true");
  inactiveBody.removeAttribute("inert");
});
const row3 = makeEl("button", {
  className: "th-pop-item",
  attrs: { "data-th-pick": "e30001", "data-th-topic": "Gamma Archived" },
  dataset: { thPick: "e30001", thTopic: "Gamma Archived" },
});
row3.appendChild(makeEl("div", { className: "th-pop-title", textContent: "Gamma Archived" }));
inactiveBody.appendChild(row3);
threadsList.appendChild(inactiveToggle);
threadsList.appendChild(inactiveBody);

// Main chat messages: one overlaps row1's latest entry (must still prefer #collie-threads-list!), one is event-only fallback
const msgOverlap = makeEl("div", { className: "msg", attrs: { "data-id": "e11900" } });
const evtFallback = makeEl("div", { className: "event", attrs: { "data-id": "e40005" } });
body.appendChild(navCollie);
body.appendChild(threadsList);
body.appendChild(msgOverlap);
body.appendChild(evtFallback);

const doc = {
  getElementById(id) {
    if (id === "collie-threads-list") return threadsList;
    if (id === "nav-collie") return navCollie;
    return null;
  },
  querySelectorAll(sel) { return body.querySelectorAll(sel); },
  querySelector(sel) { return body.querySelector(sel); },
};
const win = { setTimeout: () => 1 };

// 1. Match via data-th-pick (prefers #collie-threads-list over .msg[data-id])
const r1 = inject.locateTopicInMainChat(doc, win, { topic: "Unrelated", rootId: "e11851", entryId: "e11900" });
assert.strictEqual(r1.ok, true);
assert.strictEqual(r1.method, "collie-thread-item");
assert.strictEqual(row1.clicked, 1);
assert.strictEqual(msgOverlap.scrolled, 0, "must prefer #collie-threads-list over main-chat scroll");

// 2. Match via data-th-latest when rootId is omitted
const r2 = inject.locateTopicInMainChat(doc, win, { topic: "Wrong", entryId: "e11900" });
assert.strictEqual(r2.ok, true);
assert.strictEqual(r2.method, "collie-thread-item");
assert.strictEqual(row1.clicked, 2);

// 3. Match via child .th-pop-title text despite noisy .th-pop-meta-info sibling
const r3 = inject.locateTopicInMainChat(doc, win, { topic: "Alpha Pipeline" });
assert.strictEqual(r3.ok, true);
assert.strictEqual(r3.method, "collie-thread-item");
assert.strictEqual(row1.clicked, 3);

// 4. Match via child .th-pop-title[title] attribute
const r4 = inject.locateTopicInMainChat(doc, win, { topic: "Beta Release Checklist" });
assert.strictEqual(r4.ok, true);
assert.strictEqual(r4.method, "collie-thread-item");
assert.strictEqual(row2.clicked, 1);

// 5. Match via data-root-id
const r5 = inject.locateTopicInMainChat(doc, win, { topic: "Any", rootId: "e20010" });
assert.strictEqual(r5.ok, true);
assert.strictEqual(r5.method, "collie-thread-item");
assert.strictEqual(row2.clicked, 2);

// 6. Inactive row inside [inert] expands toggle first and clicks row
const r6 = inject.locateTopicInMainChat(doc, win, { topic: "Gamma Archived" });
assert.strictEqual(r6.ok, true);
assert.strictEqual(r6.method, "collie-thread-item");
assert.strictEqual(inactiveToggle.clicked, 1);
assert.strictEqual(row3.clicked, 1);

// 7. Fallback to .event[data-id] when not in #collie-threads-list
const r7 = inject.locateTopicInMainChat(doc, win, { topic: "Missing From List", entryId: "e40005" });
assert.strictEqual(r7.ok, true);
assert.strictEqual(r7.method, "main-chat-entry");
assert.strictEqual(evtFallback.scrolled, 1);

// 8. Missing topic while ALREADY on #nav-collie -> MUST honestly return ok=false (not fake nav-collie ok=true!)
const r8 = inject.locateTopicInMainChat(doc, win, { topic: "Does Not Exist", entryId: "e99999" });
assert.strictEqual(r8.ok, false);
assert.strictEqual(r8.method, "none");
assert.strictEqual(navCollie.clicked, 0);

// 9. When user is on another view (#nav-collie inactive), switches #nav-collie first before clicking matched thread row
navCollie.removeAttribute("aria-current");
const r9 = inject.locateTopicInMainChat(doc, win, { topic: "Alpha Pipeline" });
assert.strictEqual(r9.ok, true);
assert.strictEqual(r9.method, "collie-thread-item");
assert.strictEqual(navCollie.clicked, 1);
assert.strictEqual(row1.clicked, 4);

console.log("INJECT_LOCATE_TOPIC_OK");
"""
        res = subprocess.run(
            [node_bin, "-e", harness, str(STATIC_DIR / "inject.js")],
            capture_output=True,
            text=True,
            timeout=5.0,
        )
        self.assertEqual(res.returncode, 0, f"inject locate test failed: {res.stderr}\n{res.stdout}")
        self.assertIn("INJECT_LOCATE_TOPIC_OK", res.stdout)

    def test_sidebar_locate_parent_fallback_cross_origin_honest_feedback_and_router_busy_cue_via_node(
        self,
    ) -> None:
        """Bug 1, Bug 2 & P0-3/P1-5 regression (sidebar.js):
        - Proxy mode waits for verified task-radar-locate-result on live .pipe-row / .pipe-row-trigger
          (no premature .is-located; survives SSE re-renders even with real non-Array HTMLCollection children).
        - Native sidebar mode (same-origin parent without inject.js) falls back to read-only click on
          window.parent.document #collie-threads-list (switching inactive #nav-collie first).
        - Cross-origin parent fails safely in try/catch and shows honest .is-locate-failed + '未找到' hint.
        - Router-busy topics display clear 'Collie 处理中' cue in collapsed row and Subagent/Swarm drawer."""
        node_bin = shutil.which("node")
        if not node_bin:
            self.skipTest("node binary not installed")

        harness = r"""
const assert = require("assert");
const fs = require("fs");
const vm = require("vm");

const physicsSrc = fs.readFileSync(process.argv[1], "utf8");
const sidebarSrc = fs.readFileSync(process.argv[2], "utf8");

function makeHtmlCollection(backing) {
  return new Proxy({}, {
    get(_t, prop) {
      if (prop === Symbol.iterator) {
        return function* () { for (let i = 0; i < backing.length; i++) yield backing[i]; };
      }
      if (prop === "length") return backing.length;
      if (prop === "item") return (idx) => (idx >= 0 && idx < backing.length ? backing[idx] : null);
      if (prop === Symbol.toStringTag) return "HTMLCollection";
      if (typeof prop === "string" && /^\d+$/.test(prop)) return backing[Number(prop)];
      return undefined;
    },
    has(_t, prop) {
      if (prop === "length" || prop === "item" || prop === Symbol.iterator) return true;
      if (typeof prop === "string" && /^\d+$/.test(prop)) {
        const n = Number(prop);
        return n >= 0 && n < backing.length;
      }
      return false;
    },
    ownKeys() { return backing.map((_, i) => String(i)); },
    getOwnPropertyDescriptor(_t, prop) {
      if (typeof prop === "string" && /^\d+$/.test(prop)) {
        const n = Number(prop);
        if (n >= 0 && n < backing.length) return { enumerable: true, configurable: true, value: backing[n] };
      }
      return undefined;
    },
  });
}

function makeNode(tag, id, opts) {
  opts = opts || {};
  const attrs = Object.assign({}, opts.attrs || {});
  const classes = new Set((opts.className || "").split(/\s+/).filter(Boolean));
  const listeners = {};
  const _children = [];
  const childrenCol = makeHtmlCollection(_children);
  const node = {
    tagName: tag.toUpperCase(),
    id: id || "",
    type: "",
    title: "",
    hidden: false,
    dataset: Object.assign({}, opts.dataset || {}),
    style: { setProperty() {} },
    children: childrenCol,
    childNodes: childrenCol,
    parentElement: null,
    clicked: 0,
    _text: opts.textContent || "",
    get textContent() {
      if (_children.length === 0) return node._text;
      return [node._text, ..._children.map((c) => c.textContent)].filter(Boolean).join(" ");
    },
    set textContent(v) { node._text = String(v || ""); _children.length = 0; },
    classList: {
      add(...cs) { cs.forEach((c) => classes.add(c)); },
      remove(...cs) { cs.forEach((c) => classes.delete(c)); },
      toggle(c, force) {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c); else classes.add(c);
        } else if (force) classes.add(c); else classes.delete(c);
      },
      contains(c) { return classes.has(c); },
    },
    get className() { return Array.from(classes).join(" "); },
    set className(v) {
      classes.clear();
      String(v || "").split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
    },
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k); },
    removeAttribute(k) { delete attrs[k]; },
    appendChild(c) {
      if (c && c._isFrag) {
        for (const sub of c.children) node.appendChild(sub);
        return c;
      }
      c.parentElement = node;
      _children.push(c);
      return c;
    },
    append(...items) { items.forEach((i) => node.appendChild(i)); },
    replaceChildren(...items) {
      _children.length = 0;
      items.forEach((i) => node.appendChild(i));
    },
    addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
    click() {
      node.clicked += 1;
      (listeners.click || []).forEach((fn) => fn({ stopPropagation() {}, preventDefault() {}, target: node }));
    },
    getBoundingClientRect() { return { left: 0, top: 0, bottom: 20, width: 260, height: 126 }; },
    _matchesSimple(part) {
      const s = part.trim();
      if (!s) return false;
      let rest = s;
      const tagM = rest.match(/^([a-zA-Z0-9_-]+)/);
      if (tagM) {
        if (node.tagName !== tagM[1].toUpperCase()) return false;
        rest = rest.slice(tagM[1].length);
      }
      for (const m of rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
        if (!classes.has(m[1])) return false;
      }
      for (const m of rest.matchAll(/\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g)) {
        const val = node.getAttribute(m[1]);
        if (m[2] !== undefined) {
          if (val !== m[2]) return false;
        } else if (!node.hasAttribute(m[1])) {
          return false;
        }
      }
      return true;
    },
    querySelectorAll(sel) {
      const parts = sel.split(",").map((x) => x.trim()).filter(Boolean);
      const out = [];
      const walk = (n) => {
        for (const ch of n.children || []) {
          if (parts.some((p) => ch._matchesSimple(p))) out.push(ch);
          walk(ch);
        }
      };
      walk(node);
      return out;
    },
    querySelector(sel) { return node.querySelectorAll(sel)[0] || null; },
  };
  return node;
}

const byId = new Map();
for (const id of [
  "radar-rail", "live-pill", "live-dot", "live-label", "btn-tab-all", "count-all",
  "tanks-bay", "tanks-stage", "tanks-canvas", "btn-capillary-dep", "burette-readouts",
  "burette-col-pending", "burette-col-running", "burette-col-done",
  "burette-num-pending", "burette-num-running", "burette-num-done",
  "flow-toast", "flow-toast-from-dot", "flow-toast-from", "flow-toast-to", "flow-toast-title",
  "pulse-strip", "pulse-running", "pulse-running-text", "pulse-schedule", "pulse-schedule-text",
  "pulse-done-today", "pulse-today-text", "dep-filter-bar", "dep-filter-text", "btn-dep-filter-clear",
  "pipe-scroll", "pipe-stage", "pipe-svg", "pipe-nodes", "pipe-empty",
  "archive-footer", "btn-archive-toggle", "count-archived", "archive-caret", "archive-list",
]) {
  byId.set(id, makeNode("div", id));
}
byId.get("tanks-canvas").getContext = () => null;

// Build same-origin parent Collie Hub DOM (without inject.js listener!)
const parentBody = makeNode("body", "");
const parentNavCollie = makeNode("a", "nav-collie");
const parentThreads = makeNode("div", "collie-threads-list");
const parentRow = makeNode("button", "", {
  className: "th-pop-item",
  attrs: { "data-th-pick": "e5001", "data-th-latest": "e5099" },
  dataset: { thPick: "e5001", thLatest: "e5099" },
});
parentRow.appendChild(makeNode("div", "", { className: "th-pop-title", textContent: "RouterBusyTopic" }));
parentRow.appendChild(makeNode("div", "", { className: "th-pop-meta-info", textContent: "Collie 处理中 · 刚刚" }));
parentThreads.appendChild(parentRow);
parentBody.appendChild(parentNavCollie);
parentBody.appendChild(parentThreads);

const parentDoc = {
  getElementById(id) {
    if (id === "collie-threads-list") return parentThreads;
    if (id === "nav-collie") return parentNavCollie;
    return null;
  },
  querySelectorAll(sel) { return parentBody.querySelectorAll(sel); },
  querySelector(sel) { return parentBody.querySelector(sel); },
};

const scheduledTimers = new Map();
let nextTimerId = 1;
const msgListeners = [];
const postedToParent = [];
const parentWin = {
  document: parentDoc,
  setTimeout: () => 1,
  postMessage(payload, targetOrigin) {
    postedToParent.push({ payload, targetOrigin });
  },
};

const store = new Map();
const sandbox = {
  console, Math, Date, Number, String, Boolean, Array, Object, Map, Set, JSON, URLSearchParams,
  document: {
    readyState: "complete",
    visibilityState: "visible",
    documentElement: makeNode("html", ""),
    getElementById(id) { return byId.get(id) || null; },
    createElement(tag) { return makeNode(tag, ""); },
    createElementNS(_ns, tag) { return makeNode(tag, ""); },
    createDocumentFragment() { const f = makeNode("frag", ""); f._isFrag = true; return f; },
    addEventListener() {},
  },
  localStorage: {
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
  },
  setTimeout(fn, delay) {
    const id = nextTimerId++;
    scheduledTimers.set(id, { fn, delay });
    return id;
  },
  clearTimeout(id) { scheduledTimers.delete(id); },
  setInterval: () => 1, clearInterval: () => {},
  requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
  fetch: () => new Promise(() => {}),
  addEventListener(ev, fn) { if (ev === "message") msgListeners.push(fn); },
  location: { origin: "http://127.0.0.1:7788", pathname: "/plugins/task-radar/_task_radar/sidebar.html", search: "", href: "http://127.0.0.1:7788/plugins/task-radar/_task_radar/sidebar.html" },
  parent: parentWin,
  matchMedia: () => ({ matches: true, addEventListener() {} }),
  devicePixelRatio: 1,
  __TASK_RADAR_BOOTSTRAP__: {
    counts: { pending: 0, running: 1, done_unarchived: 0, archived: 0 },
    topics: [
      {
        id: "topic:RouterBusyTopic",
        title: "RouterBusyTopic",
        topic: "RouterBusyTopic",
        bucket: "running",
        state: "running",
        router_busy: true,
        router_busy_cue: "Collie 处理中",
        router_busy_since_sec: 15,
        router_busy_elapsed_sec: 15,
        last_at_ts: 1800000100,
        latest_entry_id: "e5099",
        workers: [],
        notebook: { latest_entry_id: "e5099", recent_workers: [], recent_events: [] },
      },
    ],
  },
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
sandbox.self = sandbox;
vm.createContext(sandbox);
vm.runInContext(physicsSrc, sandbox);
vm.runInContext(sidebarSrc, sandbox);

// 0. Bug 2 UI cue: router_busy topic displays 'Collie 处理中' in collapsed meta and 'Collie 主控处理中' + 'Collie 主控 | 处理中 | 15s' in Subagent panel
const pipeNodes = byId.get("pipe-nodes");
const collapsedMeta = pipeNodes.querySelector(".pipe-row-meta");
assert(collapsedMeta && collapsedMeta.textContent.includes("Collie 处理中"), "collapsed row meta must show 'Collie 处理中' cue");
const swarmHeader = pipeNodes.querySelector(".swarm-header-title");
assert(swarmHeader && swarmHeader.textContent === "Collie 主控处理中", "expanded Swarm header must show 'Collie 主控处理中'");
const routerRow = pipeNodes.querySelector(".swarm-worker-row");
assert(routerRow && routerRow.dataset.workerRole === "router");
assert.strictEqual(routerRow.querySelector(".swarm-status-badge").textContent, "处理中");
assert.strictEqual(routerRow.querySelector(".swarm-worker-label").textContent, "Collie 主控");
assert.strictEqual(routerRow.querySelector(".swarm-worker-dur").textContent, "15s");

// 1. Native sidebar mode (same-origin parent WITHOUT inject.js -> state.hasInjectParent === false):
//    80ms fallback clicks #nav-collie & .th-pop-item!
assert.strictEqual(Array.isArray(pipeNodes.children), false, "pipeNodes.children must be a real non-Array HTMLCollection");
const origNode = Array.from(pipeNodes.children).find((n) => n.dataset.topic === "topic:RouterBusyTopic");
const origRow = origNode.querySelector(".pipe-row");
const origTrigger = origRow.querySelector(".pipe-row-trigger");
assert.strictEqual(Array.isArray(origTrigger.children), false, "trigger.children must be a non-Array HTMLCollection");
scheduledTimers.clear();
origTrigger.click();
assert.strictEqual(origRow.classList.contains("is-located"), false, "still waiting for ack before timeout");
for (const [tid, t] of Array.from(scheduledTimers.entries())) {
  if (t.delay === 80) {
    scheduledTimers.delete(tid);
    t.fn();
  }
}
assert.strictEqual(parentNavCollie.clicked, 1, "must switch inactive #nav-collie first");
assert.strictEqual(parentRow.clicked, 1, "must click matched .th-pop-item in same-origin parent");
assert.strictEqual(origRow.classList.contains("is-located"), true);
assert.strictEqual(origRow.classList.contains("is-active-topic"), true);

// 2. Cross-origin parent (window.parent.document throws SecurityError, still no inject.js) -> safe catch + honest .is-locate-failed + '未找到' hint
scheduledTimers.clear();
const crossOriginParent = {
  get document() { throw new Error("SecurityError: Blocked a frame with origin from accessing a cross-origin frame."); },
  postMessage() {},
};
sandbox.parent = crossOriginParent;
origRow.classList.remove("is-locate-failed", "is-located", "is-active-topic");
origTrigger.click();
for (const [tid, t] of Array.from(scheduledTimers.entries())) {
  if (t.delay === 80) {
    scheduledTimers.delete(tid);
    t.fn();
  }
}
assert.strictEqual(origRow.classList.contains("is-locate-failed"), true);
assert.strictEqual(origRow.classList.contains("is-located"), false);
const failHint4 = origRow.querySelector(".row-locate-hint");
assert(failHint4 && failHint4.hidden === false && failHint4.textContent === "未找到");

// 3. Proxy mode with inject.js ack (ok: true) on mounted .pipe-row -> NO premature .is-located; survives SSE re-render with non-Array HTMLCollection!
sandbox.parent = parentWin;
parentNavCollie.clicked = 0;
parentRow.clicked = 0;
origRow.classList.remove("is-locate-failed", "is-located", "is-active-topic");
postedToParent.length = 0;
origTrigger.click();
assert.strictEqual(origRow.classList.contains("is-located"), false, "must NOT flash .is-located before result arrives");
const locMsg1 = postedToParent.find((m) => m.payload && m.payload.type === "task-radar-locate-topic");
assert(locMsg1 && locMsg1.payload.requestId);
assert.strictEqual(locMsg1.targetOrigin, "http://127.0.0.1:7788");

// Simulate an SSE re-render BEFORE the ack arrives so origRow/origTrigger are detached and freshly mounted!
sandbox.TaskRadarSidebar.applyBackendSnapshot(sandbox.__TASK_RADAR_BOOTSTRAP__);
const remountedNode = Array.from(pipeNodes.children).find((n) => n.dataset.topic === "topic:RouterBusyTopic");
const remountedRow = remountedNode.querySelector(".pipe-row");
assert.notStrictEqual(remountedRow, origRow, "re-render must mount a fresh .pipe-row element");

// Simulate verified same-origin inject.js ack ok:true -> MUST light up the freshly mounted .pipe-row via HTMLCollection lookup!
msgListeners.forEach((fn) => fn({
  origin: "http://127.0.0.1:7788",
  source: parentWin,
  data: { type: "task-radar-locate-result", requestId: locMsg1.payload.requestId, ok: true, method: "collie-thread-item" },
}));
assert.strictEqual(remountedRow.classList.contains("is-located"), true, "live remounted row must flash .is-located across SSE re-render");
assert.strictEqual(remountedRow.classList.contains("is-active-topic"), true, "live remounted row must gain .is-active-topic");
assert.strictEqual(remountedRow.querySelector(".pipe-title").textContent, "RouterBusyTopic", "rich row title must stay intact");
assert.strictEqual(parentRow.clicked, 0, "fallback must be cancelled when inject.js acks");

// 4. Proxy mode with inject.js ack (ok: false) -> honest .is-locate-failed + '未找到' hint without .is-located
postedToParent.length = 0;
remountedRow.querySelector(".pipe-row-trigger").click();
const locMsg2 = postedToParent.find((m) => m.payload && m.payload.type === "task-radar-locate-topic");
assert(locMsg2);
msgListeners.forEach((fn) => fn({
  origin: "http://127.0.0.1:7788",
  source: parentWin,
  data: { type: "task-radar-locate-result", requestId: locMsg2.payload.requestId, ok: false, method: "none" },
}));
assert.strictEqual(remountedRow.classList.contains("is-locate-failed"), true);
assert.strictEqual(remountedRow.classList.contains("is-located"), false);
const failHint2 = remountedRow.querySelector(".row-locate-hint");
assert(failHint2 && failHint2.hidden === false && failHint2.textContent === "未找到");

console.log("SIDEBAR_LOCATE_AND_BUSY_OK");
"""
        res = subprocess.run(
            [
                node_bin,
                "-e",
                harness,
                str(STATIC_DIR / "physics_engine.js"),
                str(STATIC_DIR / "sidebar.js"),
            ],
            capture_output=True,
            text=True,
            timeout=5.0,
        )
        self.assertEqual(res.returncode, 0, f"sidebar locate/busy test failed: {res.stderr}\n{res.stdout}")
        self.assertIn("SIDEBAR_LOCATE_AND_BUSY_OK", res.stdout)

    def test_direct_row_locate_swarm_status_panel_and_svg_chevron_via_node(self) -> None:
        """Design Change 1 + Design Change 2 + Unread Badge regression:
        - Main topic row click directly posts task-radar-locate-topic (opening right-side Collie drawer),
          does NOT expand inline panel, preserves rich row DOM children, and gives honest located pulse
          ONLY when ok === true (never prematurely or on ok === false).
        - Sibling 24x24 vector <svg> chevron button (no '摘要 ▾'/'收起 ▴' text pill) appears ONLY when
          the topic has expandable execution items (workers, recent_workers, router_busy, timers, or deps).
          Pure plain chat topics render NO expand button.
        - Expanded panel is a pure Subagent / Swarm Live Status Panel: compact Swarm header + deduplicated
          per-worker rows (running -> blocked -> error -> done, max 5, remote machine badge + compact duration)
          + optional 1-line footer chips (active timer / blocking dep).
        - ZERO truncated text summaries ('待拍板'/'结论'/'下一步'/'目标' text walls, checklists, event logs).
        - CSS locks [⌄] at a single right-edge x-coordinate (hover/focus-revealed absolute `×` archive button)."""
        node_bin = shutil.which("node")
        if not node_bin:
            self.skipTest("node binary not installed")

        # Verify right-edge alignment, 4-theme RGBA ring tokens, & zero dead/old CSS rules in sidebar.css
        css_src = (STATIC_DIR / "sidebar.css").read_text(encoding="utf-8")
        self.assertIn(".pipe-expand-btn {", css_src)
        self.assertIn("width: 24px;", css_src)
        self.assertIn("height: 24px;", css_src)
        self.assertIn("transform: rotate(180deg);", css_src)
        self.assertIn("position: absolute;", css_src)
        self.assertIn(".pipe-row:focus-within .topic-archive-btn", css_src)
        self.assertIn(".pipe-row.has-expand .topic-archive-btn", css_src)
        self.assertIn("--tr-cobalt-ring:", css_src)
        self.assertIn("--tr-ochre-ring:", css_src)
        self.assertIn("--tr-moss-ring:", css_src)
        self.assertIn("--tr-archived-ring:", css_src)
        self.assertIn("--tr-alert-border:", css_src)
        self.assertNotIn(".nb-kv-row", css_src)
        self.assertNotIn(".archive-expand-btn", css_src)
        self.assertNotIn(".archive-entry.is-expanded", css_src)
        self.assertNotIn("摘要 ▾", css_src)

        harness = r"""
const assert = require("assert");
const fs = require("fs");
const vm = require("vm");

const physicsSrc = fs.readFileSync(process.argv[1], "utf8");
const sidebarSrc = fs.readFileSync(process.argv[2], "utf8");

function makeHtmlCollection(backing) {
  return new Proxy({}, {
    get(_t, prop) {
      if (prop === Symbol.iterator) {
        return function* () { for (let i = 0; i < backing.length; i++) yield backing[i]; };
      }
      if (prop === "length") return backing.length;
      if (prop === "item") return (idx) => (idx >= 0 && idx < backing.length ? backing[idx] : null);
      if (prop === Symbol.toStringTag) return "HTMLCollection";
      if (typeof prop === "string" && /^\d+$/.test(prop)) return backing[Number(prop)];
      return undefined;
    },
    has(_t, prop) {
      if (prop === "length" || prop === "item" || prop === Symbol.iterator) return true;
      if (typeof prop === "string" && /^\d+$/.test(prop)) {
        const n = Number(prop);
        return n >= 0 && n < backing.length;
      }
      return false;
    },
    ownKeys() { return backing.map((_, i) => String(i)); },
    getOwnPropertyDescriptor(_t, prop) {
      if (typeof prop === "string" && /^\d+$/.test(prop)) {
        const n = Number(prop);
        if (n >= 0 && n < backing.length) return { enumerable: true, configurable: true, value: backing[n] };
      }
      return undefined;
    },
  });
}

function makeNode(tag, id, opts) {
  opts = opts || {};
  const attrs = Object.assign({}, opts.attrs || {});
  const classes = new Set((opts.className || "").split(/\s+/).filter(Boolean));
  const listeners = {};
  const _children = [];
  const childrenCol = makeHtmlCollection(_children);
  const node = {
    tagName: tag.toUpperCase(),
    id: id || "",
    type: "",
    title: "",
    hidden: false,
    dataset: Object.assign({}, opts.dataset || {}),
    style: { setProperty() {} },
    children: childrenCol,
    childNodes: childrenCol,
    parentElement: null,
    _text: opts.textContent || "",
    get textContent() {
      if (_children.length === 0) return node._text;
      return [node._text, ..._children.map((c) => c.textContent)].filter(Boolean).join(" ");
    },
    set textContent(v) {
      node._text = String(v || "");
      _children.length = 0;
    },
    classList: {
      add(...cs) { cs.forEach((c) => classes.add(c)); },
      remove(...cs) { cs.forEach((c) => classes.delete(c)); },
      toggle(c, force) {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c); else classes.add(c);
        } else if (force) classes.add(c); else classes.delete(c);
      },
      contains(c) { return classes.has(c); },
    },
    get className() { return Array.from(classes).join(" "); },
    set className(v) {
      classes.clear();
      String(v || "").split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
    },
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k); },
    removeAttribute(k) { delete attrs[k]; },
    appendChild(c) {
      if (c && c._isFrag) {
        for (const sub of c.children) node.appendChild(sub);
        return c;
      }
      c.parentElement = node;
      _children.push(c);
      return c;
    },
    append(...items) { items.forEach((i) => node.appendChild(i)); },
    replaceChildren(...items) {
      _children.length = 0;
      items.forEach((i) => node.appendChild(i));
    },
    addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
    click() {
      const ev = { stopPropagation() { ev._stopped = true; }, preventDefault() { ev._prevented = true; }, target: node };
      (listeners.click || []).forEach((fn) => fn(ev));
      return ev;
    },
    getBoundingClientRect() { return { left: 0, top: 0, bottom: 20, width: 260, height: 126 }; },
    querySelectorAll(sel) {
      const cls = sel.startsWith(".") ? sel.slice(1) : null;
      const out = [];
      const walk = (n) => {
        for (const ch of n.children || []) {
          if (cls && ch.classList && ch.classList.contains(cls)) out.push(ch);
          walk(ch);
        }
      };
      walk(node);
      return out;
    },
    querySelector(sel) { return node.querySelectorAll(sel)[0] || null; },
  };
  return node;
}

const byId = new Map();
for (const id of [
  "radar-rail", "live-pill", "live-dot", "live-label", "btn-tab-all", "count-all",
  "tanks-bay", "tanks-stage", "tanks-canvas", "btn-capillary-dep", "burette-readouts",
  "burette-col-pending", "burette-col-running", "burette-col-done",
  "burette-num-pending", "burette-num-running", "burette-num-done",
  "flow-toast", "flow-toast-from-dot", "flow-toast-from", "flow-toast-to", "flow-toast-title",
  "pulse-strip", "pulse-running", "pulse-running-text", "pulse-schedule", "pulse-schedule-text",
  "pulse-done-today", "pulse-today-text", "dep-filter-bar", "dep-filter-text", "btn-dep-filter-clear",
  "pipe-scroll", "pipe-stage", "pipe-svg", "pipe-nodes", "pipe-empty",
  "archive-footer", "btn-archive-toggle", "count-archived", "archive-caret", "archive-list",
]) {
  byId.set(id, makeNode("div", id));
}
byId.get("tanks-canvas").getContext = () => null;

const ORIGIN = "http://127.0.0.1:17799";
const posted = [];
const msgListeners = [];
const parentWin = {
  postMessage(payload, targetOrigin) { posted.push({ payload, targetOrigin }); },
};

const store = new Map();
const longMdWall =
  "### **请拍板发布方案**：`v0.9.6` 灰度放量计划与回滚开关确认，包含全量配置校验、指标阈值、告警收敛以及双机房流量切换步骤，请审阅后选择方案 A 或方案 B 执行发布。";

const sandbox = {
  console, Math, Date, Number, String, Boolean, Array, Object, Map, Set, JSON, URLSearchParams,
  document: {
    readyState: "complete",
    visibilityState: "visible",
    documentElement: makeNode("html", ""),
    getElementById(id) { return byId.get(id) || null; },
    createElement(tag) { return makeNode(tag, ""); },
    createElementNS(_ns, tag) { return makeNode(tag, ""); },
    createDocumentFragment() { const f = makeNode("frag", ""); f._isFrag = true; return f; },
    addEventListener() {},
  },
  localStorage: {
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
  },
  setTimeout: () => 1, clearTimeout: () => {},
  setInterval: () => 1, clearInterval: () => {},
  requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
  fetch: () => new Promise(() => {}),
  addEventListener(ev, fn) { if (ev === "message") msgListeners.push(fn); },
  location: { origin: ORIGIN, pathname: "/_task_radar/sidebar.html", search: "", href: ORIGIN + "/_task_radar/sidebar.html" },
  parent: parentWin,
  matchMedia: () => ({ matches: true, addEventListener() {} }),
  devicePixelRatio: 1,
  __TASK_RADAR_BOOTSTRAP__: {
    counts: { pending: 1, running: 1, done_unarchived: 2, archived: 2 },
    topics: [
      {
        id: "topic:PendingRich",
        title: "PendingRich",
        topic: "PendingRich",
        bucket: "pending",
        state: "requires_action",
        last_at_ts: 1800000500,
        latest_entry_id: "e500",
        pending_cards: [
          { entry_id: "e500", summary: longMdWall, age_sec: 120 },
          { entry_id: "e490", summary: "Older decision should not be dumped", age_sec: 600 },
        ],
        timers: [{ id: "m101", spec: "in 2h15m", countdown_sec: 8100, text: "Check rollout" }],
        depends_on: [{ topic: "DoneUnread", bucket: "done_unarchived", reason: "上游验收" }],
        workers: [{ name: "hub-old-worker", status: "gone", elapsed_sec: 90 }],
        task_progress: { done: 2, in_progress: 1, todo: 3, slug: "pending-rich" },
        notebook: {
          goal: "完成灰度发布与验证",
          next: "确认方案后执行灰度切换",
          checklist: [
            { status: "done", text: "Checklist item 1" },
            { status: "todo", text: "Checklist item 2" },
          ],
          recent_workers: [{ name: "hub-old-worker", label: "灰度预检", state: "home", status: "gone", elapsed_sec: 90 }],
          recent_events: [
            { entry_id: "e500", summary: "Event 1 should not be dumped" },
            { entry_id: "e499", summary: "Event 2 should not be dumped" },
          ],
        },
      },
      {
        id: "topic:RunningSwarm",
        title: "RunningSwarm",
        topic: "RunningSwarm",
        bucket: "running",
        state: "running",
        last_at_ts: 1800000400,
        latest_entry_id: "e400",
        workers: [
          { name: "hub-build-1", label: "核心编译校验", status: "working", state: "flying", machine: "hub", elapsed_sec: 720 },
          { name: "mac-bench-2", label: "远端端到端压测", status: "working", state: "flying", machine: "remote-node-01", machine_label: "mac", elapsed_sec: 252 },
          { name: "hub-gate-3", status: "blocked", state: "flying", machine: "hub", elapsed_sec: 3120 },
        ],
        notebook: {
          goal: "收敛构建耗时至 3 分钟内",
          next: "不应渲染下一步文字摘要",
          checklist: [{ status: "in_progress", text: "Should not render checklist" }],
          recent_workers: [
            { name: "hub-build-1", label: "核心编译校验", status: "working", state: "flying", machine: "hub", elapsed_sec: 720 },
            { name: "hub-err-4", label: "静态扫描失败", status: "failed", state: "lost", machine: "hub", elapsed_sec: 185 },
            { name: "hub-done-5", label: "基线采样完成", status: "gone", state: "home", machine: "hub", elapsed_sec: 420 },
            { name: "hub-done-6", label: "第六个历史worker", status: "gone", state: "home", machine: "hub", elapsed_sec: 60 },
          ],
          recent_events: [{ entry_id: "e400", summary: "Should not render event log" }],
        },
      },
      {
        id: "topic:DoneUnread",
        title: "DoneUnread",
        topic: "DoneUnread",
        bucket: "done_unarchived",
        state: "done",
        unread: true,
        last_at_ts: 1800000300,
        latest_entry_id: "e300",
        depended_by: [{ topic: "PendingRich", bucket: "pending", reason: "上游验收" }],
        notebook: {
          goal: "输出全链路压测报告",
          next: "所有压测指标已达标，P99 稳定 42ms。",
          recent_events: [{ entry_id: "e300", summary: "所有压测指标已达标，P99 稳定 42ms。" }],
        },
      },
      {
        id: "topic:DoneReadPlain",
        title: "DoneReadPlain",
        topic: "DoneReadPlain",
        bucket: "done_unarchived",
        state: "done",
        unread: false,
        last_at_ts: 1800000200,
        latest_entry_id: "e200",
        notebook: {
          goal: "纯文字聊天的目标不应触发摘要",
          next: "",
          recent_events: [{ entry_id: "e200", summary: "本地单测全部通过。" }],
        },
      },
      {
        id: "topic:ArchivedOne",
        title: "ArchivedOne",
        topic: "ArchivedOne",
        bucket: "archived",
        state: "done",
        last_at_ts: 1799000000,
        latest_entry_id: "e100",
        notebook: { goal: "历史归档目标", next: "", recent_events: [{ entry_id: "e100", summary: "历史结论已完成。" }] },
      },
      {
        id: "topic:ArchivedWithWorker",
        title: "ArchivedWithWorker",
        topic: "ArchivedWithWorker",
        bucket: "archived",
        state: "done",
        last_at_ts: 1799000100,
        latest_entry_id: "e101",
        notebook: {
          recent_workers: [
            { name: "hub-arch-w1", label: "归档历史子任务", status: "gone", state: "home", elapsed_sec: 300 },
          ],
        },
      },
    ],
  },
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
sandbox.self = sandbox;
vm.createContext(sandbox);
vm.runInContext(physicsSrc, sandbox);
vm.runInContext(sidebarSrc, sandbox);

const pipeNodes = byId.get("pipe-nodes");
const archiveList = byId.get("archive-list");

// Global invariants: zero nested buttons, zero text-summary .nb-kv-row, zero '摘要 ▾' pills, zero redundant locate buttons
function assertNoNestedButtons(root) {
  const walk = (n, inBtn) => {
    if (n.tagName === "BUTTON") assert.strictEqual(inBtn, false, `nested button found: .${n.className}`);
    for (const ch of n.children || []) walk(ch, inBtn || n.tagName === "BUTTON");
  };
  walk(root, false);
}
assertNoNestedButtons(pipeNodes);
assertNoNestedButtons(archiveList);
assert.strictEqual(pipeNodes.querySelectorAll(".nb-locate-btn").length, 0);
assert.strictEqual(pipeNodes.querySelectorAll(".nb-footer").length, 0);
assert.strictEqual(pipeNodes.querySelectorAll(".nb-kv-row").length, 0, "text-summary .nb-kv-row must be completely removed");
assert.strictEqual(archiveList.querySelectorAll(".nb-kv-row").length, 0);

// 1. Main topic row click directly invokes locateTopicInParent (does NOT expand panel) & gives honest visual pulse
assert.strictEqual(Array.isArray(pipeNodes.children), false, "pipeNodes.children must emulate non-Array HTMLCollection");
const pendNode = Array.from(pipeNodes.children).find((n) => n.dataset.topic === "topic:PendingRich");
const pendRow = pendNode.querySelector(".pipe-row");
const pendTrigger = pendRow.querySelector(".pipe-row-trigger");
const pendExpand = pendRow.querySelector(".pipe-expand-btn");
const pendNb = pendNode.querySelector(".topic-notebook");

assert(pendExpand && pendExpand.querySelector(".pipe-expand-chevron"), "expand button must use <svg> chevron");
assert.strictEqual(pendExpand.textContent, "", "no '摘要 ▾' text pill allowed");
assert.strictEqual(pendNb.hidden, true, "Swarm panel starts collapsed");
posted.length = 0;
pendTrigger.click();
assert.strictEqual(pendNb.hidden, true, "clicking main row button must NOT expand Swarm panel");
const locMsgs = posted.filter((m) => m.payload && m.payload.type === "task-radar-locate-topic");
assert.strictEqual(locMsgs.length, 1, "main row click must directly post task-radar-locate-topic");
assert.strictEqual(locMsgs[0].payload.topic, "PendingRich");
assert.strictEqual(locMsgs[0].targetOrigin, ORIGIN);
assert.strictEqual(pendRow.classList.contains("is-located"), false, "must NOT flash located before ok===true ack");

// Acknowledge ok:true -> flashes .is-located & sets .is-active-topic WITHOUT clobbering rich row children!
msgListeners.forEach((fn) => fn({
  origin: ORIGIN,
  source: parentWin,
  data: { type: "task-radar-locate-result", requestId: locMsgs[0].payload.requestId, ok: true, method: "collie-thread-item" },
}));
assert.strictEqual(pendRow.classList.contains("is-located"), true, "row must flash .is-located on ok===true");
assert.strictEqual(pendRow.classList.contains("is-active-topic"), true, "row must gain .is-active-topic on ok===true");
assert(pendTrigger.querySelector(".pipe-title").textContent === "PendingRich", "rich title child must remain intact");

// P0-3 rich non-Array HTMLCollection child check on generic button (proves line 2934 fix directly)
const richGenericBtn = makeNode("button", "");
richGenericBtn.appendChild(makeNode("span", "", { className: "custom-child", textContent: "KeepMe" }));
assert.strictEqual(Array.isArray(richGenericBtn.children), false);
sandbox.TaskRadarSidebar.showLocateButtonFeedback(richGenericBtn, true);
assert.strictEqual(richGenericBtn.children.length, 1, "showLocateButtonFeedback must never clobber non-Array HTMLCollection children");
assert.strictEqual(richGenericBtn.querySelector(".custom-child").textContent, "KeepMe");

// Acknowledge ok:false on plain done row -> honest failure feedback, NEVER flashes .is-located!
const plainNode = Array.from(pipeNodes.children).find((n) => n.dataset.topic === "topic:DoneReadPlain");
const plainRow = plainNode.querySelector(".pipe-row");
const plainTrigger = plainRow.querySelector(".pipe-row-trigger");
assert.strictEqual(plainRow.querySelector(".pipe-expand-btn"), null, "pure plain chat topic must NOT show [⌄] expand button");
assert.strictEqual(plainNode.querySelector(".topic-notebook"), null, "pure plain chat topic must NOT render .topic-notebook");
assert(plainRow.classList.contains("has-archive") && !plainRow.classList.contains("has-expand"));
posted.length = 0;
plainTrigger.click();
const locFailMsg = posted.find((m) => m.payload && m.payload.type === "task-radar-locate-topic");
assert(locFailMsg);
msgListeners.forEach((fn) => fn({
  origin: ORIGIN,
  source: parentWin,
  data: { type: "task-radar-locate-result", requestId: locFailMsg.payload.requestId, ok: false, method: "none" },
}));
assert.strictEqual(plainRow.classList.contains("is-located"), false, "must NEVER flash .is-located when ok===false");
assert.strictEqual(plainRow.classList.contains("is-locate-failed"), true, "must mark .is-locate-failed on ok===false");
const failHint = plainRow.querySelector(".row-locate-hint");
assert(failHint && failHint.hidden === false && failHint.textContent === "未找到");

// 2. Chevron click toggles PendingRich Subagent/Swarm panel WITHOUT invoking locate & renders ZERO text-summary snippets!
posted.length = 0;
assert.strictEqual(pendExpand.getAttribute("aria-expanded"), "false");
assert.strictEqual(pendExpand.title, "展开 Subagent 状态");
pendExpand.click();
assert.strictEqual(posted.filter((m) => m.payload && m.payload.type === "task-radar-locate-topic").length, 0);
assert.strictEqual(pendExpand.getAttribute("aria-expanded"), "true");
assert.strictEqual(pendExpand.title, "收起 Subagent 状态");
assert.strictEqual(pendNb.hidden, false);

// PendingRich panel has recent worker + timer + dep chip, and ZERO '待拍板'/'下一步'/'目标'/checklist/event snippets!
assert.strictEqual(pendNb.querySelector(".swarm-header-title").textContent, "近期 1 个 Subagent");
const pendWorkers = pendNb.querySelectorAll(".swarm-worker-row");
assert.strictEqual(pendWorkers.length, 1, "duplicate hub-old-worker must be deduplicated to 1 row");
assert.strictEqual(pendWorkers[0].querySelector(".swarm-status-badge").textContent, "已完成");
assert.strictEqual(pendWorkers[0].querySelector(".swarm-worker-label").textContent, "灰度预检");
assert.strictEqual(pendWorkers[0].querySelector(".swarm-worker-dur").textContent, "1m30s");
const pendChips = pendNb.querySelector(".nb-chip-row");
assert(pendChips && pendChips.textContent.includes("定时 2h15m"));
assert(!pendChips.textContent.includes("待拍板 ×2"), "must NOT show pending text-summary count chip");
const depChipBtn = pendChips.querySelector(".nb-dep-link");
assert(depChipBtn && depChipBtn.tagName === "BUTTON" && depChipBtn.textContent.includes("等: DoneUnread"));
assert(!pendNb.textContent.includes("请拍板发布方案"), "must NOT render pending markdown text wall");
assert(!pendNb.textContent.includes("确认方案后执行灰度切换"), "must NOT render Next text summary");
assert(!pendNb.textContent.includes("完成灰度发布与验证"), "must NOT render Goal text summary");
assert(!pendNb.textContent.includes("Checklist item"), "must NOT render checklists");
assert(!pendNb.textContent.includes("Event 1 should not be dumped"), "must NOT render event logs");

// P1-2 regression: jumping to a NON-expandable topic must clear dimming (never trap rows in permanent .is-dimmed!)
assert.strictEqual(plainNode.classList.contains("is-dimmed"), true, "plainNode is dimmed while PendingRich is expanded");
assert.strictEqual(sandbox.TaskRadarSidebar.jumpToTopicByName("DoneReadPlain", { pulse: true }), true);
assert.strictEqual(plainNode.classList.contains("is-focus-pulse"), true, "non-expandable target must receive focus pulse");
for (const n of Array.from(pipeNodes.children)) {
  assert.strictEqual(n.classList.contains("is-dimmed"), false, `node ${n.dataset.topic} must NOT stay dimmed after jumping to non-expandable topic`);
  assert.strictEqual(n.classList.contains("is-selected"), false, `node ${n.dataset.topic} must NOT remain selected`);
}

// Re-expand PendingRich then collapse cleanly via chevron while keeping <svg> icon
pendExpand.click();
assert.strictEqual(pendExpand.getAttribute("aria-expanded"), "true");
pendExpand.click();
assert.strictEqual(pendExpand.getAttribute("aria-expanded"), "false");
assert(pendExpand.querySelector(".pipe-expand-chevron"), "<svg> chevron must remain intact");
assert.strictEqual(pendNb.hidden, true);

// 3. Verify RunningSwarm: multi-worker Swarm status panel (deduped, sorted running -> blocked -> error -> done, max 5, remote machine badge, compact durations)
const runNode = Array.from(pipeNodes.children).find((n) => n.dataset.topic === "topic:RunningSwarm");
const runExpand = runNode.querySelector(".pipe-expand-btn");
const runNb = runNode.querySelector(".topic-notebook");
runExpand.click();
assert.strictEqual(runNb.hidden, false);
assert.strictEqual(runNb.querySelector(".swarm-header-title").textContent, "2 运行中 · 1 阻塞 · 1 异常 · 2 已完成");
assert.strictEqual(runNb.querySelector(".swarm-header-more").textContent, "前 5 / 共 6");

const swarmRows = runNb.querySelectorAll(".swarm-worker-row");
assert.strictEqual(swarmRows.length, 5, "must cap displayed workers at max 5 after dedup");
assert.strictEqual(swarmRows[0].dataset.workerStatus, "running");
assert.strictEqual(swarmRows[0].querySelector(".swarm-status-badge").textContent, "运行中");
assert.strictEqual(swarmRows[0].querySelector(".swarm-worker-label").textContent, "核心编译校验");
assert.strictEqual(swarmRows[0].title, "hub-build-1 · 核心编译校验");
assert.strictEqual(swarmRows[0].querySelector(".swarm-machine-badge"), null, "local hub worker must NOT show machine badge");
assert.strictEqual(swarmRows[0].querySelector(".swarm-worker-dur").textContent, "12m");

assert.strictEqual(swarmRows[1].dataset.workerStatus, "running");
assert.strictEqual(swarmRows[1].querySelector(".swarm-worker-label").textContent, "远端端到端压测");
assert.strictEqual(swarmRows[1].querySelector(".swarm-machine-badge").textContent, "mac");
assert.strictEqual(swarmRows[1].querySelector(".swarm-worker-dur").textContent, "4m12s");

assert.strictEqual(swarmRows[2].dataset.workerStatus, "blocked");
assert.strictEqual(swarmRows[2].querySelector(".swarm-status-badge").textContent, "阻塞");
assert.strictEqual(swarmRows[2].querySelector(".swarm-worker-label").textContent, "hub-gate-3", "fallback to worker name when label absent");
assert.strictEqual(swarmRows[2].querySelector(".swarm-worker-dur").textContent, "52m");

assert.strictEqual(swarmRows[3].dataset.workerStatus, "error");
assert.strictEqual(swarmRows[3].querySelector(".swarm-status-badge").textContent, "异常");
assert.strictEqual(swarmRows[3].querySelector(".swarm-worker-label").textContent, "静态扫描失败");

assert.strictEqual(swarmRows[4].dataset.workerStatus, "done");
assert.strictEqual(swarmRows[4].querySelector(".swarm-status-badge").textContent, "已完成");
assert.strictEqual(swarmRows[4].querySelector(".swarm-worker-label").textContent, "基线采样完成");

assert.strictEqual(runNb.querySelector(".nb-chip-row"), null, "footer chip row omitted when no timers/deps");
assert(!runNb.textContent.includes("收敛构建耗时"), "must NOT render Goal text summary");
assert(!runNb.textContent.includes("不应渲染下一步"), "must NOT render Next text summary");

// 4. Verify DoneUnread: subtle '未读' badge + active downstream dep chip only (zero '结论'/'目标' text walls)
const unreadNode = Array.from(pipeNodes.children).find((n) => n.dataset.topic === "topic:DoneUnread");
const unreadBadge = unreadNode.querySelector(".unread-badge");
assert(unreadBadge && unreadBadge.textContent === "未读", "unread done topic must display '未读' badge");
assert.strictEqual(plainNode.querySelector(".unread-badge"), null, "read done topic must NOT display '未读' badge");
assert.strictEqual(pendNode.querySelector(".unread-badge"), null, "non-done topic must NOT display '未读' badge");

const unreadNb = unreadNode.querySelector(".topic-notebook");
assert(unreadNb && unreadNode.querySelector(".pipe-expand-btn"), "topic with active dep must remain expandable");
assert.strictEqual(unreadNb.querySelector(".swarm-header"), null, "no fake 0-worker header when only dep chip exists");
assert(unreadNb.querySelector(".nb-chip-row").textContent.includes("阻塞: PendingRich"));
assert(!unreadNb.textContent.includes("所有压测指标已达标"), "must NOT render conclusion text snippet");
assert(!unreadNb.textContent.includes("输出全链路压测报告"), "must NOT render Goal text snippet");

// 5. Verify Archive rows: NO archived row (plain or with worker) renders an expand button; main click posts archived:true
const archPlainWrap = Array.from(archiveList.children).find((n) => n.dataset.topic === "topic:ArchivedOne");
const archWorkerWrap = Array.from(archiveList.children).find((n) => n.dataset.topic === "topic:ArchivedWithWorker");
assert.strictEqual(archPlainWrap.querySelector(".pipe-expand-btn"), null, "plain archived topic must NOT show expand button");
assert.strictEqual(archWorkerWrap.querySelector(".pipe-expand-btn"), null, "archived topic even with worker must NOT show expand button");
const archTrigger = archPlainWrap.querySelector(".archive-row-trigger");
posted.length = 0;
archTrigger.click();
const archLoc = posted.find((m) => m.payload && m.payload.type === "task-radar-locate-topic");
assert(archLoc && archLoc.payload.topic === "ArchivedOne" && archLoc.payload.archived === true);

// Jumping to an archived topic opens archive drawer, clears active-row dimming, and pulses the archived row
assert.strictEqual(sandbox.TaskRadarSidebar.jumpToTopicByName("ArchivedOne", { pulse: true }), true);
assert.strictEqual(archiveList.hidden, false);
for (const n of Array.from(pipeNodes.children)) {
  assert.strictEqual(n.classList.contains("is-dimmed"), false, "active rows must not remain dimmed when jumping to archive");
}
const refreshedArchPlain = Array.from(archiveList.children).find((n) => n.dataset.topic === "topic:ArchivedOne");
assert.strictEqual(refreshedArchPlain.classList.contains("is-focus-pulse"), true);

console.log("DIRECT_LOCATE_SWARM_PANEL_OK");
"""
        res = subprocess.run(
            [
                node_bin,
                "-e",
                harness,
                str(STATIC_DIR / "physics_engine.js"),
                str(STATIC_DIR / "sidebar.js"),
            ],
            capture_output=True,
            text=True,
            timeout=5.0,
        )
        self.assertEqual(res.returncode, 0, f"direct row locate / swarm panel test failed: {res.stderr}\n{res.stdout}")
        self.assertIn("DIRECT_LOCATE_SWARM_PANEL_OK", res.stdout)

    def test_auto_probe_rejects_large_self_html_and_caps_trickling_server(self) -> None:
        """Checker P1 regressions:
        1. Real ~90+ KiB Collie Hub HTML carrying inject.js near </body> must be rejected even without X-Task-Radar-Self.
        2. Trickling loopback server must abort within wall-clock probe timeout (never stall multi-second)."""
        import http.server as _hs
        import socketserver as _ss

        class _LargeSelfHandler(_hs.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                pad = b"<!-- " + (b"x" * 96000) + b" -->"
                body = (
                    b"<!doctype html><html><body><div id='side-full'></div>"
                    + pad
                    + b"<script src='/_task_radar/static/inject.js'></script></body></html>"
                )
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, fmt: str, *args: Any) -> None:
                return

        class _TrickleHandler(_hs.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.end_headers()
                try:
                    self.wfile.write(b"<!doctype html><html><body><div id='side-full'></div>")
                    self.wfile.flush()
                    for _ in range(20):
                        time.sleep(0.08)
                        self.wfile.write(b"<span>tick</span>")
                        self.wfile.flush()
                except OSError:
                    return

            def log_message(self, fmt: str, *args: Any) -> None:
                return

        srv_large = _ss.ThreadingTCPServer(("127.0.0.1", 0), _LargeSelfHandler)
        srv_trickle = _ss.ThreadingTCPServer(("127.0.0.1", 0), _TrickleHandler)
        t1 = threading.Thread(target=srv_large.serve_forever, daemon=True)
        t2 = threading.Thread(target=srv_trickle.serve_forever, daemon=True)
        t1.start()
        t2.start()
        try:
            self.assertFalse(
                server.probe_collie_ui_proxy("127.0.0.1", srv_large.server_address[1], timeout=0.45),
                "96 KiB self-injected HTML must be rejected even without X-Task-Radar-Self header",
            )
            t0 = time.monotonic()
            ok_trickle = server.probe_collie_ui_proxy("127.0.0.1", srv_trickle.server_address[1], timeout=0.25)
            elapsed = time.monotonic() - t0
            self.assertFalse(ok_trickle, "trickling server exceeding deadline must return False")
            self.assertLess(elapsed, 0.75, f"wall-clock deadline failed to cap trickle probe (took {elapsed:.2f}s)")
        finally:
            srv_large.shutdown()
            srv_large.server_close()
            srv_trickle.shutdown()
            srv_trickle.server_close()

    def test_pulse_router_busy_count_multi_worker_swarm_plus_router_busy_tooltip_via_node(self) -> None:
        """PR #5 review fix 2: explicit pulse.router_busy_count so 1 topic with 2 flying Swarm workers
        + 1 Router-busy topic accurately renders '2 后台 Worker + 1 Collie 处理中' in the pulse tooltip
        (and missing router_busy_count falls back to 0, NOT Math.max(0, runCnt - workerCnt))."""
        node_bin = shutil.which("node")
        if not node_bin:
            self.skipTest("node binary not installed")

        now = 1_800_050_000.0
        with tempfile.TemporaryDirectory() as td:
            cdir = Path(td)
            db_path = cdir / "herd.db"
            conn = sqlite3.connect(str(db_path))
            try:
                conn.execute("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)")
                conn.execute(
                    "CREATE TABLE entries ("
                    "n INTEGER PRIMARY KEY, id TEXT UNIQUE, at REAL, thread TEXT, topic TEXT, data TEXT)"
                )
                conn.execute(
                    "CREATE TABLE workers (name TEXT PRIMARY KEY, created_at INTEGER, label TEXT, data TEXT)"
                )
                conn.execute(
                    "CREATE TABLE triggers ("
                    "id TEXT PRIMARY KEY, n INTEGER, at REAL, status TEXT, source TEXT, thread TEXT, data TEXT)"
                )
                conn.execute(
                    "INSERT INTO kv (k, v) VALUES (?, ?)",
                    (
                        "router_active_turn",
                        json.dumps(
                            {
                                "asked_at": collector._format_iso_local(now - 45),
                                "pane_id": "wR1:p1",
                                "triggers": ["t_rb_1"],
                                "deliver_after": {"t_rb_1": 2},
                            }
                        ),
                    ),
                )
                conn.execute(
                    "INSERT INTO triggers (id, n, at, status, source, thread, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (
                        "t_rb_1",
                        2,
                        now - 45,
                        "delivered",
                        "chat",
                        "chat:main",
                        json.dumps(
                            {
                                "id": "t_rb_1",
                                "source": "chat",
                                "status": "delivered",
                                "topic": "RouterBusyTopic",
                                "entry": "e2",
                                "at": collector._format_iso_local(now - 45),
                            }
                        ),
                    ),
                )
                for n, eid, tname in [(1, "e1", "SwarmTwoWorkersTopic"), (2, "e2", "RouterBusyTopic")]:
                    conn.execute(
                        "INSERT INTO entries (n, id, at, thread, topic, data) VALUES (?, ?, ?, ?, ?, ?)",
                        (n, eid, now - 45, "chat:main", tname, json.dumps({"id": eid, "role": "user", "topic": tname, "text": "go"})),
                    )
                for wname, cts in [("hub-swarm-1", now - 300), ("hub-swarm-2", now - 120)]:
                    conn.execute(
                        "INSERT INTO workers (name, created_at, label, data) VALUES (?, ?, ?, ?)",
                        (
                            wname,
                            int(cts),
                            wname,
                            json.dumps(
                                {
                                    "name": wname,
                                    "kind": "codex",
                                    "status": "working",
                                    "ended": False,
                                    "topic": "SwarmTwoWorkersTopic",
                                    "label": wname,
                                    "created_at": collector._format_iso_local(cts),
                                }
                            ),
                        ),
                    )
                conn.commit()
            finally:
                conn.close()

            snap = collector.collect_snapshot(cdir, now_ts=now)

        self.assertEqual(snap["pulse"]["running_tasks_count"], 2)
        self.assertEqual(snap["pulse"]["running_workers_count"], 2)
        self.assertEqual(snap["pulse"]["router_busy_count"], 1)

        harness = r"""
const assert = require("assert");
const fs = require("fs");
const vm = require("vm");

const physicsSrc = fs.readFileSync(process.argv[1], "utf8");
const sidebarSrc = fs.readFileSync(process.argv[2], "utf8");
const snap = JSON.parse(process.argv[3]);

function makeNode(tag, id) {
  const attrs = {};
  const classes = new Set();
  const children = [];
  const node = {
    tagName: tag.toUpperCase(),
    id: id || "",
    title: "",
    hidden: false,
    dataset: {},
    style: { setProperty() {} },
    children,
    childNodes: children,
    textContent: "",
    classList: {
      add(...cs) { cs.forEach((c) => classes.add(c)); },
      remove(...cs) { cs.forEach((c) => classes.delete(c)); },
      toggle(c, f) { if (f === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c); } else if (f) classes.add(c); else classes.delete(c); },
      contains(c) { return classes.has(c); },
    },
    get className() { return Array.from(classes).join(" "); },
    set className(v) {
      classes.clear();
      String(v || "").split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
    },
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
    appendChild(c) { if (c && c._isFrag) { c.children.forEach((x) => children.push(x)); return c; } children.push(c); return c; },
    append(...items) { items.forEach((i) => node.appendChild(i)); },
    replaceChildren(...items) { children.length = 0; items.forEach((i) => node.appendChild(i)); },
    addEventListener() {},
    getBoundingClientRect() { return { left: 0, top: 0, bottom: 20, width: 260, height: 126 }; },
    querySelectorAll() { return []; },
    querySelector() { return null; },
  };
  return node;
}

const byId = new Map();
for (const id of [
  "radar-rail", "live-pill", "live-dot", "live-label", "btn-tab-all", "count-all",
  "tanks-bay", "tanks-stage", "tanks-canvas", "btn-capillary-dep", "burette-readouts",
  "burette-col-pending", "burette-col-running", "burette-col-done",
  "burette-num-pending", "burette-num-running", "burette-num-done",
  "flow-toast", "flow-toast-from-dot", "flow-toast-from", "flow-toast-to", "flow-toast-title",
  "pulse-strip", "pulse-running", "pulse-running-text", "pulse-schedule", "pulse-schedule-text",
  "pulse-done-today", "pulse-today-text", "dep-filter-bar", "dep-filter-text", "btn-dep-filter-clear",
  "pipe-scroll", "pipe-stage", "pipe-svg", "pipe-nodes", "pipe-empty",
  "archive-footer", "btn-archive-toggle", "count-archived", "archive-caret", "archive-list",
]) {
  byId.set(id, makeNode("div", id));
}
byId.get("tanks-canvas").getContext = () => null;

const sandbox = {
  console, Math, Date, Number, String, Boolean, Array, Object, Map, Set, JSON, URLSearchParams,
  document: {
    readyState: "complete",
    visibilityState: "visible",
    documentElement: makeNode("html", ""),
    getElementById(id) { return byId.get(id) || null; },
    createElement(tag) { return makeNode(tag, ""); },
    createElementNS(_ns, tag) { return makeNode(tag, ""); },
    createDocumentFragment() { const f = makeNode("frag", ""); f._isFrag = true; return f; },
    addEventListener() {},
  },
  localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
  setTimeout: () => 1, clearTimeout: () => {},
  setInterval: () => 1, clearInterval: () => {},
  requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
  fetch: () => new Promise(() => {}),
  addEventListener() {},
  location: { origin: "http://127.0.0.1:17799", pathname: "/_task_radar/sidebar.html", search: "", href: "http://127.0.0.1:17799/_task_radar/sidebar.html" },
  matchMedia: () => ({ matches: true, addEventListener() {} }),
  devicePixelRatio: 1,
  __TASK_RADAR_BOOTSTRAP__: snap,
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
sandbox.self = sandbox;
sandbox.parent = sandbox;
vm.createContext(sandbox);
vm.runInContext(physicsSrc, sandbox);
vm.runInContext(sidebarSrc, sandbox);

const pulseRunning = byId.get("pulse-running");
assert(
  pulseRunning.title.includes("2 后台 Worker + 1 Collie 处理中"),
  `expected explicit router_busy_count breakdown in tooltip, got: ${pulseRunning.title}`
);

// When router_busy_count is omitted, sidebar must fall back to 0 (NOT Math.max(0, runCnt - workerCnt))
const snapNoRbField = JSON.parse(JSON.stringify(snap));
delete snapNoRbField.pulse.router_busy_count;
snapNoRbField.pulse.running_tasks_count = 3;
snapNoRbField.pulse.running_workers_count = 1;
sandbox.TaskRadarSidebar.applyBackendSnapshot(snapNoRbField);
assert(
  !pulseRunning.title.includes("Collie 处理中"),
  `absent router_busy_count must default to 0, not runCnt - workerCnt; got: ${pulseRunning.title}`
);

console.log("PULSE_ROUTER_BUSY_COUNT_OK");
"""
        res = subprocess.run(
            [
                node_bin,
                "-e",
                harness,
                str(STATIC_DIR / "physics_engine.js"),
                str(STATIC_DIR / "sidebar.js"),
                json.dumps(snap),
            ],
            capture_output=True,
            text=True,
            timeout=5.0,
        )
        self.assertEqual(res.returncode, 0, f"pulse router_busy_count test failed: {res.stderr}\n{res.stdout}")
        self.assertIn("PULSE_ROUTER_BUSY_COUNT_OK", res.stdout)

    def test_has_inject_parent_disables_80ms_direct_dom_fallback_race_via_node(self) -> None:
        """PR #5 review fix 3: when state.hasInjectParent === true (inject.js confirmed present in parent),
        locateTopicInParent MUST NOT schedule or run the 80ms direct same-origin DOM fallback even past 80ms
        (nor on timeout), eliminating duplicate parent .click() races under main-thread load."""
        node_bin = shutil.which("node")
        if not node_bin:
            self.skipTest("node binary not installed")

        harness = r"""
const assert = require("assert");
const fs = require("fs");
const vm = require("vm");

const physicsSrc = fs.readFileSync(process.argv[1], "utf8");
const sidebarSrc = fs.readFileSync(process.argv[2], "utf8");

function makeNode(tag, id, opts) {
  opts = opts || {};
  const attrs = Object.assign({}, opts.attrs || {});
  const classes = new Set((opts.className || "").split(/\s+/).filter(Boolean));
  const listeners = {};
  const children = [];
  const node = {
    tagName: tag.toUpperCase(),
    id: id || "",
    title: "",
    hidden: false,
    dataset: Object.assign({}, opts.dataset || {}),
    style: { setProperty() {} },
    children,
    childNodes: children,
    parentElement: null,
    clicked: 0,
    _text: opts.textContent || "",
    get textContent() {
      if (children.length === 0) return node._text;
      return [node._text, ...children.map((c) => c.textContent)].filter(Boolean).join(" ");
    },
    set textContent(v) { node._text = String(v || ""); children.length = 0; },
    classList: {
      add(...cs) { cs.forEach((c) => classes.add(c)); },
      remove(...cs) { cs.forEach((c) => classes.delete(c)); },
      toggle(c, f) { if (f === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c); } else if (f) classes.add(c); else classes.delete(c); },
      contains(c) { return classes.has(c); },
    },
    get className() { return Array.from(classes).join(" "); },
    set className(v) {
      classes.clear();
      String(v || "").split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
    },
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k); },
    removeAttribute(k) { delete attrs[k]; },
    appendChild(c) {
      if (c && c._isFrag) { c.children.forEach((sub) => node.appendChild(sub)); return c; }
      c.parentElement = node;
      children.push(c);
      return c;
    },
    append(...items) { items.forEach((i) => node.appendChild(i)); },
    replaceChildren(...items) { children.length = 0; items.forEach((i) => node.appendChild(i)); },
    addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
    click() {
      node.clicked += 1;
      (listeners.click || []).forEach((fn) => fn({ stopPropagation() {}, preventDefault() {}, target: node }));
    },
    getBoundingClientRect() { return { left: 0, top: 0, bottom: 20, width: 260, height: 126 }; },
    _matchesSimple(part) {
      const s = part.trim();
      if (!s) return false;
      let rest = s;
      const tagM = rest.match(/^([a-zA-Z0-9_-]+)/);
      if (tagM) {
        if (node.tagName !== tagM[1].toUpperCase()) return false;
        rest = rest.slice(tagM[1].length);
      }
      for (const m of rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
        if (!classes.has(m[1])) return false;
      }
      for (const m of rest.matchAll(/\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g)) {
        const val = node.getAttribute(m[1]);
        if (m[2] !== undefined) { if (val !== m[2]) return false; }
        else if (!node.hasAttribute(m[1])) return false;
      }
      return true;
    },
    querySelectorAll(sel) {
      const parts = sel.split(",").map((x) => x.trim()).filter(Boolean);
      const out = [];
      const walk = (n) => {
        for (const ch of n.children || []) {
          if (parts.some((p) => ch._matchesSimple(p))) out.push(ch);
          walk(ch);
        }
      };
      walk(node);
      return out;
    },
    querySelector(sel) { return node.querySelectorAll(sel)[0] || null; },
  };
  return node;
}

const byId = new Map();
for (const id of [
  "radar-rail", "live-pill", "live-dot", "live-label", "btn-tab-all", "count-all",
  "tanks-bay", "tanks-stage", "tanks-canvas", "btn-capillary-dep", "burette-readouts",
  "burette-col-pending", "burette-col-running", "burette-col-done",
  "burette-num-pending", "burette-num-running", "burette-num-done",
  "flow-toast", "flow-toast-from-dot", "flow-toast-from", "flow-toast-to", "flow-toast-title",
  "pulse-strip", "pulse-running", "pulse-running-text", "pulse-schedule", "pulse-schedule-text",
  "pulse-done-today", "pulse-today-text", "dep-filter-bar", "dep-filter-text", "btn-dep-filter-clear",
  "pipe-scroll", "pipe-stage", "pipe-svg", "pipe-nodes", "pipe-empty",
  "archive-footer", "btn-archive-toggle", "count-archived", "archive-caret", "archive-list",
]) {
  byId.set(id, makeNode("div", id));
}
byId.get("tanks-canvas").getContext = () => null;

const parentBody = makeNode("body", "");
const parentNavCollie = makeNode("a", "nav-collie");
const parentThreads = makeNode("div", "collie-threads-list");
const parentRow = makeNode("button", "", {
  className: "th-pop-item",
  attrs: { "data-th-pick": "e8001", "data-th-latest": "e8099" },
  dataset: { thPick: "e8001", thLatest: "e8099" },
});
parentRow.appendChild(makeNode("div", "", { className: "th-pop-title", textContent: "SlowMainThreadTopic" }));
parentThreads.appendChild(parentRow);
parentBody.appendChild(parentNavCollie);
parentBody.appendChild(parentThreads);

const parentDoc = {
  getElementById(id) {
    if (id === "collie-threads-list") return parentThreads;
    if (id === "nav-collie") return parentNavCollie;
    return null;
  },
  querySelectorAll(sel) { return parentBody.querySelectorAll(sel); },
  querySelector(sel) { return parentBody.querySelector(sel); },
};

const scheduledTimers = new Map();
let nextTimerId = 1;
const msgListeners = [];
const postedToParent = [];
const parentWin = {
  document: parentDoc,
  setTimeout: () => 1,
  postMessage(payload, targetOrigin) {
    postedToParent.push({ payload, targetOrigin });
  },
};

const sandbox = {
  console, Math, Date, Number, String, Boolean, Array, Object, Map, Set, JSON, URLSearchParams,
  document: {
    readyState: "complete",
    visibilityState: "visible",
    documentElement: makeNode("html", ""),
    getElementById(id) { return byId.get(id) || null; },
    createElement(tag) { return makeNode(tag, ""); },
    createElementNS(_ns, tag) { return makeNode(tag, ""); },
    createDocumentFragment() { const f = makeNode("frag", ""); f._isFrag = true; return f; },
    addEventListener() {},
  },
  localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
  setTimeout(fn, delay) {
    const id = nextTimerId++;
    scheduledTimers.set(id, { fn, delay });
    return id;
  },
  clearTimeout(id) { scheduledTimers.delete(id); },
  setInterval: () => 1, clearInterval: () => {},
  requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
  fetch: () => new Promise(() => {}),
  addEventListener(ev, fn) { if (ev === "message") msgListeners.push(fn); },
  location: { origin: "http://127.0.0.1:17799", pathname: "/_task_radar/sidebar.html", search: "", href: "http://127.0.0.1:17799/_task_radar/sidebar.html" },
  parent: parentWin,
  matchMedia: () => ({ matches: true, addEventListener() {} }),
  devicePixelRatio: 1,
  __TASK_RADAR_BOOTSTRAP__: {
    counts: { pending: 0, running: 1, done_unarchived: 0, archived: 0 },
    topics: [
      {
        id: "topic:SlowMainThreadTopic",
        title: "SlowMainThreadTopic",
        topic: "SlowMainThreadTopic",
        bucket: "running",
        state: "running",
        last_at_ts: 1800000100,
        latest_entry_id: "e8099",
        workers: [],
        notebook: { latest_entry_id: "e8099", recent_workers: [], recent_events: [] },
      },
    ],
  },
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
sandbox.self = sandbox;
vm.createContext(sandbox);
vm.runInContext(physicsSrc, sandbox);
vm.runInContext(sidebarSrc, sandbox);

// Confirm inject.js presence in parent via verified handshake message (sets state.hasInjectParent = true)
msgListeners.forEach((fn) => fn({
  origin: "http://127.0.0.1:17799",
  source: parentWin,
  data: { type: "task-radar-set-theme", theme: "warm-light" },
}));

const pipeNodes = byId.get("pipe-nodes");
const row = pipeNodes.querySelector(".pipe-row");
const trigger = row.querySelector(".pipe-row-trigger");

// 1. Click row: MUST NOT schedule an 80ms direct DOM fallback; advancing past 80ms MUST NOT click parent DOM
scheduledTimers.clear();
postedToParent.length = 0;
trigger.click();
const locMsg1 = postedToParent.find((m) => m.payload && m.payload.type === "task-radar-locate-topic");
assert(locMsg1 && locMsg1.payload.requestId, "must post task-radar-locate-topic to inject.js");
const timersUnder1s = Array.from(scheduledTimers.values()).filter((t) => t.delay <= 1000);
assert.strictEqual(timersUnder1s.length, 0, "must NOT schedule 80ms fallback timer when state.hasInjectParent === true");
assert.strictEqual(parentRow.clicked, 0, "must NOT click parent DOM directly");
assert.strictEqual(parentNavCollie.clicked, 0, "must NOT click parent #nav-collie directly");

// Late inject.js ack arrives after >80ms (e.g., busy parent main thread) -> settles cleanly without duplicate click
msgListeners.forEach((fn) => fn({
  origin: "http://127.0.0.1:17799",
  source: parentWin,
  data: { type: "task-radar-locate-result", requestId: locMsg1.payload.requestId, ok: true, method: "collie-thread-item" },
}));
assert.strictEqual(row.classList.contains("is-located"), true);
assert.strictEqual(parentRow.clicked, 0, "parent DOM click count must remain 0 after late inject.js ack");

// 2. Even if inject.js never replies and the longer ack-timeout fires, NEVER issue a direct parent DOM .click()
scheduledTimers.clear();
postedToParent.length = 0;
row.classList.remove("is-located", "is-locate-failed", "is-active-topic");
trigger.click();
const ackTimers = Array.from(scheduledTimers.entries()).filter(([, t]) => t.delay >= 1500);
assert.strictEqual(ackTimers.length, 1, "should schedule safe longer ack-timeout for honest error feedback");
const [ackTid, ackEntry] = ackTimers[0];
scheduledTimers.delete(ackTid);
ackEntry.fn();
assert.strictEqual(parentRow.clicked, 0, "ack timeout MUST NOT click parent DOM when hasInjectParent is true");
assert.strictEqual(parentNavCollie.clicked, 0, "ack timeout MUST NOT click parent #nav-collie when hasInjectParent is true");
assert.strictEqual(row.classList.contains("is-locate-failed"), true, "ack timeout must show honest error feedback");
assert.strictEqual(row.classList.contains("is-located"), false);

console.log("HAS_INJECT_PARENT_NO_80MS_RACE_OK");
"""
        res = subprocess.run(
            [
                node_bin,
                "-e",
                harness,
                str(STATIC_DIR / "physics_engine.js"),
                str(STATIC_DIR / "sidebar.js"),
            ],
            capture_output=True,
            text=True,
            timeout=5.0,
        )
        self.assertEqual(res.returncode, 0, f"hasInjectParent locate race test failed: {res.stderr}\n{res.stdout}")
        self.assertIn("HAS_INJECT_PARENT_NO_80MS_RACE_OK", res.stdout)


if __name__ == "__main__":
    unittest.main()

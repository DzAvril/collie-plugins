"""Unit tests for bridge.py: startup history skip, multi-speaker isolation, two-stage long task & DND."""

from __future__ import annotations

from datetime import datetime
from pathlib import Path
import sys
import tempfile
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bridge import XiaoAiBridge
from hub_client import CollieHubClient
from miservice_lite import MiAccountLite
import service
from speech import LONG_TASK_ACK_TEXT
from transport import SpeakerDevice, SpeakerTransport, VoiceQuery


class MockTransport(SpeakerTransport):
    transport_type = "mock"

    def __init__(self, devices: list[SpeakerDevice]) -> None:
        self.devices = devices
        self.queries_by_dev: dict[str, list[VoiceQuery]] = {d.device_id: [] for d in devices}
        self.suppressed: list[str] = []
        self.spoken: list[tuple[str, str]] = []
        self.commands: list[tuple[str, str, bool]] = []

    def list_devices(self) -> list[SpeakerDevice]:
        return list(self.devices)

    def poll_latest_queries(self, device: SpeakerDevice, limit: int = 2) -> list[VoiceQuery]:
        return list(self.queries_by_dev.get(device.device_id, []))[:limit]

    def suppress_native_reply(self, device: SpeakerDevice, preferred_tts: str = "auto") -> bool:
        self.suppressed.append(device.device_id)
        return True

    def speak(self, device: SpeakerDevice, text: str, preferred_tts: str = "auto") -> tuple[bool, str]:
        self.spoken.append((device.device_id, text))
        return True, "mina"

    def probe_and_speak(self, device: SpeakerDevice, text: str) -> tuple[bool, str]:
        self.spoken.append((device.device_id, text))
        return True, "mina"

    def is_playing(self, device: SpeakerDevice) -> bool:
        return False

    def supports_command(self, device: SpeakerDevice) -> bool:
        return bool(device.miot_did)

    def execute_command(self, device: SpeakerDevice, text: str, silent: bool = True) -> bool:
        self.commands.append((device.device_id, text, silent))
        return True


class MockHubClient:
    def __init__(self, reply_sequence: list[tuple[str, str, bool]]) -> None:
        self.sent: list[dict] = []
        self._replies = list(reply_sequence)

    def check_health(self) -> bool:
        return True

    def current_max_entry_num(self) -> int:
        return 10

    def send_message(self, text: str, *, speaker_name: str, topic: str = "", client_msg_id: str | None = None) -> dict:
        self.sent.append(
            {
                "text": text,
                "speaker_name": speaker_name,
                "topic": topic,
                "client_msg_id": client_msg_id,
            }
        )
        return {"entry_id": "e11", "client_msg_id": client_msg_id or "m1"}

    def wait_for_reply(self, **kwargs) -> tuple[str, str, bool]:
        if self._replies:
            return self._replies.pop(0)
        return "", "", True


class TestBridge(unittest.TestCase):
    def _make_account(self) -> MiAccountLite:
        return MiAccountLite(
            token_loader=lambda: {"userId": "1001", "passToken": "PT", "deviceId": "D1"},
            token_saver=lambda d: None,
        )

    def test_startup_skips_history_and_deduplicates_multi_speaker(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            collie_dir = Path(tmp) / ".collie"
            service.initialize(collie_dir)
            dev_pro = SpeakerDevice("pro-1", "1001", "客厅Pro", "LX06", "小爱音箱 Pro", "客厅")
            dev_gen2 = SpeakerDevice("gen2-2", "1002", "卧室二代", "L15A", "小米 AI 音箱（第二代）", "卧室")
            transport = MockTransport([dev_pro, dev_gen2])
            hub = MockHubClient([("今天天气晴朗。", "e12", False)])

            # Pre-boot historical conversation already exists on dev_pro
            transport.queries_by_dev["pro-1"] = [
                VoiceQuery("pro-1", "req-old", 1000, "问可乐，旧问题"),
            ]
            cfg = service.update_config(
                collie_dir,
                {
                    "speakers": {
                        "pro-1": {"enabled": True, "mode": "prefix", "tts_mode": "mina", "alias": "客厅Pro"},
                        "gen2-2": {"enabled": True, "mode": "prefix", "tts_mode": "miot", "alias": "卧室二代"},
                    }
                },
            )
            bridge = XiaoAiBridge(
                collie_dir=collie_dir,
                account=self._make_account(),
                transport=transport,
                hub_client=hub,
                sleep_fn=lambda _: None,
                chunk_pause_fn=lambda _: 0.0,
                hub_poll_interval=0.01,
            )

            # First poll: skips history!
            self.assertEqual(bridge.poll_device_once(dev_pro, cfg), [])
            self.assertEqual(bridge.poll_device_once(dev_gen2, cfg), [])
            self.assertEqual(len(hub.sent), 0)

            # New query on gen2-2 only
            new_q = VoiceQuery("gen2-2", "req-new-1", 2000, "问可乐，明天天气怎么样")
            transport.queries_by_dev["gen2-2"] = [new_q]
            # Call handle_triggered_query directly after verifying poll detects it once and deduplicates on repeat
            triggered = bridge.poll_device_once(dev_gen2, cfg)
            self.assertEqual(len(triggered), 1)
            self.assertEqual(triggered[0].request_id, "req-new-1")

            # Repeating the same poll must deduplicate and NOT trigger again
            self.assertEqual(bridge.poll_device_once(dev_gen2, cfg), [])

            # Unmatched prefix query is recorded in recent_logs for user visibility
            unmatched_q = VoiceQuery("gen2-2", "req-unmatched-1", 3000, "打开客厅灯")
            transport.queries_by_dev["gen2-2"] = [unmatched_q]
            self.assertEqual(bridge.poll_device_once(dev_gen2, cfg), [])
            self.assertEqual(bridge.recent_logs()[0]["status"], "未命中口令")
            self.assertEqual(bridge.recent_logs()[0]["query"], "打开客厅灯")

    def test_two_stage_long_task_announces_outside_dnd_and_mutes_inside_dnd(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            collie_dir = Path(tmp) / ".collie"
            service.initialize(collie_dir)
            dev_pro = SpeakerDevice("pro-1", "1001", "客厅Pro", "LX06", "小爱音箱 Pro", "客厅")
            cfg = service.update_config(
                collie_dir,
                {
                    "dnd_enabled": True,
                    "dnd_start": "23:00",
                    "dnd_end": "07:30",
                    "speakers": {
                        "pro-1": {"enabled": True, "mode": "prefix", "tts_mode": "mina", "alias": "客厅Pro"},
                    },
                },
            )

            # Case 1: Daytime (10:00) -> Stage 1 times out, speaks ack, then Stage 2 announces final reply
            transport1 = MockTransport([dev_pro])
            hub1 = MockHubClient([
                ("", "", True),  # Stage 1 timeout
                ("分析完成了，共发现 3 个重点。", "e13", False),  # Stage 2 final reply
            ])
            bridge1 = XiaoAiBridge(
                collie_dir=collie_dir,
                account=self._make_account(),
                transport=transport1,
                hub_client=hub1,
                now_fn=lambda: datetime(2026, 12, 31, 10, 0),
                sleep_fn=lambda _: None,
                chunk_pause_fn=lambda _: 0.0,
                hub_poll_interval=0.01,
            )
            res1 = bridge1.handle_triggered_query(
                dev_pro, "帮我分析一下本周报表", VoiceQuery("pro-1", "r1", 3000, "问可乐，帮我分析一下本周报表"), cfg
            )
            self.assertEqual(res1["stage"], "deferred")
            res1["watcher"].join(timeout=2.0)

            self.assertEqual(transport1.suppressed, ["pro-1"])
            self.assertEqual(len(transport1.spoken), 2)
            self.assertEqual(transport1.spoken[0], ("pro-1", LONG_TASK_ACK_TEXT))
            self.assertEqual(transport1.spoken[1], ("pro-1", "分析完成了，共发现 3 个重点。"))

            # Case 2: Nighttime DND (23:45) -> Stage 1 immediate ack IS spoken, Stage 2 proactive announcement IS muted
            transport2 = MockTransport([dev_pro])
            hub2 = MockHubClient([
                ("好的，已派发后台处理，完成后通知你。", "e20", False),  # Interim ack
                ("后台任务已全部完成。", "e21", False),  # Delayed final reply during DND
            ])
            bridge2 = XiaoAiBridge(
                collie_dir=collie_dir,
                account=self._make_account(),
                transport=transport2,
                hub_client=hub2,
                now_fn=lambda: datetime(2026, 12, 31, 23, 45),
                sleep_fn=lambda _: None,
                chunk_pause_fn=lambda _: 0.0,
                hub_poll_interval=0.01,
            )
            res2 = bridge2.handle_triggered_query(
                dev_pro, "跑一下夜间备份", VoiceQuery("pro-1", "r2", 4000, "问可乐，跑一下夜间备份"), cfg
            )
            self.assertEqual(res2["stage"], "deferred")
            res2["watcher"].join(timeout=2.0)

            # Only the Stage 1 ack was spoken; Stage 2 was muted by DND
            self.assertEqual(len(transport2.spoken), 1)
            self.assertIn("后台处理", transport2.spoken[0][1])
            self.assertEqual(bridge2.recent_logs()[0]["status"], "免打扰时段已静音")

    def test_execute_command_suppresses_echo_loop_for_15_seconds(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            collie_dir = Path(tmp) / ".collie"
            service.initialize(collie_dir)
            dev_gen2 = SpeakerDevice("gen2-2", "1002", "卧室二代", "L15A", "小米 AI 音箱（第二代）", "卧室", online=True)
            transport = MockTransport([dev_gen2])
            hub = MockHubClient([])
            clock = {"t": 100.0}
            cfg = service.update_config(
                collie_dir,
                {
                    "speakers": {
                        "gen2-2": {"enabled": True, "mode": "always", "tts_mode": "mina", "alias": "卧室二代"},
                    }
                },
            )
            bridge = XiaoAiBridge(
                collie_dir=collie_dir,
                account=self._make_account(),
                transport=transport,
                hub_client=hub,
                mono_fn=lambda: clock["t"],
                sleep_fn=lambda _: None,
                chunk_pause_fn=lambda _: 0.0,
            )
            bridge.refresh_devices()
            # Initialize cursor
            self.assertEqual(bridge.poll_device_once(dev_gen2, cfg), [])

            # Execute silent command
            ok, status, _, sp_name = bridge.execute_command("", "打开客厅灯", silent=True)
            self.assertTrue(ok)
            self.assertEqual(status, 200)
            self.assertEqual(sp_name, "卧室二代")
            self.assertEqual(transport.commands, [("gen2-2", "打开客厅灯", True)])
            self.assertEqual(bridge.recent_logs()[0]["status"], "静默执行指令")

            # Cloud conversation echoes the pushed command 5 seconds later -> MUST be suppressed even in 'always' mode!
            clock["t"] = 105.0
            transport.queries_by_dev["gen2-2"] = [VoiceQuery("gen2-2", "req-echo-1", 5000, "打开客厅灯。")]
            self.assertEqual(bridge.poll_device_once(dev_gen2, cfg), [])

            # After 15s TTL expires, a genuine new utterance with the same text IS allowed again
            clock["t"] = 120.0
            transport.queries_by_dev["gen2-2"] = [VoiceQuery("gen2-2", "req-real-2", 20000, "打开客厅灯")]
            triggered = bridge.poll_device_once(dev_gen2, cfg)
            self.assertEqual(len(triggered), 1)
            self.assertEqual(triggered[0].request_id, "req-real-2")

    def test_hub_wait_for_reply_skips_replies_targeting_other_entry(self) -> None:
        client = CollieHubClient(Path("/tmp/unused"))
        batches = [
            [
                {"id": "e12", "role": "collie", "thread": "chat:main", "text": "Reply for web chat", "re": {"entry": "e99"}},
            ],
            [
                {"id": "e12", "role": "collie", "thread": "chat:main", "text": "Reply for web chat", "re": {"entry": "e99"}},
                {"id": "e13", "role": "collie", "thread": "chat:main", "text": "Reply for speaker", "re": {"entry": "e11"}},
            ],
        ]
        client.get_super_entries = lambda: batches.pop(0) if batches else []  # type: ignore[method-assign]
        text, eid, timed_out = client.wait_for_reply(
            after_entry_id="e11",
            baseline_max_num=10,
            timeout_sec=1.0,
            poll_interval=0.01,
        )
        self.assertFalse(timed_out)
        self.assertEqual(eid, "e13")
        self.assertEqual(text, "Reply for speaker")

    def test_speak_manual_multichunk_returns_without_blocking_on_tail_sleeps(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            collie_dir = Path(tmp) / ".collie"
            service.initialize(collie_dir)
            dev = SpeakerDevice("pro-1", "1001", "客厅Pro", "LX06", "小爱音箱 Pro", "客厅", online=True)
            transport = MockTransport([dev])
            hub = MockHubClient([])
            sleep_started = threading.Event()
            release_sleep = threading.Event()
            tail_done = threading.Event()

            orig_speak = transport.speak

            def _tracking_speak(device, text, preferred_tts="auto"):
                res = orig_speak(device, text, preferred_tts=preferred_tts)
                if len(transport.spoken) >= 3:
                    tail_done.set()
                return res

            transport.speak = _tracking_speak  # type: ignore[method-assign]

            def _gated_sleep(_sec: float) -> None:
                sleep_started.set()
                release_sleep.wait(timeout=2.0)

            bridge = XiaoAiBridge(
                collie_dir=collie_dir,
                account=self._make_account(),
                transport=transport,
                hub_client=hub,
                sleep_fn=_gated_sleep,
                chunk_pause_fn=lambda _: 5.0,
            )
            bridge.refresh_devices()

            long_text = "第一段测试播报内容，用来验证多段长文本不会阻塞接口返回。" * 6
            ok, status, _, names = bridge.speak_manual("pro-1", long_text)
            self.assertTrue(ok)
            self.assertEqual(status, 200)
            self.assertEqual(names, ["客厅Pro"])
            # First chunk was delivered synchronously before returning, while tail is waiting on sleep gate
            self.assertEqual(len(transport.spoken), 1)
            self.assertTrue(sleep_started.wait(timeout=2.0))
            release_sleep.set()
            self.assertTrue(tail_done.wait(timeout=2.0))
            self.assertGreaterEqual(len(transport.spoken), 3)

    def test_update_config_atomic_prevents_concurrent_speaker_lost_updates(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            collie_dir = Path(tmp) / ".collie"
            service.initialize(collie_dir)
            errors: list[Exception] = []

            def _worker(idx: int) -> None:
                try:
                    def _mutate(cfg: dict) -> dict:
                        speakers = dict(cfg.get("speakers") or {})
                        speakers[f"dev-{idx}"] = {
                            "enabled": True,
                            "mode": "prefix",
                            "tts_mode": "mina",
                            "alias": f"Speaker {idx}",
                        }
                        return cfg | {"speakers": speakers}

                    service.update_config_atomic(collie_dir, _mutate)
                except Exception as exc:
                    errors.append(exc)

            threads = [threading.Thread(target=_worker, args=(i,)) for i in range(8)]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=5.0)

            self.assertEqual(errors, [])
            saved = service.load_config(collie_dir)
            self.assertEqual(set(saved["speakers"].keys()), {f"dev-{i}" for i in range(8)})


if __name__ == "__main__":
    unittest.main()

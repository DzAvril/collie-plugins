"""Unit tests for server.py: HMAC probe, security guards, UI endpoints, token non-leakage, jargon-free UI."""

from __future__ import annotations

import hashlib
import hmac
import http.client
import json
from pathlib import Path
import secrets
import sys
import tempfile
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bridge import XiaoAiBridge
import cli
from miservice_lite import MiAccountLite
import server
import service
from transport import SpeakerDevice, SpeakerTransport, VoiceQuery


class StubHub:
    def check_health(self) -> bool:
        return True


class StubTransport(SpeakerTransport):
    transport_type = "stub"

    def __init__(self) -> None:
        self.devices = [
            SpeakerDevice("dev-lx06", "1001", "客厅小爱 Pro", "LX06", "小爱音箱 Pro", "客厅", online=True),
            SpeakerDevice("dev-l15a", "1002", "卧室小爱二代", "L15A", "小米 AI 音箱（第二代）", "卧室", online=True),
            SpeakerDevice("dev-off", "1003", "浴室小爱", "LX05A", "小爱音箱 Play 增强版", "浴室", online=False),
        ]
        self.spoken: list[tuple[str, str]] = []
        self.commands: list[tuple[str, str, bool]] = []

    def list_devices(self) -> list[SpeakerDevice]:
        return list(self.devices)

    def poll_latest_queries(self, device: SpeakerDevice, limit: int = 2) -> list[VoiceQuery]:
        return []

    def suppress_native_reply(self, device: SpeakerDevice, preferred_tts: str = "auto") -> bool:
        return True

    def speak(self, device: SpeakerDevice, text: str, preferred_tts: str = "auto") -> tuple[bool, str]:
        self.spoken.append((device.device_id, text))
        return True, "miot" if device.hardware == "L15A" else "mina"

    def probe_and_speak(self, device: SpeakerDevice, text: str) -> tuple[bool, str]:
        return True, "miot" if device.hardware == "L15A" else "mina"

    def is_playing(self, device: SpeakerDevice) -> bool:
        return False

    def supports_command(self, device: SpeakerDevice) -> bool:
        return bool(device.miot_did)

    def execute_command(self, device: SpeakerDevice, text: str, silent: bool = True) -> bool:
        self.commands.append((device.device_id, text, silent))
        return True


class TestServerAndSecurity(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.collie_dir = Path(self._tmp.name) / ".collie"
        service.initialize(self.collie_dir)
        self.instance_id = secrets.token_hex(32)
        self.allow_proxy = True

        self.account = MiAccountLite(
            token_loader=lambda: service.load_session(self.collie_dir),
            token_saver=lambda d: service.save_session(self.collie_dir, d),
        )
        # Seed a logged-in session with sensitive tokens to verify zero leakage
        service.save_session(
            self.collie_dir,
            {
                "userId": "99887766",
                "deviceId": "DEV_ID_SECRET",
                "passToken": "TOP_SECRET_PASS_TOKEN",
                "micoapi": ["SECRET_SSEC", "TOP_SECRET_SERVICE_TOKEN"],
            },
        )
        self.account._token = service.load_session(self.collie_dir)

        self.transport = StubTransport()
        self.hub = StubHub()
        self.bridge = XiaoAiBridge(
            collie_dir=self.collie_dir,
            account=self.account,
            transport=self.transport,
            hub_client=self.hub,
            sleep_fn=lambda _: None,
            chunk_pause_fn=lambda _: 0.0,
        )
        self.bridge.refresh_devices()

        self.httpd = server.XiaoAiHTTPServer(
            ("127.0.0.1", 0),
            collie_dir=self.collie_dir,
            instance_id=self.instance_id,
            hub_client=self.hub,
            account=self.account,
            transport=self.transport,
            bridge=self.bridge,
            proxy_verifier=lambda _conn: self.allow_proxy,
            start_bridge=False,
        )
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=2.0)
        self._tmp.cleanup()

    def _req(self, method: str, path: str, body: dict | None = None, headers: dict | None = None) -> tuple[int, bytes]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=3.0)
        req_headers = {"Host": f"127.0.0.1:{self.port}"}
        if headers:
            req_headers.update(headers)
        raw_body = None
        if body is not None:
            raw_body = json.dumps(body, ensure_ascii=False).encode("utf-8")
            req_headers["Content-Type"] = "application/json; charset=utf-8"
        try:
            conn.request(method, path, body=raw_body, headers=req_headers)
            resp = conn.getresponse()
            return resp.status, resp.read()
        finally:
            conn.close()

    def _ui_post_headers(self) -> dict[str, str]:
        return {
            "Origin": f"http://127.0.0.1:{self.port}",
            server.CSRF_HEADER: server.CSRF_VALUE,
        }

    def test_hmac_health_and_public_health(self) -> None:
        challenge = "abc123def456"
        code, body = self._req("GET", f"/health?challenge={challenge}")
        self.assertEqual(code, 200)
        data = json.loads(body)
        expected = hmac.new(self.instance_id.encode("ascii"), challenge.encode("ascii"), hashlib.sha256).hexdigest()
        self.assertEqual(data["proof"], expected)

        code2, body2 = self._req("GET", "/api/health")
        self.assertEqual(code2, 200)
        text2 = body2.decode("utf-8")
        self.assertNotIn("TOP_SECRET_PASS_TOKEN", text2)
        self.assertNotIn("TOP_SECRET_SERVICE_TOKEN", text2)

    def test_proxy_and_csrf_guards(self) -> None:
        self.allow_proxy = False
        code, _ = self._req("GET", "/api/ui/state")
        self.assertEqual(code, 403)

        self.allow_proxy = True
        # Missing CSRF header -> 403
        code2, _ = self._req("POST", "/api/ui/settings", {"dnd_enabled": False}, headers={"Origin": f"http://127.0.0.1:{self.port}"})
        self.assertEqual(code2, 403)

        # Cross-origin -> 403
        code3, _ = self._req(
            "POST",
            "/api/ui/settings",
            {"dnd_enabled": False},
            headers={"Origin": "https://evil.example.com", server.CSRF_HEADER: server.CSRF_VALUE},
        )
        self.assertEqual(code3, 403)

    def test_ui_state_settings_speaker_test_and_zero_token_leak(self) -> None:
        code, body = self._req("GET", "/api/ui/state")
        self.assertEqual(code, 200)
        text = body.decode("utf-8")
        self.assertNotIn("TOP_SECRET_PASS_TOKEN", text)
        self.assertNotIn("TOP_SECRET_SERVICE_TOKEN", text)
        self.assertNotIn("SECRET_SSEC", text)
        data = json.loads(text)
        self.assertTrue(data["account"]["logged_in"])
        self.assertEqual(len(data["speakers"]), 3)

        # Enable speaker + switch mode
        code2, body2 = self._req(
            "POST",
            "/api/ui/speakers/update",
            {"id": "dev-l15a", "enabled": True, "mode": "always"},
            headers=self._ui_post_headers(),
        )
        self.assertEqual(code2, 200)
        sp_map = {s["id"]: s for s in json.loads(body2)["speakers"]}
        self.assertTrue(sp_map["dev-l15a"]["enabled"])
        self.assertEqual(sp_map["dev-l15a"]["mode"], "always")

        # One-click test speech remembers best TTS channel
        code3, body3 = self._req(
            "POST",
            "/api/ui/speakers/test",
            {"id": "dev-l15a"},
            headers=self._ui_post_headers(),
        )
        self.assertEqual(code3, 200)
        saved_cfg = service.load_config(self.collie_dir)
        self.assertEqual(saved_cfg["speakers"]["dev-l15a"]["tts_mode"], "miot")

        # Update prefixes & DND
        code4, body4 = self._req(
            "POST",
            "/api/ui/settings",
            {"prefixes": ["问可乐", "小助手"], "dnd_enabled": False, "dnd_start": "22:30", "dnd_end": "07:00"},
            headers=self._ui_post_headers(),
        )
        self.assertEqual(code4, 200)
        settings = json.loads(body4)["settings"]
        self.assertEqual(settings["prefixes"], ["问可乐", "小助手"])
        self.assertFalse(settings["dnd_enabled"])

    def test_static_ui_served_and_jargon_free(self) -> None:
        for path in ("/", "/style.css", "/app.js"):
            code, body = self._req("GET", path)
            self.assertEqual(code, 200, f"failed on {path}")
            self.assertGreater(len(body), 100)

        html = (server.STATIC_DIR / "index.html").read_text(encoding="utf-8")
        js = (server.STATIC_DIR / "app.js").read_text(encoding="utf-8")
        self.assertIn('id="nav-tab-home"', html)
        self.assertIn('id="nav-tab-speakers"', html)
        self.assertIn('id="nav-tab-settings"', html)
        self.assertIn('id="home-select"', html)
        self.assertIn('id="speak-target"', html)
        self.assertIn('id="speak-text"', html)
        self.assertIn('id="btn-speak-send"', html)
        self.assertIn('id="tab-mode-command"', html)
        self.assertIn('id="toggle-command-silent"', html)
        self.assertIn("api/speakers/speak", js)
        self.assertIn("api/speakers/command", js)
        self.assertIn("api/home/devices", js)
        self.assertIn("api/home/control", js)
        combined = html + "\n" + js
        for jargon in ("MiNA", "MIoT", "passToken", "loopback", "deviceID", "ubus", "siid", "piid", "miotspec", "miir"):
            self.assertNotIn(jargon, combined, f"UI should not expose developer jargon: {jargon}")

    def test_manual_speak_single_all_and_validations(self) -> None:
        # 1. Single speaker speak
        code, body = self._req(
            "POST",
            "/api/speakers/speak",
            {"id": "dev-l15a", "text": "晚饭做好啦，快下来吃饭！"},
            headers=self._ui_post_headers(),
        )
        self.assertEqual(code, 200)
        text = body.decode("utf-8")
        self.assertNotIn("TOP_SECRET_PASS_TOKEN", text)
        self.assertNotIn("TOP_SECRET_SERVICE_TOKEN", text)
        data = json.loads(text)
        self.assertTrue(data["ok"])
        self.assertEqual(data["spoken_to"], ["卧室小爱二代"])
        self.assertEqual(data["recent"][0]["status"], "手动喊话")
        self.assertEqual(data["recent"][0]["reply"], "晚饭做好啦，快下来吃饭！")
        self.assertIn(("dev-l15a", "晚饭做好啦，快下来吃饭！"), self.transport.spoken)
        # Auto-remembered winning TTS channel
        self.assertEqual(service.load_config(self.collie_dir)["speakers"]["dev-l15a"]["tts_mode"], "miot")

        # 2. Broadcast to 'all' online speakers (skips offline dev-off)
        self.transport.spoken.clear()
        code2, body2 = self._req(
            "POST",
            "/api/speakers/speak",
            {"id": "all", "text": "大家准备出门啦"},
            headers=self._ui_post_headers(),
        )
        self.assertEqual(code2, 200)
        data2 = json.loads(body2)
        self.assertTrue(data2["ok"])
        self.assertEqual(set(data2["spoken_to"]), {"客厅小爱 Pro", "卧室小爱二代"})
        spoken_ids = {d for d, _ in self.transport.spoken}
        self.assertEqual(spoken_ids, {"dev-lx06", "dev-l15a"})

        # 3. Empty text -> 400
        code3, _ = self._req(
            "POST",
            "/api/speakers/speak",
            {"id": "dev-lx06", "text": "   "},
            headers=self._ui_post_headers(),
        )
        self.assertEqual(code3, 400)

        # 4. Unknown speaker -> 404
        code4, _ = self._req(
            "POST",
            "/api/speakers/speak",
            {"id": "nonexistent-id", "text": "你好"},
            headers=self._ui_post_headers(),
        )
        self.assertEqual(code4, 404)

        # 5. Not logged in -> 400
        self.account.logout()
        code5, _ = self._req(
            "POST",
            "/api/speakers/speak",
            {"id": "all", "text": "你好"},
            headers=self._ui_post_headers(),
        )
        self.assertEqual(code5, 400)

    def test_command_endpoint_and_local_cli(self) -> None:
        # 1. Default silent=True and auto-selected online speaker
        code, body = self._req(
            "POST",
            "/api/speakers/command",
            {"text": "打开客厅灯"},
            headers=self._ui_post_headers(),
        )
        self.assertEqual(code, 200)
        raw = body.decode("utf-8")
        self.assertNotIn("TOP_SECRET_PASS_TOKEN", raw)
        data = json.loads(raw)
        self.assertTrue(data["ok"])
        self.assertTrue(data["silent"])
        self.assertEqual(self.transport.commands[-1], ("dev-lx06", "打开客厅灯", True))
        self.assertEqual(data["recent"][0]["status"], "静默执行指令")

        # 2. Explicit speaker + loud mode (silent=False)
        code2, body2 = self._req(
            "POST",
            "/api/speakers/command",
            {"device_id": "dev-l15a", "text": "把空调调到26度", "silent": False},
            headers=self._ui_post_headers(),
        )
        self.assertEqual(code2, 200)
        data2 = json.loads(body2)
        self.assertFalse(data2["silent"])
        self.assertEqual(self.transport.commands[-1], ("dev-l15a", "把空调调到26度", False))
        self.assertEqual(data2["recent"][0]["status"], "执行指令")

        # 3. Local CLI auth via Bearer instance_id works even when proxy_verifier returns False
        self.allow_proxy = False
        orig_verified = service.verified_record
        service.verified_record = lambda _d: {"port": self.port, "instance_id": self.instance_id}
        try:
            rc1 = cli.main(["--data-dir", str(self.collie_dir), "command", "关闭卧室灯", "--speaker", "卧室", "--json"])
            self.assertEqual(rc1, 0)
            self.assertEqual(self.transport.commands[-1], ("dev-l15a", "关闭卧室灯", True))

            rc2 = cli.main(["--data-dir", str(self.collie_dir), "speak", "测试喊话", "--speaker", "Pro", "--json"])
            self.assertEqual(rc2, 0)
            self.assertEqual(self.transport.spoken[-1], ("dev-lx06", "测试喊话"))

            rc3 = cli.main(["--data-dir", str(self.collie_dir), "speakers", "--json"])
            self.assertEqual(rc3, 0)
        finally:
            service.verified_record = orig_verified
            self.allow_proxy = True

        # 4. Empty text -> 400, unknown speaker -> 404
        code3, _ = self._req("POST", "/api/speakers/command", {"text": ""}, headers=self._ui_post_headers())
        self.assertEqual(code3, 400)
        code4, _ = self._req("POST", "/api/speakers/command", {"device_id": "nope", "text": "开灯"}, headers=self._ui_post_headers())
        self.assertEqual(code4, 404)


if __name__ == "__main__":
    unittest.main()

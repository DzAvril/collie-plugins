"""Unit tests for mihome.py: home/room discovery, MIoT controls, IR silent routing, and CLI."""

from __future__ import annotations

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
from mihome import MiHomeManager
from miservice_lite import MiAccountLite
import server
import service
from transport import SpeakerDevice, SpeakerTransport, VoiceQuery


class FakeMiIO:
    def __init__(self) -> None:
        self.props: dict[tuple[str, int, int], object] = {
            ("d-light3", 2, 1): False,
            ("d-light3", 2, 2): 65535,
            ("d-bslamp", 2, 1): True,
            ("d-bslamp", 2, 2): 40,
            ("d-sw1", 2, 1): False,
            ("d-sw3", 2, 1): True,
            ("d-sw3", 3, 1): False,
            ("d-sw3", 4, 1): False,
            ("d-sw3", 6, 1): 48.0,
            ("d-sw3", 6, 7): 24,
            ("d-plug", 2, 1): True,
            ("d-curtain", 2, 3): 0,
            ("d-curtain", 2, 6): 100,
            ("d-ac", 2, 1): True,
            ("d-ac", 2, 2): 1,
            ("d-ac", 2, 3): 25,
            ("d-hum", 2, 1): False,
            ("d-hum", 2, 3): 0,
            ("d-hum", 3, 1): 60,
            ("d-bhf", 2, 1): False,
            ("d-bhf", 3, 1): 0,
            ("d-bhf", 3, 3): 18,
            ("d-airer", 2, 4): 0,
            ("d-airer", 3, 1): False,
        }
        self.writes: list[tuple[str, int, int, object]] = []

    def get_homes(self) -> list[dict]:
        return [
            {"id": "h-other", "name": "其他家", "dids": [], "rooms": []},
            {
                "id": "h-main",
                "name": "我的家",
                "dids": [],
                "rooms": [
                    {
                        "id": "r-bedroom",
                        "name": "卧室",
                        "dids": ["d-light3", "d-bslamp", "d-curtain", "d-hum", "d-ir-light", "d-ir-ac", "d-spk", "d-off"],
                    },
                    {"id": "r-living", "name": "客厅", "dids": ["d-ac", "d-plug", "d-lock"]},
                    {"id": "r-bath", "name": "浴室", "dids": ["d-sw3", "d-bhf"]},
                    {"id": "r-balcony", "name": "阳台", "dids": ["d-airer"]},
                    {"id": "r-door", "name": "门口", "dids": ["d-sw1"]},
                ],
            },
        ]

    def get_all_devices(self) -> list[dict]:
        return [
            {"did": "d-light3", "name": "书房灯", "model": "yeelink.light.light3", "isOnline": True},
            {"did": "d-bslamp", "name": "床头灯", "model": "yeelink.light.bslamp2", "isOnline": True},
            {"did": "d-sw1", "name": "走廊灯", "model": "zimi.switch.dhkg01", "isOnline": True},
            {"did": "d-sw3", "name": "浴室三开开关", "model": "isa.switch.kg03hl", "isOnline": True},
            {"did": "d-plug", "name": "插排", "model": "cuco.plug.cp5d", "isOnline": True},
            {"did": "d-curtain", "name": "窗帘", "model": "lumi.curtain.hmcn02", "isOnline": True},
            {"did": "d-ac", "name": "空调", "model": "lumi.acpartner.mcn02", "isOnline": True},
            {"did": "d-hum", "name": "加湿器", "model": "xiaomi.humidifier.600", "isOnline": True},
            {"did": "d-bhf", "name": "浴霸 S20", "model": "yeelink.bhf_light.v6", "isOnline": True},
            {"did": "d-airer", "name": "晾衣机 1S", "model": "hyd.airer.1s", "isOnline": True},
            {"did": "d-ir-light", "name": "卧室吸顶灯", "model": "miir.light.ir01", "isOnline": True},
            {"did": "d-ir-ac", "name": "卧室空调", "model": "miir.aircondition.ir02", "isOnline": True},
            {"did": "d-lock", "name": "小米智能门锁", "model": "lumi.lock.wbmcn1", "isOnline": True},
            {"did": "d-spk", "name": "小爱音箱Pro", "model": "xiaomi.wifispeaker.lx06", "isOnline": True},
            {"did": "d-off", "name": "离线风扇", "model": "dmaker.fan.p5c", "isOnline": False},
        ]

    def miot_get_props_batch(self, items: list[tuple[str, int, int]]) -> dict[tuple[str, int, int], object]:
        return {k: self.props[k] for k in items if k in self.props}

    def miot_set_props(self, items: list[tuple[str, int, int, object]]) -> list[int]:
        for d, s, p, v in items:
            self.writes.append((d, s, p, v))
            self.props[(d, s, p)] = v
        return [0] * len(items)


class FakeTransport(SpeakerTransport):
    transport_type = "fake"

    def __init__(self) -> None:
        self.devices = [SpeakerDevice("spk-1", "1001", "小爱音箱Pro", "LX06", "小爱音箱 Pro", "卧室", online=True)]
        self.commands: list[tuple[str, str, bool]] = []

    def list_devices(self) -> list[SpeakerDevice]:
        return list(self.devices)

    def poll_latest_queries(self, device: SpeakerDevice, limit: int = 2) -> list[VoiceQuery]:
        return []

    def suppress_native_reply(self, device: SpeakerDevice, preferred_tts: str = "auto") -> bool:
        return True

    def speak(self, device: SpeakerDevice, text: str, preferred_tts: str = "auto") -> tuple[bool, str]:
        return True, "mina"

    def probe_and_speak(self, device: SpeakerDevice, text: str) -> tuple[bool, str]:
        return True, "mina"

    def is_playing(self, device: SpeakerDevice) -> bool:
        return False

    def supports_command(self, device: SpeakerDevice) -> bool:
        return True

    def execute_command(self, device: SpeakerDevice, text: str, silent: bool = True) -> bool:
        self.commands.append((device.device_id, text, silent))
        return True


class FakeHub:
    def check_health(self) -> bool:
        return True


class TestMiHome(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.collie_dir = Path(self._tmp.name) / ".collie"
        service.initialize(self.collie_dir)
        self.instance_id = secrets.token_hex(32)

        self.account = MiAccountLite(
            token_loader=lambda: {"userId": "10000001", "passToken": "PT_SECRET", "deviceId": "DEV1"},
            token_saver=lambda d: None,
        )
        self.transport = FakeTransport()
        self.hub = FakeHub()
        self.bridge = XiaoAiBridge(
            collie_dir=self.collie_dir,
            account=self.account,
            transport=self.transport,
            hub_client=self.hub,
            sleep_fn=lambda _: None,
            chunk_pause_fn=lambda _: 0.0,
        )
        self.bridge.refresh_devices()
        self.miio = FakeMiIO()
        self.mihome = MiHomeManager(account=self.account, miio=self.miio, bridge=self.bridge)

        self.httpd = server.XiaoAiHTTPServer(
            ("127.0.0.1", 0),
            collie_dir=self.collie_dir,
            instance_id=self.instance_id,
            hub_client=self.hub,
            account=self.account,
            transport=self.transport,
            bridge=self.bridge,
            mihome=self.mihome,
            proxy_verifier=lambda _c: True,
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

    def _req(self, method: str, path: str, body: dict | None = None) -> tuple[int, dict]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=3.0)
        headers = {
            "Host": f"127.0.0.1:{self.port}",
            "Origin": f"http://127.0.0.1:{self.port}",
            server.CSRF_HEADER: server.CSRF_VALUE,
        }
        raw_body = None
        if body is not None:
            raw_body = json.dumps(body, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json; charset=utf-8"
        try:
            conn.request(method, path, body=raw_body, headers=headers)
            resp = conn.getresponse()
            raw = resp.read().decode("utf-8")
            self.assertNotIn("PT_SECRET", raw)
            return resp.status, json.loads(raw)
        finally:
            conn.close()

    def test_list_home_defaults_to_most_devices_excludes_speakers_and_offline(self) -> None:
        code, data = self._req("GET", "/api/home/devices")
        self.assertEqual(code, 200)
        self.assertEqual(data["selected_home_name"], "我的家")
        all_ids = {d["id"] for r in data["rooms"] for d in r["devices"]}
        self.assertNotIn("d-spk", all_ids)  # Speakers stay on Speakers tab
        self.assertNotIn("d-off", all_ids)  # Offline hidden by default
        self.assertIn("d-light3", all_ids)
        self.assertIn("d-ir-light", all_ids)

        # Include offline when requested
        code2, data2 = self._req("GET", "/api/home/devices?include_offline=1")
        self.assertEqual(code2, 200)
        all_ids2 = {d["id"] for r in data2["rooms"] for d in r["devices"]}
        self.assertIn("d-off", all_ids2)

    def test_high_frequency_miot_controls_and_ir_silent_routing(self) -> None:
        # 1. yeelink.light.light3 brightness scales 50% -> ~32768
        code, res = self._req("POST", "/api/home/control", {"id": "d-light3", "action": "brightness", "value": 50})
        self.assertEqual(code, 200)
        self.assertTrue(res["ok"])
        self.assertIn(("d-light3", 2, 1, True), self.miio.writes)
        bri_writes = [v for d, s, p, v in self.miio.writes if (d, s, p) == ("d-light3", 2, 2)]
        self.assertTrue(32000 <= bri_writes[-1] <= 33000)

        # 2. 3-gang switch independent channel ch2
        code2, _ = self._req("POST", "/api/home/control", {"id": "d-sw3", "action": "ch2", "value": True})
        self.assertEqual(code2, 200)
        self.assertIn(("d-sw3", 3, 1, True), self.miio.writes)

        # 3. Curtain close -> (2, 1, 2)
        code3, _ = self._req("POST", "/api/home/control", {"id": "d-curtain", "action": "close"})
        self.assertEqual(code3, 200)
        self.assertIn(("d-curtain", 2, 1, 2), self.miio.writes)

        # 4. AC partner temp -> (2, 3, 26) and mode -> (2, 2, 3)
        code4, _ = self._req("POST", "/api/home/control", {"id": "d-ac", "action": "temp", "value": 26})
        self.assertEqual(code4, 200)
        self.assertIn(("d-ac", 2, 3, 26), self.miio.writes)

        # 5. Bath heater heat mode -> (3, 1, 2) & Airer up -> (2, 2, 1)
        code5, _ = self._req("POST", "/api/home/control", {"id": "d-bhf", "action": "mode", "value": 2})
        self.assertEqual(code5, 200)
        self.assertIn(("d-bhf", 3, 1, 2), self.miio.writes)
        code6, _ = self._req("POST", "/api/home/control", {"id": "d-airer", "action": "up"})
        self.assertEqual(code6, 200)
        self.assertIn(("d-airer", 2, 2, 1), self.miio.writes)

        # 6. Infrared virtual devices automatically route to XiaoAi silent command!
        code7, _ = self._req("POST", "/api/home/control", {"id": "d-ir-light", "action": "off"})
        self.assertEqual(code7, 200)
        self.assertEqual(self.transport.commands[-1], ("spk-1", "关闭卧室吸顶灯", True))

        code8, _ = self._req("POST", "/api/home/control", {"id": "d-ir-ac", "action": "temp", "value": 26})
        self.assertEqual(code8, 200)
        self.assertEqual(self.transport.commands[-1], ("spk-1", "把卧室空调调到26度", True))

        # 7. Read-only lock rejected with 400
        code9, _ = self._req("POST", "/api/home/control", {"id": "d-lock", "action": "on"})
        self.assertEqual(code9, 400)

    def test_cli_devices_and_control(self) -> None:
        orig_verified = service.verified_record
        service.verified_record = lambda _d: {"port": self.port, "instance_id": self.instance_id}
        try:
            rc1 = cli.main(["--data-dir", str(self.collie_dir), "devices", "--room", "卧室", "--json"])
            self.assertEqual(rc1, 0)
            rc2 = cli.main(["--data-dir", str(self.collie_dir), "control", "床头灯", "off", "--json"])
            self.assertEqual(rc2, 0)
            self.assertIn(("d-bslamp", 2, 1, False), self.miio.writes)
        finally:
            service.verified_record = orig_verified


if __name__ == "__main__":
    unittest.main()

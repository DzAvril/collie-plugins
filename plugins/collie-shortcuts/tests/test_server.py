"""End-to-end HTTP tests for server.py: auth fail-closed, JSON/form/multipart, limits, async/sync/dry_run, UI guard."""

from __future__ import annotations

import base64
import hashlib
import hmac
import http.client
import json
from pathlib import Path
import plistlib
import re
import secrets
import tempfile
import threading
import unittest
from urllib.parse import urlencode

from scripts import generate_shortcut as gen
import server
from server import ShortcutsHTTPServer
import service
from tests.test_multipart import build_multipart


class FakeHubClient:
    """In-memory mock of CollieHubClient for deterministic server tests."""

    def __init__(self) -> None:
        self.healthy = True
        self.uploads: list[tuple[str, bytes, str]] = []
        self.sent: list[dict] = []
        self.reply_result: tuple[str, str, bool] = ("这是 Collie 的同步答复", "e102", False)
        self.last_reply_entry: dict | None = None
        self.entries: list[dict] = [{"id": "e100", "role": "collie", "thread": "chat:main", "text": "old"}]

    def check_health(self) -> bool:
        return self.healthy

    def upload_file(self, filename: str, data: bytes, content_type: str = "application/octet-stream") -> str:
        self.uploads.append((filename, data, content_type))
        return f"/home/collie/.collie/uploads/20261226/{filename}"

    def get_super_entries(self) -> list[dict]:
        return list(self.entries)

    def send_message(self, text: str, *, topic: str = "", **kwargs) -> dict:
        self.sent.append({"text": text, "topic": topic, **kwargs})
        return {"entry_id": "e101", "client_msg_id": "msg_1", "raw": {"ok": True}}

    def wait_for_reply(self, *, after_entry_id: str, baseline_max_num: int, timeout_sec: float, poll_interval: float = 0.5):
        return self.reply_result


class ServerTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.collie_dir = Path(self._tmp.name)
        service.initialize(self.collie_dir)
        self.token = service.load_config(self.collie_dir)["shortcuts_token"]
        self.instance_id = secrets.token_hex(32)
        self.fake_hub = FakeHubClient()
        self.allow_proxy = False

        self.httpd = ShortcutsHTTPServer(
            ("127.0.0.1", 0),
            collie_dir=self.collie_dir,
            instance_id=self.instance_id,
            hub_client=self.fake_hub,
            proxy_verifier=lambda _conn: self.allow_proxy,
        )
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=2)
        self._tmp.cleanup()

    def _req(
        self,
        method: str,
        path: str,
        *,
        body: bytes | None = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict, bytes]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            resp = conn.getresponse()
            raw = resp.read()
            try:
                data = json.loads(raw.decode("utf-8")) if raw else {}
            except ValueError:
                data = {}
            return resp.status, data, raw
        finally:
            conn.close()

    def test_health_endpoints(self) -> None:
        status, data, _ = self._req("GET", "/api/health")
        self.assertEqual(status, 200)
        self.assertTrue(data["ok"])
        self.assertEqual(data["plugin"], "collie-shortcuts")
        self.assertTrue(data["hub_connected"])

        challenge = secrets.token_hex(16)
        status2, data2, _ = self._req("GET", f"/health?challenge={challenge}")
        self.assertEqual(status2, 200)
        expected = hmac.new(self.instance_id.encode("ascii"), challenge.encode("ascii"), hashlib.sha256).hexdigest()
        self.assertEqual(data2["proof"], expected)

    def test_auth_fail_closed(self) -> None:
        payload = json.dumps({"text": "hello", "dry_run": True}).encode("utf-8")
        ct = {"Content-Type": "application/json"}

        # Missing token
        st, data, _ = self._req("POST", "/api/send", body=payload, headers=ct)
        self.assertEqual(st, 401)
        self.assertFalse(data["ok"])

        # Wrong token
        st, _, _ = self._req("POST", "/api/send", body=payload, headers={**ct, "X-Shortcuts-Token": "wrong"})
        self.assertEqual(st, 401)

        # Dual-header Hub proxy mode: only Hub Bearer token (no X-Shortcuts-Token) -> 401
        st, _, _ = self._req(
            "POST", "/api/send", body=payload, headers={**ct, "Authorization": "Bearer some-hub-token"}
        )
        self.assertEqual(st, 401)

        # Dual-header Hub proxy mode: Hub Bearer + valid X-Shortcuts-Token -> 200
        st, data, _ = self._req(
            "POST",
            "/api/send",
            body=payload,
            headers={**ct, "Authorization": "Bearer some-hub-token", "X-Shortcuts-Token": self.token},
        )
        self.assertEqual(st, 200)
        self.assertTrue(data["ok"])

        # Direct mode: Authorization Bearer with plugin token -> 200
        st, data, _ = self._req(
            "POST", "/api/send", body=payload, headers={**ct, "Authorization": f"Bearer {self.token}"}
        )
        self.assertEqual(st, 200)
        self.assertTrue(data["ok"])

        # Empty configured token -> fail-closed 401
        service.update_config(self.collie_dir, {"shortcuts_token": ""})
        st, _, _ = self._req(
            "POST", "/api/send", body=payload, headers={**ct, "X-Shortcuts-Token": self.token}
        )
        self.assertEqual(st, 401)

    def test_dry_run_does_not_deliver(self) -> None:
        payload = json.dumps({"message": "测试消息", "topic": "速记", "dry_run": True}).encode("utf-8")
        st, data, _ = self._req(
            "POST",
            "/api/send",
            body=payload,
            headers={"Content-Type": "application/json", "X-Shortcuts-Token": self.token},
        )
        self.assertEqual(st, 200)
        self.assertTrue(data["ok"])
        self.assertEqual(data["mode"], "dry_run")
        self.assertTrue(data["dry_run"])
        self.assertEqual(data["topic"], "速记")
        self.assertEqual(len(self.fake_hub.sent), 0)
        self.assertEqual(len(self.fake_hub.uploads), 0)

    def test_async_send_json_and_urlencoded(self) -> None:
        # JSON async
        payload = json.dumps({"text": "明天上午9点提醒我开会", "topic": "日程"}).encode("utf-8")
        st, data, _ = self._req(
            "POST",
            "/api/send",
            body=payload,
            headers={"Content-Type": "application/json", "X-Shortcuts-Token": self.token},
        )
        self.assertEqual(st, 200)
        self.assertEqual(data["mode"], "async")
        self.assertEqual(data["entry_id"], "e101")
        self.assertEqual(self.fake_hub.sent[-1]["text"], "明天上午9点提醒我开会")
        self.assertEqual(self.fake_hub.sent[-1]["topic"], "日程")

        # Form urlencoded async
        form_body = urlencode({"message": "表单测试", "wait": "false"}).encode("utf-8")
        st2, data2, _ = self._req(
            "POST",
            "/api/send",
            body=form_body,
            headers={"Content-Type": "application/x-www-form-urlencoded", "X-Shortcuts-Token": self.token},
        )
        self.assertEqual(st2, 200)
        self.assertEqual(data2["mode"], "async")
        self.assertEqual(self.fake_hub.sent[-1]["text"], "表单测试")

    def test_sync_wait_reply_and_timeout(self) -> None:
        # Sync reply arrives (including Markdown cleanup & web_url resolution)
        self.fake_hub.reply_result = (
            "## 天气播报\n**今天北京晴**，`22度`，详情见 [天气网](https://example.com)。",
            "e102",
            False,
        )
        payload = json.dumps({"text": "北京天气怎么样？", "wait": True, "timeout": 15}).encode("utf-8")
        st, data, _ = self._req(
            "POST",
            "/api/send",
            body=payload,
            headers={
                "Content-Type": "application/json",
                "X-Shortcuts-Token": self.token,
                "X-Forwarded-Proto": "https",
                "X-Forwarded-Host": "collie.example.com:4432",
            },
        )
        self.assertEqual(st, 200)
        self.assertEqual(data["mode"], "sync")
        self.assertFalse(data["timed_out"])
        self.assertEqual(
            data["reply"],
            "## 天气播报\n**今天北京晴**，`22度`，详情见 [天气网](https://example.com)。",
        )
        self.assertEqual(data["display_reply"], "天气播报\n今天北京晴，22度，详情见 天气网。")
        self.assertEqual(data["web_url"], "https://collie.example.com:4432")
        self.assertEqual(data["reply_entry_id"], "e102")

        # Sync timeout returns friendly fallback display_reply
        self.fake_hub.reply_result = ("", "", True)
        st2, data2, _ = self._req(
            "POST",
            "/api/send",
            body=payload,
            headers={
                "Content-Type": "application/json",
                "X-Shortcuts-Token": self.token,
                "X-Forwarded-Proto": "https",
                "X-Forwarded-Host": "collie.example.com:4432",
            },
        )
        self.assertEqual(st2, 200)
        self.assertEqual(data2["mode"], "sync")
        self.assertTrue(data2["timed_out"])
        self.assertEqual(data2["reply"], "")
        self.assertEqual(data2["display_reply"], server.TIMEOUT_FALLBACK_REPLY)
        self.assertEqual(data2["web_url"], "https://collie.example.com:4432")

    def test_clean_markdown_and_wait_for_reply_filtering(self) -> None:
        # Markdown truncation for long replies
        long_md = "# 标题\n" + ("这是一段很长的回复内容。" * 100)
        cleaned = server._clean_markdown_for_alert(long_md, max_chars=80)
        self.assertLessEqual(len(cleaned), 120)
        self.assertIn("点「打开 Collie 网页」查看完整回复", cleaned)
        self.assertNotIn("# 标题", cleaned)

        # CollieHubClient.wait_for_reply ignores old entries & empty collie entries
        client = server.CollieHubClient(self.collie_dir)
        polls = [
            [
                {"id": "e99", "role": "collie", "thread": "chat:main", "text": "旧回复"},
                {"id": "e101", "role": "user", "thread": "chat:main", "text": "新提问"},
                {"id": "e102", "role": "collie", "thread": "chat:main", "text": "   "},
            ],
            [
                {"id": "e99", "role": "collie", "thread": "chat:main", "text": "旧回复"},
                {"id": "e101", "role": "user", "thread": "chat:main", "text": "新提问"},
                {"id": "e103", "role": "collie", "thread": "chat:main", "re": {"entry": "e101"}, "text": "精准新回复"},
            ],
        ]
        idx = {"n": 0}

        def fake_entries():
            cur = polls[min(idx["n"], len(polls) - 1)]
            idx["n"] += 1
            return cur

        client.get_super_entries = fake_entries  # type: ignore[method-assign]
        reply, rid, timed_out = client.wait_for_reply(
            after_entry_id="e101",
            baseline_max_num=100,
            timeout_sec=2.0,
            poll_interval=0.02,
        )
        self.assertFalse(timed_out)
        self.assertEqual(rid, "e103")
        self.assertEqual(reply, "精准新回复")

    def test_multipart_upload_and_size_limit(self) -> None:
        # Valid image upload
        img = b"\x89PNG\r\n\x1a\n" + b"\x11" * 128
        body, ct = build_multipart(
            "----ShotBoundary",
            [
                ("text", "请看截图".encode("utf-8"), None, None),
                ("file", img, "capture.png", "image/png"),
            ],
        )
        st, data, _ = self._req(
            "POST",
            "/api/send",
            body=body,
            headers={"Content-Type": ct, "X-Shortcuts-Token": self.token},
        )
        self.assertEqual(st, 200)
        self.assertTrue(data["has_attachment"])
        self.assertEqual(len(self.fake_hub.uploads), 1)
        self.assertEqual(self.fake_hub.uploads[0][0], "capture.png")
        self.assertIn("/home/collie/.collie/uploads/20261226/capture.png", self.fake_hub.sent[-1]["text"])

        # Enforce 1MB upload limit -> 413
        service.update_config(self.collie_dir, {"max_upload_mb": 1})
        big_body, big_ct = build_multipart(
            "----BigBoundary",
            [("image", b"X" * (1024 * 1024 + 100), "huge.jpg", "image/jpeg")],
        )
        st_big, data_big, _ = self._req(
            "POST",
            "/api/send",
            body=big_body,
            headers={"Content-Type": big_ct, "X-Shortcuts-Token": self.token},
        )
        self.assertEqual(st_big, 413)
        self.assertFalse(data_big["ok"])

        # Base64 JSON attachment works too
        b64_payload = json.dumps(
            {
                "text": "base64 图",
                "filename": "note.png",
                "file_base64": base64.b64encode(img).decode("ascii"),
            }
        ).encode("utf-8")
        st_b64, data_b64, _ = self._req(
            "POST",
            "/api/send",
            body=b64_payload,
            headers={"Content-Type": "application/json", "X-Shortcuts-Token": self.token},
        )
        self.assertEqual(st_b64, 200)
        self.assertTrue(data_b64["has_attachment"])

    def test_sidebar_ui_proxy_guard_and_token_rotation(self) -> None:
        # Non-proxy rejected with 403
        self.allow_proxy = False
        st, _, _ = self._req("GET", "/")
        self.assertEqual(st, 403)
        st, _, _ = self._req("GET", "/api/ui/state")
        self.assertEqual(st, 403)

        # Proxy allowed (with X-Requested-With for state API)
        self.allow_proxy = True
        st, _, raw = self._req("GET", "/")
        self.assertEqual(st, 200)
        self.assertIn(b"iOS", raw)

        st, state_data, _ = self._req("GET", "/api/ui/state", headers={"X-Requested-With": "collie-shortcuts-ui"})
        self.assertEqual(st, 200)
        self.assertEqual(state_data["token_value"], self.token)

        # Rotate without CSRF/Origin rejected with 403
        st, _, _ = self._req("POST", "/api/ui/rotate-token", body=b"{}")
        self.assertEqual(st, 403)

        # Rotate with same-origin + X-Requested-With succeeds
        st, rot_data, _ = self._req(
            "POST",
            "/api/ui/rotate-token",
            body=b"{}",
            headers={
                "Host": f"127.0.0.1:{self.port}",
                "Origin": f"http://127.0.0.1:{self.port}",
                "X-Requested-With": "collie-shortcuts-ui",
                "Content-Type": "application/json",
            },
        )
        self.assertEqual(st, 200)
        new_tok = rot_data["token_value"]
        self.assertNotEqual(new_tok, self.token)

        # Old token rejected, new token accepted
        body = json.dumps({"text": "secret content should not leak", "dry_run": True}).encode("utf-8")
        st_old, _, _ = self._req(
            "POST", "/api/send", body=body, headers={"Content-Type": "application/json", "X-Shortcuts-Token": self.token}
        )
        self.assertEqual(st_old, 401)
        st_new, _, _ = self._req(
            "POST", "/api/send", body=body, headers={"Content-Type": "application/json", "X-Shortcuts-Token": new_tok}
        )
        self.assertEqual(st_new, 200)

        # Recent audit log must NOT leak message text or token
        _, state_after, _ = self._req("GET", "/api/ui/state", headers={"X-Requested-With": "collie-shortcuts-ui"})
        recent_json = json.dumps(state_after["recent"], ensure_ascii=False)
        self.assertNotIn("secret content", recent_json)
        self.assertNotIn(new_tok, recent_json)

    def test_icloud_links_api_auth_validation_and_roundtrip(self) -> None:
        valid_quick = "https://www.icloud.com/shortcuts/11112222333344445555666677778888"
        valid_siri = "https://icloud.com/shortcuts/aaaabbbbccccddddeeeeffff00001111"
        ui_headers = {
            "Host": f"127.0.0.1:{self.port}",
            "Origin": f"http://127.0.0.1:{self.port}",
            "X-Requested-With": "collie-shortcuts-ui",
            "Content-Type": "application/json",
        }

        # Non-proxy request rejected (403)
        self.allow_proxy = False
        st, _, _ = self._req(
            "POST",
            "/api/ui/icloud-links",
            body=json.dumps({"icloud_url_quick": valid_quick}).encode("utf-8"),
            headers=ui_headers,
        )
        self.assertEqual(st, 403)

        # Proxy request without CSRF header rejected (403)
        self.allow_proxy = True
        st, _, _ = self._req(
            "POST",
            "/api/ui/icloud-links",
            body=json.dumps({"icloud_url_quick": valid_quick}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(st, 403)

        # Invalid URLs rejected (400)
        for bad in (
            "http://www.icloud.com/shortcuts/1111222233334444",
            "javascript:alert(1)",
            "https://evil.example/shortcuts/1111222233334444",
        ):
            st, data, _ = self._req(
                "POST",
                "/api/ui/icloud-links",
                body=json.dumps({"icloud_url_quick": bad}).encode("utf-8"),
                headers=ui_headers,
            )
            self.assertEqual(st, 400)
            self.assertFalse(data["ok"])

        # Valid save succeeds and persists in GET /api/ui/state with import_params
        st, saved, _ = self._req(
            "POST",
            "/api/ui/icloud-links",
            body=json.dumps({"icloud_url_quick": valid_quick, "icloud_url_siri": valid_siri}).encode("utf-8"),
            headers=ui_headers,
        )
        self.assertEqual(st, 200)
        self.assertTrue(saved["ok"])
        self.assertEqual(saved["icloud_links"]["icloud_url_quick"], valid_quick)
        self.assertEqual(saved["icloud_links"]["icloud_url_siri"], valid_siri)
        self.assertEqual(saved["icloud_links"]["icloud_url_image"], "")

        st, state_data, _ = self._req("GET", "/api/ui/state", headers={"X-Requested-With": "collie-shortcuts-ui"})
        self.assertEqual(st, 200)
        self.assertEqual(state_data["icloud_links"]["icloud_url_quick"], valid_quick)
        self.assertEqual(state_data["icloud_links"]["icloud_url_siri"], valid_siri)
        self.assertEqual(state_data["import_params"]["shortcuts_token"], self.token)
        self.assertIn("/plugins/collie-shortcuts/api/send", state_data["import_params"]["endpoint_url"])

        # Clearing a link with empty string succeeds
        st, cleared, _ = self._req(
            "POST",
            "/api/ui/icloud-links",
            body=json.dumps({"icloud_url_quick": ""}).encode("utf-8"),
            headers=ui_headers,
        )
        self.assertEqual(st, 200)
        self.assertEqual(cleared["icloud_links"]["icloud_url_quick"], "")
        self.assertEqual(cleared["icloud_links"]["icloud_url_siri"], valid_siri)

    def test_hub_bearer_token_never_leaks_unauthenticated_or_cross_origin(self) -> None:
        hub_tok = "hub_secret_token_9876543210abcdef"
        tok_path = self.collie_dir / "token"
        tok_path.write_text(hub_tok + "\n", encoding="utf-8")
        tok_path.chmod(0o600)

        # Public /api/health must never leak either token
        st, _, raw = self._req("GET", "/api/health")
        self.assertEqual(st, 200)
        self.assertNotIn(hub_tok.encode(), raw)
        self.assertNotIn(self.token.encode(), raw)

        # Non-proxy /api/ui/state -> 403 and no token leak
        self.allow_proxy = False
        st, _, raw = self._req("GET", "/api/ui/state")
        self.assertEqual(st, 403)
        self.assertNotIn(hub_tok.encode(), raw)
        self.assertNotIn(self.token.encode(), raw)

        # Proxy without X-Requested-With -> 403 and no token leak
        self.allow_proxy = True
        st, _, raw = self._req("GET", "/api/ui/state")
        self.assertEqual(st, 403)
        self.assertNotIn(hub_tok.encode(), raw)
        self.assertNotIn(self.token.encode(), raw)

        # Proxy + cross-origin Origin -> 403 and no token leak
        st, _, raw = self._req(
            "GET",
            "/api/ui/state",
            headers={
                "Host": f"127.0.0.1:{self.port}",
                "Origin": "https://evil.example",
                "X-Requested-With": "collie-shortcuts-ui",
            },
        )
        self.assertEqual(st, 403)
        self.assertNotIn(hub_tok.encode(), raw)
        self.assertNotIn(self.token.encode(), raw)

        # Proxy + Sec-Fetch-Site: cross-site -> 403 and no token leak
        st, _, raw = self._req(
            "GET",
            "/api/ui/state",
            headers={
                "Host": f"127.0.0.1:{self.port}",
                "Sec-Fetch-Site": "cross-site",
                "X-Requested-With": "collie-shortcuts-ui",
            },
        )
        self.assertEqual(st, 403)
        self.assertNotIn(hub_tok.encode(), raw)
        self.assertNotIn(self.token.encode(), raw)

        # Proxy + same-origin + X-Requested-With -> 200, MUST NEVER expose ~/.collie/token
        st, data, raw = self._req(
            "GET",
            "/api/ui/state",
            headers={
                "Host": f"127.0.0.1:{self.port}",
                "Origin": f"http://127.0.0.1:{self.port}",
                "Sec-Fetch-Site": "same-origin",
                "X-Requested-With": "collie-shortcuts-ui",
            },
        )
        self.assertEqual(st, 200)
        self.assertNotIn(hub_tok.encode(), raw)
        self.assertNotIn(hub_tok[:6].encode(), raw)
        self.assertNotIn("hub_token_ready", data)
        self.assertNotIn("hub_bearer_value", data)
        self.assertNotIn("hub_bearer_masked", data)
        self.assertEqual(data["shortcut_config"]["authorization"], "")
        self.assertNotIn(hub_tok, data["import_params"]["hub_auth_header"])
        self.assertEqual(data["token_value"], self.token)

    def test_signed_shortcut_asset_integrity_and_download_endpoint(self) -> None:
        expected_size = 29496
        expected_sha256 = "aba814965cf57c2e8789f5ed5eb495edb9551f6f076f5d542cf80b6d5cc1e5aa"

        # Verify built-in signed file exists and matches expected size & sha256
        self.assertTrue(server.SHORTCUT_ASSET_PATH.is_file(), f"Missing {server.SHORTCUT_ASSET_PATH}")
        disk_bytes = server.SHORTCUT_ASSET_PATH.read_bytes()
        self.assertEqual(len(disk_bytes), expected_size)
        self.assertEqual(hashlib.sha256(disk_bytes).hexdigest(), expected_sha256)

        # Non-proxy download rejected (403)
        self.allow_proxy = False
        st, _, _ = self._req("GET", "/shortcut/collie-send.shortcut")
        self.assertEqual(st, 403)
        st, _, _ = self._req("GET", "/api/shortcut/download")
        self.assertEqual(st, 403)

        # Proxy + cross-site rejected (403)
        self.allow_proxy = True
        st, _, _ = self._req(
            "GET",
            "/shortcut/collie-send.shortcut",
            headers={"Sec-Fetch-Site": "cross-site"},
        )
        self.assertEqual(st, 403)

        # Proxy + normal iOS Safari download (no X-Requested-With header required!) succeeds
        for route in (
            "/shortcut/collie-send.shortcut",
            "/plugins/collie-shortcuts/shortcut/collie-send.shortcut",
            "/api/shortcut/download",
        ):
            conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
            try:
                conn.request(
                    "GET",
                    route,
                    headers={
                        "Host": f"127.0.0.1:{self.port}",
                        "Referer": f"http://127.0.0.1:{self.port}/plugins/collie-shortcuts/",
                        "Sec-Fetch-Site": "same-origin",
                    },
                )
                resp = conn.getresponse()
                body = resp.read()
                self.assertEqual(resp.status, 200, f"Failed for {route}")
                self.assertEqual(len(body), expected_size)
                self.assertEqual(hashlib.sha256(body).hexdigest(), expected_sha256)
                self.assertEqual(resp.getheader("Content-Type"), "application/octet-stream")
                self.assertIn('filename="collie-send.shortcut"', resp.getheader("Content-Disposition") or "")
                self.assertEqual(resp.getheader("X-Shortcut-SHA256"), expected_sha256)
                self.assertEqual(resp.getheader("X-Content-Type-Options"), "nosniff")
            finally:
                conn.close()

        # HEAD request returns headers & Content-Length without body
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request("HEAD", "/shortcut/collie-send.shortcut")
            resp = conn.getresponse()
            body = resp.read()
            self.assertEqual(resp.status, 200)
            self.assertEqual(int(resp.getheader("Content-Length") or "0"), expected_size)
            self.assertEqual(body, b"")
        finally:
            conn.close()

    def test_shortcut_config_json_matches_generate_shortcut_keys(self) -> None:
        hub_tok = "hub_tok_consistency_check_123456"
        tok_path = self.collie_dir / "token"
        tok_path.write_text(hub_tok + "\n", encoding="utf-8")
        tok_path.chmod(0o600)

        # Extract expected marker & dictionary keys directly from generate_shortcut.py plist
        plist = plistlib.loads(gen.generate_shortcut_bytes())
        actions = plist["WFWorkflowActions"]
        clipboard_cond = next(
            a["WFWorkflowActionParameters"]
            for a in actions
            if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.conditional"
            and a["WFWorkflowActionParameters"].get("WFConditionalActionString")
        )
        expected_marker = clipboard_cond["WFConditionalActionString"]
        dict_actions = [
            a["WFWorkflowActionParameters"]["UUID"]
            for a in actions
            if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.detect.dictionary"
        ]
        config_dict_uuid = dict_actions[0]
        expected_keys = {
            a["WFWorkflowActionParameters"]["WFDictionaryKey"]
            for a in actions
            if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.getvalueforkey"
            and a["WFWorkflowActionParameters"]["WFInput"]["Value"]["OutputUUID"] == config_dict_uuid
        }
        self.assertEqual(expected_marker, gen.CONFIG_MARKER)
        self.assertEqual(expected_keys, {"url", "base_url", "authorization", "shortcuts_token"})

        # Verify /api/ui/state shortcut_config matches 100%
        self.allow_proxy = True
        st, state_data, _ = self._req("GET", "/api/ui/state", headers={"X-Requested-With": "collie-shortcuts-ui"})
        self.assertEqual(st, 200)
        self.assertTrue(state_data["shortcut_available"])
        self.assertEqual(state_data["shortcut_size"], 29496)
        self.assertEqual(
            state_data["shortcut_sha256"],
            "aba814965cf57c2e8789f5ed5eb495edb9551f6f076f5d542cf80b6d5cc1e5aa",
        )
        cfg = state_data["shortcut_config"]
        cfg_json = json.dumps(cfg, ensure_ascii=False)
        self.assertIn(expected_marker, cfg_json)
        self.assertTrue(expected_keys.issubset(cfg.keys()))
        self.assertEqual(cfg["authorization"], "")
        self.assertNotIn(hub_tok, cfg_json)
        self.assertEqual(cfg["shortcuts_token"], self.token)
        self.assertIn("/plugins/collie-shortcuts/api/send", cfg["url"])

        # Verify static/app.js buildShortcutConfigObject uses the exact same marker and keys
        app_js = (server.STATIC_DIR / "app.js").read_text(encoding="utf-8")
        self.assertIn(f'SHORTCUT_CONFIG_SCHEMA = "{expected_marker}"', app_js)
        fn_match = re.search(r"function buildShortcutConfigObject\(\)\s*\{(.*?)\n\s*\}", app_js, re.S)
        self.assertIsNotNone(fn_match, "buildShortcutConfigObject() not found in static/app.js")
        fn_body = fn_match.group(1)
        self.assertIn("schema: SHORTCUT_CONFIG_SCHEMA", fn_body)
        for key in expected_keys:
            self.assertRegex(
                fn_body,
                rf"\b{re.escape(key)}\s*:",
                f"static/app.js buildShortcutConfigObject() missing key {key!r}",
            )

    def test_multipart_upload_sync_wait_reply_and_image_shortcut_route(self) -> None:
        # Pure image multipart upload with wait=true returns cleaned display_reply + web_url
        img = b"\x89PNG\r\n\x1a\n" + b"\x22" * 128
        self.fake_hub.reply_result = ("**收到图片**：这是一张测试截图。", "e205", False)
        body, ct = build_multipart(
            "----ImgSyncBoundary",
            [
                ("file", img, "shot.png", "image/png"),
                ("text", b"", None, None),
                ("wait", b"true", None, None),
            ],
        )
        st, data, _ = self._req(
            "POST",
            "/api/send",
            body=body,
            headers={
                "Content-Type": ct,
                "X-Shortcuts-Token": self.token,
                "X-Forwarded-Proto": "https",
                "X-Forwarded-Host": "collie.example.com:4432",
            },
        )
        self.assertEqual(st, 200)
        self.assertEqual(data["mode"], "sync")
        self.assertFalse(data["timed_out"])
        self.assertTrue(data["has_attachment"] if "has_attachment" in data else True)
        self.assertEqual(data["display_reply"], "收到图片：这是一张测试截图。")
        self.assertEqual(data["web_url"], "https://collie.example.com:4432")
        self.assertEqual(self.fake_hub.uploads[-1][0], "shot.png")

        # Test /shortcut/collie-share-image.shortcut route & /api/ui/state metadata
        self.allow_proxy = True
        with tempfile.TemporaryDirectory() as tmpdir:
            fake_img_sc = Path(tmpdir) / "collie-share-image.shortcut"
            fake_bytes = b"AEA1" + b"\x00" * 64 + b"test-image-shortcut"
            fake_sha = hashlib.sha256(fake_bytes).hexdigest()

            orig_path = server.IMAGE_SHORTCUT_ASSET_PATH
            orig_map = dict(server.SHORTCUT_DOWNLOAD_MAP)
            try:
                # 1) Missing file -> 404 + image_shortcut_available=False
                server.IMAGE_SHORTCUT_ASSET_PATH = fake_img_sc
                server.SHORTCUT_DOWNLOAD_MAP["/shortcut/collie-share-image.shortcut"] = (
                    server.IMAGE_SHORTCUT_FILENAME,
                    fake_img_sc,
                )
                st_miss, _, _ = self._req("GET", "/shortcut/collie-share-image.shortcut")
                self.assertEqual(st_miss, 404)
                st_s1, s1, _ = self._req("GET", "/api/ui/state", headers={"X-Requested-With": "collie-shortcuts-ui"})
                self.assertEqual(st_s1, 200)
                self.assertFalse(s1["image_shortcut_available"])

                # 2) Present file -> 200 binary download + state metadata matches
                fake_img_sc.write_bytes(fake_bytes)
                st_ok, _, raw_ok = self._req("GET", "/shortcut/collie-share-image.shortcut")
                self.assertEqual(st_ok, 200)
                self.assertEqual(raw_ok, fake_bytes)
                st_s2, s2, _ = self._req("GET", "/api/ui/state", headers={"X-Requested-With": "collie-shortcuts-ui"})
                self.assertEqual(st_s2, 200)
                self.assertTrue(s2["image_shortcut_available"])
                self.assertEqual(s2["image_shortcut_size"], len(fake_bytes))
                self.assertEqual(s2["image_shortcut_sha256"], fake_sha)
            finally:
                server.IMAGE_SHORTCUT_ASSET_PATH = orig_path
                server.SHORTCUT_DOWNLOAD_MAP.clear()
                server.SHORTCUT_DOWNLOAD_MAP.update(orig_map)

        # Verify built-in /shortcut/collie-share-image.shortcut aliases unified collie-send.shortcut
        st_real, _, raw_real = self._req("GET", "/shortcut/collie-share-image.shortcut")
        self.assertEqual(st_real, 200)
        self.assertEqual(raw_real, server.SHORTCUT_ASSET_PATH.read_bytes())

        # Verify unified single one-click UI & redundant manual tutorials removed
        index_html = (server.STATIC_DIR / "index.html").read_text(encoding="utf-8")
        app_js = (server.STATIC_DIR / "app.js").read_text(encoding="utf-8")
        self.assertIn("btn-oneclick-install", index_html)
        self.assertNotIn("btn-oneclick-install-image", index_html)
        self.assertNotIn("scene-tabs", index_html)
        self.assertNotIn("renderWizard", app_js)
        self.assertNotIn("3 步自定义", index_html)
        self.assertNotIn("data-scene", index_html)

    def test_dynamic_menu_items_opt_suggest_and_pick_submission(self) -> None:
        # 1) Unpicked options take priority over suggest
        entry_opt = {
            "id": "e620",
            "role": "collie",
            "options": ["直接发布", "暂不处理"],
            "suggest": "忽略这个建议",
        }
        self.assertEqual(
            server._build_menu_items(entry_opt),
            ["直接发布", "暂不处理", *server.FIXED_MENU_ITEMS],
        )

        # 2) Already-picked options fall back to suggest
        entry_picked = {
            "id": "e620",
            "role": "collie",
            "options": ["直接发布", "暂不处理"],
            "pick": {"state": "picked", "text": "暂不处理"},
            "suggest": "继续下一步",
        }
        self.assertEqual(
            server._build_menu_items(entry_picked),
            ["💡 继续下一步", *server.FIXED_MENU_ITEMS],
        )

        # 3) Plain reply without options/suggest returns only the 4 fixed items
        self.assertEqual(server._build_menu_items({"id": "e621", "text": "ok"}), list(server.FIXED_MENU_ITEMS))

        # 4) Sync response carries dynamic menu_items from hub_client.last_reply_entry
        self.fake_hub.entries = [entry_opt]
        self.fake_hub.last_reply_entry = entry_opt
        self.fake_hub.reply_result = ("请确认操作", "e620", False)
        st, data, _ = self._req(
            "POST",
            "/api/send",
            body=json.dumps({"text": "检查一下", "wait": True}).encode("utf-8"),
            headers={"Content-Type": "application/json", "X-Shortcuts-Token": self.token},
        )
        self.assertEqual(st, 200)
        self.assertEqual(data["reply_entry_id"], "e620")
        self.assertEqual(data["menu_items"], ["直接发布", "暂不处理", *server.FIXED_MENU_ITEMS])

        # 5) Submitting a picked `--opt` option with reply_to sets pick=True on Hub
        self.fake_hub.last_reply_entry = {"id": "e625", "role": "collie", "suggest": "下一步建议"}
        self.fake_hub.reply_result = ("已执行直接发布", "e625", False)
        st2, data2, _ = self._req(
            "POST",
            "/api/send",
            body=json.dumps({"text": "直接发布", "reply_to": "e620", "wait": True}).encode("utf-8"),
            headers={"Content-Type": "application/json", "X-Shortcuts-Token": self.token},
        )
        self.assertEqual(st2, 200)
        self.assertEqual(self.fake_hub.sent[-1]["text"], "直接发布")
        self.assertEqual(self.fake_hub.sent[-1]["reply_to"], "e620")
        self.assertTrue(self.fake_hub.sent[-1]["pick"])
        self.assertEqual(data2["menu_items"], ["💡 下一步建议", *server.FIXED_MENU_ITEMS])

        # 6) Submitting a `💡 ` suggestion strips prefix and does NOT set pick=True
        st3, _, _ = self._req(
            "POST",
            "/api/send",
            body=json.dumps({"text": "💡 下一步建议", "reply_to": "e625", "wait": True}).encode("utf-8"),
            headers={"Content-Type": "application/json", "X-Shortcuts-Token": self.token},
        )
        self.assertEqual(st3, 200)
        self.assertEqual(self.fake_hub.sent[-1]["text"], "下一步建议")
        self.assertEqual(self.fake_hub.sent[-1]["reply_to"], "e625")
        self.assertFalse(self.fake_hub.sent[-1].get("pick", False))

    def test_api_wait_auth_immediate_hit_long_poll_and_timeout(self) -> None:
        # 1) Unauthorized rejected with 401
        st_unauth, _, _ = self._req("POST", "/api/wait", body=b'{"after":"e776"}')
        self.assertEqual(st_unauth, 401)
        st_unauth_get, _, _ = self._req("GET", "/api/wait?after=e776")
        self.assertEqual(st_unauth_get, 401)

        # 2) Immediate hit when newer Collie reply already exists (using real CollieHubClient.wait_for_reply)
        real_client = server.CollieHubClient(self.collie_dir)
        polls = [
            [
                {"id": "e776", "role": "collie", "thread": "chat:main", "text": "已收到，正在处理"},
                {
                    "id": "e780",
                    "role": "collie",
                    "thread": "chat:main",
                    "text": "**分析完成**：一切正常。",
                    "suggest": "帮我生成报告",
                },
            ]
        ]
        real_client.get_super_entries = lambda: polls[0]  # type: ignore[method-assign]
        orig_client = self.httpd.hub_client
        self.httpd.hub_client = real_client
        try:
            st, data, _ = self._req(
                "POST",
                "/api/wait",
                body=json.dumps({"after": "e776", "timeout": 5}).encode("utf-8"),
                headers={
                    "Content-Type": "application/json",
                    "X-Shortcuts-Token": self.token,
                    "X-Forwarded-Proto": "https",
                    "X-Forwarded-Host": "collie.example.com:4432",
                },
            )
            self.assertEqual(st, 200)
            self.assertTrue(data["ok"])
            self.assertTrue(data["replied"])
            self.assertFalse(data["timed_out"])
            self.assertEqual(data["reply_entry_id"], "e780")
            self.assertEqual(data["display_reply"], "分析完成：一切正常。")
            self.assertEqual(data["menu_items"], ["💡 帮我生成报告", *server.FIXED_MENU_ITEMS])
            self.assertEqual(data["wait_url"], "https://collie.example.com:4432/plugins/collie-shortcuts/api/wait")

            # 3) Long-poll hit via GET /api/wait (reply arrives on second poll)
            seq = [
                [{"id": "e780", "role": "collie", "thread": "chat:main", "text": "旧回复"}],
                [
                    {"id": "e780", "role": "collie", "thread": "chat:main", "text": "旧回复"},
                    {"id": "e785", "role": "collie", "thread": "chat:main", "text": "最终结果来了", "options": ["确认", "取消"]},
                ],
            ]
            idx = {"n": 0}

            def next_entries():
                cur = seq[min(idx["n"], len(seq) - 1)]
                idx["n"] += 1
                return cur

            real_client.get_super_entries = next_entries  # type: ignore[method-assign]
            st_get, data_get, _ = self._req(
                "GET",
                "/api/wait?after=e780&timeout=3",
                headers={
                    "X-Shortcuts-Token": self.token,
                    "X-Forwarded-Proto": "https",
                    "X-Forwarded-Host": "collie.example.com:4432",
                },
            )
            self.assertEqual(st_get, 200)
            self.assertTrue(data_get["replied"])
            self.assertEqual(data_get["reply_entry_id"], "e785")
            self.assertEqual(data_get["display_reply"], "最终结果来了")
            self.assertEqual(data_get["menu_items"], ["确认", "取消", *server.FIXED_MENU_ITEMS])
        finally:
            self.httpd.hub_client = orig_client

        # 4) Timeout preserves reply_entry_id=after and returns friendly fallback display_reply
        self.fake_hub.reply_result = ("", "", True)
        st_to, data_to, _ = self._req(
            "POST",
            "/api/wait",
            body=json.dumps({"after": "e785", "timeout": 1}).encode("utf-8"),
            headers={"Content-Type": "application/json", "X-Shortcuts-Token": self.token},
        )
        self.assertEqual(st_to, 200)
        self.assertTrue(data_to["ok"])
        self.assertFalse(data_to["replied"])
        self.assertTrue(data_to["timed_out"])
        self.assertEqual(data_to["reply_entry_id"], "e785")
        self.assertEqual(data_to["display_reply"], server.WAIT_TIMEOUT_FALLBACK_REPLY)
        self.assertEqual(data_to["menu_items"], list(server.FIXED_MENU_ITEMS))

    def test_api_send_wait_only_reuses_send_endpoint_without_sending_message(self) -> None:
        sent_before = len(self.fake_hub.sent)

        # 1) wait_only="true" with after hits newer reply and does NOT send a new message
        self.fake_hub.reply_result = ("**后续结果**：已全部完成。", "e901", False)
        self.fake_hub.last_reply_entry = {
            "id": "e901",
            "role": "collie",
            "thread": "chat:main",
            "text": "**后续结果**：已全部完成。",
            "options": ["继续部署", "暂不部署"],
        }
        st, data, _ = self._req(
            "POST",
            "/api/send",
            body=json.dumps({"wait_only": "true", "after": "e890", "timeout": 5}).encode("utf-8"),
            headers={"Content-Type": "application/json", "X-Shortcuts-Token": self.token},
        )
        self.assertEqual(st, 200)
        self.assertEqual(len(self.fake_hub.sent), sent_before)
        self.assertTrue(data["ok"])
        self.assertEqual(data["mode"], "wait")
        self.assertTrue(data["replied"])
        self.assertFalse(data["timed_out"])
        self.assertEqual(data["entry_id"], "e890")
        self.assertEqual(data["reply_entry_id"], "e901")
        self.assertEqual(data["display_reply"], "后续结果：已全部完成。")
        self.assertEqual(data["menu_items"], ["继续部署", "暂不部署", *server.FIXED_MENU_ITEMS])

        # 2) action="wait" with reply_to fallback + timeout returns WAIT_TIMEOUT_FALLBACK_REPLY
        self.fake_hub.reply_result = ("", "", True)
        st_to, data_to, _ = self._req(
            "POST",
            "/api/send",
            body=json.dumps({"action": "wait", "reply_to": "e901", "timeout": 1}).encode("utf-8"),
            headers={"Content-Type": "application/json", "X-Shortcuts-Token": self.token},
        )
        self.assertEqual(st_to, 200)
        self.assertEqual(len(self.fake_hub.sent), sent_before)
        self.assertTrue(data_to["ok"])
        self.assertEqual(data_to["mode"], "wait")
        self.assertFalse(data_to["replied"])
        self.assertTrue(data_to["timed_out"])
        self.assertEqual(data_to["reply_entry_id"], "e901")
        self.assertEqual(data_to["display_reply"], server.WAIT_TIMEOUT_FALLBACK_REPLY)
        self.assertEqual(data_to["menu_items"], list(server.FIXED_MENU_ITEMS))

    def test_screenshot_shortcut_route_and_ui_state(self) -> None:
        self.allow_proxy = True
        with tempfile.TemporaryDirectory() as tmpdir:
            fake_shot_sc = Path(tmpdir) / "collie-screenshot.shortcut"
            fake_bytes = b"AEA1" + b"\x00" * 64 + b"test-screenshot-shortcut"
            fake_sha = hashlib.sha256(fake_bytes).hexdigest()

            orig_path = server.SCREENSHOT_SHORTCUT_ASSET_PATH
            orig_map = dict(server.SHORTCUT_DOWNLOAD_MAP)
            try:
                server.SCREENSHOT_SHORTCUT_ASSET_PATH = fake_shot_sc
                server.SHORTCUT_DOWNLOAD_MAP["/shortcut/collie-screenshot.shortcut"] = (
                    server.SCREENSHOT_SHORTCUT_FILENAME,
                    fake_shot_sc,
                )
                server.SHORTCUT_DOWNLOAD_MAP["/api/shortcut/download-screenshot"] = (
                    server.SCREENSHOT_SHORTCUT_FILENAME,
                    fake_shot_sc,
                )

                # 1) Missing file -> 404 & screenshot_shortcut_available=False
                st_miss, _, _ = self._req("GET", "/shortcut/collie-screenshot.shortcut")
                self.assertEqual(st_miss, 404)
                st_s1, s1, _ = self._req("GET", "/api/ui/state", headers={"X-Requested-With": "collie-shortcuts-ui"})
                self.assertEqual(st_s1, 200)
                self.assertFalse(s1["screenshot_shortcut_available"])
                self.assertEqual(s1["screenshot_shortcut_size"], 0)
                self.assertEqual(s1["screenshot_shortcut_sha256"], "")
                self.assertEqual(
                    s1["screenshot_shortcut_download_path"],
                    "/plugins/collie-shortcuts/shortcut/collie-screenshot.shortcut",
                )

                # 2) Present file -> 200 binary download + state metadata matches
                fake_shot_sc.write_bytes(fake_bytes)
                for route in ("/shortcut/collie-screenshot.shortcut", "/api/shortcut/download-screenshot"):
                    conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
                    try:
                        conn.request("GET", route)
                        resp = conn.getresponse()
                        raw_ok = resp.read()
                        self.assertEqual(resp.status, 200)
                        self.assertEqual(raw_ok, fake_bytes)
                        self.assertEqual(resp.getheader("X-Shortcut-SHA256"), fake_sha)
                    finally:
                        conn.close()

                st_s2, s2, _ = self._req("GET", "/api/ui/state", headers={"X-Requested-With": "collie-shortcuts-ui"})
                self.assertEqual(st_s2, 200)
                self.assertTrue(s2["screenshot_shortcut_available"])
                self.assertEqual(s2["screenshot_shortcut_size"], len(fake_bytes))
                self.assertEqual(s2["screenshot_shortcut_sha256"], fake_sha)
            finally:
                server.SCREENSHOT_SHORTCUT_ASSET_PATH = orig_path
                server.SHORTCUT_DOWNLOAD_MAP.clear()
                server.SHORTCUT_DOWNLOAD_MAP.update(orig_map)

        # Verify built-in signed collie-screenshot.shortcut asset integrity & /api/ui/state anchor
        st_real, s_real, _ = self._req("GET", "/api/ui/state", headers={"X-Requested-With": "collie-shortcuts-ui"})
        self.assertEqual(st_real, 200)
        self.assertEqual(s_real["version"], "0.9.5")
        self.assertTrue(s_real["screenshot_shortcut_available"])
        self.assertEqual(s_real["screenshot_shortcut_size"], 28084)
        self.assertEqual(
            s_real["screenshot_shortcut_sha256"],
            "85499576303b868b518d1cfa6c9b7a225a7e23c8228267ec58ff9b75affe97b9",
        )
        st_dl, _, raw_dl = self._req("GET", "/shortcut/collie-screenshot.shortcut")
        self.assertEqual(st_dl, 200)
        self.assertEqual(len(raw_dl), 28084)
        self.assertEqual(
            hashlib.sha256(raw_dl).hexdigest(),
            "85499576303b868b518d1cfa6c9b7a225a7e23c8228267ec58ff9b75affe97b9",
        )

        # Verify concise UI card exists without Back Tap setup tutorial
        index_html = (server.STATIC_DIR / "index.html").read_text(encoding="utf-8")
        app_js = (server.STATIC_DIR / "app.js").read_text(encoding="utf-8")
        self.assertIn("btn-oneclick-install-screenshot", index_html)
        self.assertIn("截屏发给 Collie", index_html)
        self.assertNotIn("轻点背面", index_html)
        self.assertIn("collie-screenshot.shortcut", app_js)
        self.assertIn("screenshot_shortcut_available", app_js)
        self.assertIn("hub-token-input", index_html)
        self.assertIn("btn-verify-hub-token", index_html)
        self.assertIn("cat ~/.collie/token", index_html)
        self.assertNotIn("collie pair", index_html)
        self.assertNotIn("Apple 已签名", index_html)
        self.assertIn('credentials: "omit"', app_js)
        self.assertIn("ensureVerifiedConfigForCopy", app_js)
        self.assertNotIn("handleOneClickDownload(ev, SCREENSHOT_SHORTCUT_DOWNLOAD_URL", app_js)

    def test_siri_shortcut_route_ui_state_and_plain_reply(self) -> None:
        expected_size = 24906
        expected_sha256 = "b5cbc4aa89f5269d1f5908bcc89df85ddb579156a1cec3c94fb5e91a45bb9bcb"

        # Non-proxy download rejected (403)
        self.allow_proxy = False
        st_block, _, _ = self._req("GET", "/shortcut/collie-siri.shortcut")
        self.assertEqual(st_block, 403)

        # Proxy-verified /api/ui/state & both download routes
        self.allow_proxy = True
        st_ui, ui_data, _ = self._req("GET", "/api/ui/state", headers={"X-Requested-With": "collie-shortcuts-ui"})
        self.assertEqual(st_ui, 200)
        self.assertEqual(ui_data["siri_shortcut_download_path"], "/plugins/collie-shortcuts/shortcut/collie-siri.shortcut")
        self.assertTrue(ui_data["siri_shortcut_available"])
        self.assertEqual(ui_data["siri_shortcut_size"], expected_size)
        self.assertEqual(ui_data["siri_shortcut_sha256"], expected_sha256)

        for route in ("/shortcut/collie-siri.shortcut", "/api/shortcut/download-siri"):
            conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
            try:
                conn.request("GET", route, headers={"Host": f"127.0.0.1:{self.port}"})
                resp = conn.getresponse()
                body = resp.read()
                self.assertEqual(resp.status, 200, f"Failed for {route}")
                self.assertEqual(len(body), expected_size)
                self.assertEqual(hashlib.sha256(body).hexdigest(), expected_sha256)
                self.assertEqual(resp.getheader("X-Shortcut-SHA256"), expected_sha256)
            finally:
                conn.close()

        # Siri POST /api/send with wait=true returns Markdown-stripped display_reply for Speak Text
        self.fake_hub.reply_result = ("### 今日安排\n- **09:30** 站会\n- 查看 [文档](https://example.com)", "e202", False)
        st_send, send_data, _ = self._req(
            "POST",
            "/api/send",
            body=json.dumps({"text": "今天有什么安排", "wait": "true", "source": "siri"}).encode("utf-8"),
            headers={"Content-Type": "application/json", "X-Shortcuts-Token": self.token},
        )
        self.assertEqual(st_send, 200)
        self.assertTrue(send_data["ok"])
        self.assertTrue(send_data["replied"])
        self.assertIn("今日安排", send_data["display_reply"])
        self.assertIn("09:30", send_data["display_reply"])
        self.assertNotIn("**", send_data["display_reply"])
        self.assertNotIn("###", send_data["display_reply"])

        # UI exposes Siri card and has removed the old 3-step manual tutorial
        index_html = (server.STATIC_DIR / "index.html").read_text(encoding="utf-8")
        app_js = (server.STATIC_DIR / "app.js").read_text(encoding="utf-8")
        self.assertIn("btn-oneclick-install-siri", index_html)
        self.assertIn("问 Collie（Siri 语音）", index_html)
        self.assertNotIn("wizard-url", index_html)
        self.assertIn("collie-siri.shortcut", app_js)
        self.assertIn("siri_shortcut_available", app_js)


if __name__ == "__main__":
    unittest.main()

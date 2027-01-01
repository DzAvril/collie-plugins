"""Unit tests for miservice_lite.py and transport.py (mock Xiaomi Cloud HTTP)."""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import threading
import unittest
from urllib import parse

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from miservice_lite import (
    HttpResponse,
    MiAccountLite,
    MiAuthError,
    MiIOLite,
    MiNALite,
    SyncHttpSession,
    _validate_mi_auth_url,
)
import service
from transport import MiCloudTransport


class FakeHttpSession:
    def __init__(self, routes) -> None:
        self._routes = routes
        self.calls: list[tuple[str, str, dict | None]] = []

    def clear_cookies(self) -> None:
        pass

    def request(self, method: str, url: str, *, data=None, headers=None, cookies=None, timeout=None) -> HttpResponse:
        self.calls.append((method, url, cookies))
        return self._routes(method, url, data, headers, cookies)


class TestMiServiceAndTransport(unittest.TestCase):
    def test_otp_login_saves_0600_session_without_password(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            collie_dir = Path(tmp) / ".collie"
            otp_verified = {"done": False}

            def handler(method, url, data, headers, cookies):
                if "serviceLogin?sid=micoapi" in url:
                    if not otp_verified["done"]:
                        return HttpResponse(
                            200,
                            b'&&&START&&&{"code":70016,"qs":"q","sid":"micoapi","_sign":"s","callback":"cb"}',
                            {},
                            url,
                        )
                    return HttpResponse(
                        200,
                        b'&&&START&&&{"code":0,"userId":"12345678","passToken":"SECRET_PASS_TOKEN","location":"https://sts.mi.com/auth?a=1","nonce":99,"ssecurity":"c2VjcmV0"}',
                        {},
                        url,
                    )
                if "serviceLogin?sid=xiaomiio" in url:
                    return HttpResponse(
                        200,
                        b'&&&START&&&{"code":0,"userId":"12345678","passToken":"SECRET_PASS_TOKEN","location":"https://sts.mi.com/io?a=1","nonce":100,"ssecurity":"aW9zZWM="}',
                        {},
                        url,
                    )
                if "serviceLoginAuth2" in url:
                    return HttpResponse(
                        200,
                        b'&&&START&&&{"code":0,"notificationUrl":"https://account.xiaomi.com/fe/service/identity/authStart?context=ctx1&sid=micoapi"}',
                        {},
                        url,
                    )
                if "identity/authStart" in url:
                    return HttpResponse(200, b"ok", {}, url)
                if "identity/list" in url:
                    return HttpResponse(200, b'&&&START&&&{"flag":4}', {}, url)
                if "identity/auth/verifyPhone" in url and method == "GET":
                    return HttpResponse(200, b'&&&START&&&{"code":0,"maskedPhone":"138****8888"}', {}, url)
                if "identity/auth/sendPhoneTicket" in url:
                    return HttpResponse(200, b'&&&START&&&{"code":0}', {}, url)
                if "identity/auth/verifyPhone" in url and method == "POST":
                    otp_verified["done"] = True
                    return HttpResponse(200, b'&&&START&&&{"code":0,"location":"https://account.xiaomi.com/pass/finish"}', {}, url)
                if "/pass/finish" in url:
                    return HttpResponse(200, b"ok", {}, url)
                if "sts.mi.com/auth" in url:
                    return HttpResponse(200, b"ok", {"serviceToken": "MICO_SVC_TOKEN"}, url)
                if "sts.mi.com/io" in url:
                    return HttpResponse(200, b"ok", {"serviceToken": "MIIO_SVC_TOKEN"}, url)
                return HttpResponse(404, b"{}", {}, url)

            fake_http = FakeHttpSession(handler)
            acc = MiAccountLite(
                token_loader=lambda: service.load_session(collie_dir),
                token_saver=lambda d: service.save_session(collie_dir, d),
                http_session=fake_http,
            )

            res1 = acc.start_login("13800138000", "MySuperSecretPassword!")
            self.assertEqual(res1["status"], "otp_required")
            self.assertEqual(res1["method"], "sms")
            self.assertFalse(acc.is_logged_in)
            self.assertTrue(acc.public_status()["otp_pending"])

            res2 = acc.submit_otp("654321")
            self.assertEqual(res2["status"], "logged_in")
            self.assertTrue(acc.is_logged_in)

            # Verify 0600 file and zero plaintext password
            sess_file = service.session_path(collie_dir)
            self.assertTrue(sess_file.is_file())
            self.assertEqual(stat.S_IMODE(sess_file.stat().st_mode), 0o600)
            raw_text = sess_file.read_text(encoding="utf-8")
            self.assertNotIn("MySuperSecretPassword!", raw_text)
            self.assertIn("SECRET_PASS_TOKEN", raw_text)

            # Public status must NEVER leak passToken or serviceToken
            pub = json.dumps(acc.public_status(), ensure_ascii=False)
            self.assertNotIn("SECRET_PASS_TOKEN", pub)
            self.assertNotIn("MICO_SVC_TOKEN", pub)
            self.assertIn("12****78", pub)

    def test_transport_lists_pro_and_gen2_and_probes_tts_fallback(self) -> None:
        ubus_calls: list[dict] = []
        miot_calls: list[dict] = []

        def handler(method, url, data, headers, cookies):
            if "/admin/v2/device_list" in url:
                payload = {
                    "code": 0,
                    "data": [
                        {
                            "deviceID": "dev-pro-1",
                            "miotDID": "1001",
                            "alias": "客厅小爱 Pro",
                            "hardware": "LX06",
                            "presence": "online",
                        },
                        {
                            "deviceID": "dev-gen2-2",
                            "miotDID": "1002",
                            "alias": "卧室小爱二代",
                            "hardware": "L15A",
                            "presence": "online",
                        },
                    ],
                }
                return HttpResponse(200, json.dumps(payload).encode("utf-8"), {}, url)
            if "/homeroom/gethome" in url:
                payload = {
                    "code": 0,
                    "result": {
                        "homelist": [
                            {
                                "id": "h1",
                                "name": "家",
                                "roomlist": [
                                    {"id": "r1", "name": "客厅", "dids": ["1001"]},
                                    {"id": "r2", "name": "卧室", "dids": ["1002"]},
                                ],
                            }
                        ]
                    },
                }
                return HttpResponse(200, json.dumps(payload).encode("utf-8"), {}, url)
            if "/remote/ubus" in url:
                ubus_calls.append(dict(data or {}))
                # Simulate MiNA TTS working for LX06 but failing for L15A (triggering MIoT [7,3] fallback)
                if data and data.get("deviceId") == "dev-gen2-2" and data.get("method") == "text_to_speech":
                    return HttpResponse(200, b'{"code": -1, "message": "failed"}', {}, url)
                return HttpResponse(200, b'{"code": 0, "data": {"code": 0}}', {}, url)
            if "/miotspec/action" in url:
                parsed = json.loads(data["data"])
                miot_calls.append(parsed["params"])
                return HttpResponse(200, b'{"code": 0, "result": {"code": 0}}', {}, url)
            return HttpResponse(404, b"{}", {}, url)

        fake_http = FakeHttpSession(handler)
        saved_token = {
            "userId": "12345678",
            "deviceId": "DEV1234567890123",
            "passToken": "PT",
            "micoapi": ["c2Vj", "MICO_T"],
            "xiaomiio": ["c2VjcmV0MTIzNDU2Nzg=", "MIIO_T"],
        }
        acc = MiAccountLite(
            token_loader=lambda: dict(saved_token),
            token_saver=lambda d: None,
            http_session=fake_http,
        )
        transport = MiCloudTransport(acc, MiNALite(acc), MiIOLite(acc))
        devices = transport.list_devices()
        self.assertEqual(len(devices), 2)
        self.assertEqual(devices[0].hardware, "LX06")
        self.assertEqual(devices[0].room, "客厅")
        self.assertEqual(devices[0].model_label, "小爱音箱 Pro")
        self.assertEqual(devices[1].hardware, "L15A")
        self.assertEqual(devices[1].room, "卧室")
        self.assertEqual(devices[1].model_label, "小米 AI 音箱（第二代）")

        # Probe LX06 -> MiNA succeeds
        ok0, ch0 = transport.probe_and_speak(devices[0], "测试 Pro")
        self.assertTrue(ok0)
        self.assertEqual(ch0, "mina")

        # Probe L15A -> MiNA fails, automatically falls back to MIoT [7,3]
        ok1, ch1 = transport.probe_and_speak(devices[1], "测试二代")
        self.assertTrue(ok1)
        self.assertEqual(ch1, "miot")
        self.assertEqual(len(miot_calls), 1)
        self.assertEqual(miot_calls[0]["did"], "1002")
        self.assertEqual((miot_calls[0]["siid"], miot_calls[0]["aiid"]), (7, 3))

        # Suppress native reply preempts TTS with ultra-short cue ('嗯') + player_stop
        self.assertTrue(transport.suppress_native_reply(devices[0], preferred_tts="mina"))
        methods = [c.get("method") for c in ubus_calls]
        self.assertIn("text_to_speech", methods)
        self.assertIn("player_play_operation", methods)

        # Native MIoT Execute Text Directive: LX06 -> (5, 5) silent=True; L15A -> (7, 4) silent=False
        miot_calls.clear()
        self.assertTrue(transport.supports_command(devices[0]))
        self.assertTrue(transport.supports_command(devices[1]))
        self.assertTrue(transport.execute_command(devices[0], "打开客厅灯", silent=True))
        self.assertTrue(transport.execute_command(devices[1], "查询室内温度", silent=False))
        self.assertEqual(len(miot_calls), 2)
        self.assertEqual((miot_calls[0]["did"], miot_calls[0]["siid"], miot_calls[0]["aiid"]), ("1001", 5, 5))
        self.assertEqual(miot_calls[0]["in"], ["打开客厅灯", True])
        self.assertEqual((miot_calls[1]["did"], miot_calls[1]["siid"], miot_calls[1]["aiid"]), ("1002", 7, 4))
        self.assertEqual(miot_calls[1]["in"], ["查询室内温度", False])

    def test_sync_http_session_forwards_cookies_across_302_hops_and_ignores_expired(self) -> None:
        """Regression test: real urllib 302 chain must forward intermediate Set-Cookie and ignore Max-Age=0 deletions."""
        seen_hop2_cookies: list[str] = []
        seen_final_cookies: list[str] = []

        class RedirectHandler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                pass

            def do_GET(self):
                cookie_hdr = self.headers.get("Cookie") or ""
                parsed = parse.urlsplit(self.path)
                if parsed.path == "/identity/result/check":
                    # Hop 1 sets identity_session and redirects to Hop 2
                    self.send_response(302)
                    self.send_header("Set-Cookie", "identity_session=ID_SESS_OK; Path=/")
                    self.send_header("Location", "/pass/serviceLoginAuth2/end")
                    self.end_headers()
                elif parsed.path == "/pass/serviceLoginAuth2/end":
                    seen_hop2_cookies.append(cookie_hdr)
                    if "identity_session=ID_SESS_OK" not in cookie_hdr:
                        self.send_response(401)
                        self.end_headers()
                        return
                    # Hop 2 sets passToken + userId, AND also sends a Max-Age=0 deletion for a stale cookie
                    self.send_response(302)
                    self.send_header("Set-Cookie", "passToken=REAL_PASS_TOKEN; Path=/pass")
                    self.send_header("Set-Cookie", "userId=88776655; Path=/")
                    self.send_header("Set-Cookie", "passToken=EXPIRED; Max-Age=0; Path=/old")
                    self.send_header("Location", "/fe/service/verifyPhone?confirmUrl=/pass/confirmDone")
                    self.end_headers()
                elif parsed.path == "/fe/service/verifyPhone":
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b"confirm page")
                elif parsed.path == "/pass/confirmDone":
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b"done")
                elif parsed.path == "/pass/serviceLogin":
                    seen_final_cookies.append(cookie_hdr)
                    ok = "passToken=REAL_PASS_TOKEN" in cookie_hdr and "userId=88776655" in cookie_hdr
                    body = json.dumps({"code": 0 if ok else 70016}).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b"&&&START&&&" + body)
                else:
                    self.send_response(404)
                    self.end_headers()

        httpd = ThreadingHTTPServer(("127.0.0.1", 0), RedirectHandler)
        port = httpd.server_address[1]
        t = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        t.start()
        try:
            sess = SyncHttpSession(timeout=5.0)
            r1 = sess.request(
                "GET",
                f"http://127.0.0.1:{port}/identity/result/check",
                cookies={"deviceId": "DEV_TEST_123"},
            )
            self.assertEqual(r1.status, 200)
            self.assertIn("confirmUrl=", r1.url)
            self.assertEqual(len(seen_hop2_cookies), 1)
            self.assertIn("identity_session=ID_SESS_OK", seen_hop2_cookies[0])
            self.assertEqual(sess.get_cookie("passToken"), "REAL_PASS_TOKEN")
            self.assertEqual(sess.get_cookie("userId"), "88776655")

            # Follow confirmUrl then re-run serviceLogin
            confirm_url = parse.parse_qs(parse.urlparse(r1.url).query)["confirmUrl"][0]
            sess.request("GET", f"http://127.0.0.1:{port}{confirm_url}", cookies={"deviceId": "DEV_TEST_123"})

            r2 = sess.request(
                "GET",
                f"http://127.0.0.1:{port}/pass/serviceLogin?sid=micoapi&_json=true",
                cookies={"sdkVersion": "3.9", "deviceId": "DEV_TEST_123"},
            )
            self.assertEqual(r2.json().get("code"), 0)
            self.assertIn("passToken=REAL_PASS_TOKEN", seen_final_cookies[0])
        finally:
            httpd.shutdown()
            httpd.server_close()
            t.join(timeout=2.0)

    def test_validate_mi_auth_url_restricts_scheme_and_host(self) -> None:
        self.assertEqual(
            _validate_mi_auth_url("https://account.xiaomi.com/pass/finish?a=1"),
            "https://account.xiaomi.com/pass/finish?a=1",
        )
        self.assertEqual(
            _validate_mi_auth_url("https://sts.mi.com/auth"),
            "https://sts.mi.com/auth",
        )
        self.assertEqual(
            _validate_mi_auth_url("/pass/finish"),
            "https://account.xiaomi.com/pass/finish",
        )
        for bad in (
            "",
            "http://account.xiaomi.com/pass/finish",
            "https://evil.example.com/pass/finish",
            "https://xiaomi.com.evil.example/auth",
            "https://notmi.com/auth",
            "https://user:pass@account.xiaomi.com/auth",
            "file:///etc/passwd",
        ):
            with self.assertRaises(MiAuthError, msg=f"should reject {bad!r}"):
                _validate_mi_auth_url(bad)

        # Untrusted notificationUrl during login must be rejected before any HTTP request to it
        called_urls: list[str] = []

        def bad_ntf_handler(method, url, data, headers, cookies):
            called_urls.append(url)
            if "serviceLogin?sid=micoapi" in url:
                return HttpResponse(
                    200,
                    b'&&&START&&&{"code":70016,"qs":"q","sid":"micoapi","_sign":"s","callback":"cb"}',
                    {},
                    url,
                )
            if "serviceLoginAuth2" in url:
                return HttpResponse(
                    200,
                    b'&&&START&&&{"code":0,"notificationUrl":"https://evil.example.com/phish"}',
                    {},
                    url,
                )
            return HttpResponse(404, b"{}", {}, url)

        acc = MiAccountLite(
            token_loader=lambda: None,
            token_saver=lambda d: None,
            http_session=FakeHttpSession(bad_ntf_handler),
        )
        with self.assertRaises(MiAuthError):
            acc.start_login("13800138000", "pwd")
        self.assertFalse(any("evil.example.com" in u for u in called_urls))

    def test_email_otp_sends_email_ticket_and_urlencodes_identity_list(self) -> None:
        list_urls: list[str] = []
        sent_email_ticket = {"called": False}

        def handler(method, url, data, headers, cookies):
            if "serviceLogin?sid=micoapi" in url:
                return HttpResponse(
                    200,
                    b'&&&START&&&{"code":70016,"qs":"q","sid":"micoapi","_sign":"s","callback":"cb"}',
                    {},
                    url,
                )
            if "serviceLoginAuth2" in url:
                return HttpResponse(
                    200,
                    b'&&&START&&&{"code":0,"notificationUrl":"https://account.xiaomi.com/fe/service/identity/authStart?context=a%2Bb%3Dc%26injected%3D1&sid=micoapi"}',
                    {},
                    url,
                )
            if "identity/authStart" in url:
                return HttpResponse(200, b"ok", {}, url)
            if "identity/list" in url:
                list_urls.append(url)
                return HttpResponse(200, b'&&&START&&&{"flag":8}', {}, url)
            if "identity/auth/verifyEmail" in url and method == "GET":
                return HttpResponse(200, b'&&&START&&&{"code":0,"maskedEmail":"te***@example.com"}', {}, url)
            if "identity/auth/sendEmailTicket" in url and method == "POST":
                sent_email_ticket["called"] = True
                return HttpResponse(200, b'&&&START&&&{"code":0}', {}, url)
            return HttpResponse(404, b"{}", {}, url)

        acc = MiAccountLite(
            token_loader=lambda: None,
            token_saver=lambda d: None,
            http_session=FakeHttpSession(handler),
        )
        res = acc.start_login("user@example.com", "pwd")
        self.assertEqual(res["status"], "otp_required")
        self.assertEqual(res["method"], "email")
        self.assertEqual(res["hint"], "te***@example.com")
        self.assertTrue(sent_email_ticket["called"])
        self.assertEqual(len(list_urls), 1)
        qs = parse.parse_qs(parse.urlsplit(list_urls[0]).query)
        self.assertEqual(qs.get("context"), ["a+b=c&injected=1"])
        self.assertNotIn("injected", qs)


if __name__ == "__main__":
    unittest.main()

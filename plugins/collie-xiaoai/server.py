"""Loopback HTTP server for collie-xiaoai (zero third-party dependencies).

Routes:
  - GET  /health?challenge=...          : HMAC proof for status.py
  - GET  /api/health                    : Public health check (no secrets)
  - GET  /, /style.css, /app.js         : Sidebar Web UI (Collie Hub proxy only)
  - GET  /api/ui/state                  : Sidebar UI state (Collie Hub proxy only; zero tokens/passwords)
  - POST /api/ui/login                  : Start Xiaomi login (proxy + same-origin + CSRF header)
  - POST /api/ui/otp                    : Submit SMS/email OTP code (proxy + same-origin + CSRF header)
  - POST /api/ui/logout                 : Logout & delete 0600 session file (proxy + same-origin + CSRF header)
  - POST /api/ui/speakers/refresh       : Refresh speaker list from Xiaomi Cloud
  - POST /api/ui/speakers/update        : Update speaker enabled/mode setting
  - POST /api/ui/speakers/test          : One-click test speech on a speaker
  - POST /api/ui/settings               : Update prefixes, DND, long-task settings
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime, timezone
import hashlib
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sys
import time
from urllib.parse import parse_qs, urlsplit

from bridge import XiaoAiBridge
from hub_client import CollieHubClient
from mihome import MiHomeManager
from miservice_lite import MiAccountLite, MiAuthError, MiError, MiIOLite
import proxy_guard
import service
from transport import MiCloudTransport, SpeakerTransport

STATIC_DIR = Path(__file__).resolve().with_name("static")
PREFIX = "/plugins/collie-xiaoai"
CSRF_HEADER = "X-Collie-Plugin"
CSRF_VALUE = "collie-xiaoai"

STATIC_ASSETS: dict[str, tuple[str, str]] = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
}


def _now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().strftime("%Y-%m-%d %H:%M:%S")


def _allowed_hosts(host: str | None, x_forwarded_host: str | None) -> set[str]:
    allowed: set[str] = set()
    if host:
        allowed.add(host.strip().lower())
    if x_forwarded_host:
        for item in x_forwarded_host.split(","):
            cand = item.strip().lower()
            if cand and " " not in cand and "/" not in cand:
                allowed.add(cand)
    return allowed


def _is_same_origin(headers) -> bool:
    allowed = _allowed_hosts(headers.get("Host"), headers.get("X-Forwarded-Host"))
    if not allowed:
        return False
    origin = (headers.get("Origin") or "").strip()
    if origin:
        if origin.lower() == "null":
            return False
        parts = urlsplit(origin)
        if parts.scheme.lower() not in ("http", "https") or not parts.netloc:
            return False
        return parts.netloc.lower() in allowed
    referer = (headers.get("Referer") or "").strip()
    if referer:
        parts = urlsplit(referer)
        if parts.scheme.lower() not in ("http", "https") or not parts.netloc:
            return False
        return parts.netloc.lower() in allowed
    return False


class XiaoAiHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        server_address: tuple[str, int],
        *,
        collie_dir: Path,
        instance_id: str,
        hub_client: CollieHubClient | None = None,
        account: MiAccountLite | None = None,
        transport: SpeakerTransport | None = None,
        bridge: XiaoAiBridge | None = None,
        mihome: MiHomeManager | None = None,
        proxy_verifier: Callable | None = None,
        start_bridge: bool = True,
    ) -> None:
        super().__init__(server_address, XiaoAiHandler)
        self.collie_dir = collie_dir.resolve()
        self.instance_id = instance_id
        self.started_at = time.time()
        self.hub_client = hub_client or CollieHubClient(self.collie_dir)
        self.account = account or MiAccountLite(
            token_loader=lambda: service.load_session(self.collie_dir),
            token_saver=lambda data: service.save_session(self.collie_dir, data),
        )
        self.transport = transport or MiCloudTransport(self.account)
        self.bridge = bridge or XiaoAiBridge(
            collie_dir=self.collie_dir,
            account=self.account,
            transport=self.transport,
            hub_client=self.hub_client,
        )
        miio_client = getattr(self.transport, "miio", None) or MiIOLite(self.account)
        self.mihome = mihome or MiHomeManager(account=self.account, miio=miio_client, bridge=self.bridge)
        self.proxy_verifier = proxy_verifier or (lambda conn: proxy_guard.is_collie_proxy(conn, self.collie_dir))
        if start_bridge:
            self.bridge.start()

    def current_config(self) -> dict:
        return service.load_config(self.collie_dir)

    def server_close(self) -> None:
        try:
            self.bridge.stop()
        finally:
            super().server_close()


class XiaoAiHandler(BaseHTTPRequestHandler):
    server_version = "collie-xiaoai"
    sys_version = ""
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args) -> None:
        path_only = urlsplit(self.path).path
        try:
            sys.stderr.write(f"[{_now_iso()}] {self.command} {path_only}\n")
        except Exception:
            pass

    def _normalized_path(self) -> tuple[str, str]:
        parsed = urlsplit(self.path)
        path = parsed.path or "/"
        if path == PREFIX:
            path = "/"
        elif path.startswith(PREFIX + "/"):
            path = path[len(PREFIX) :]
        return path, parsed.query

    def _send_bytes(
        self,
        status: int,
        body: bytes,
        content_type: str,
        *,
        is_html: bool = False,
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "same-origin")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        self.send_header("Cache-Control", "no-store")
        if is_html:
            self.send_header(
                "Content-Security-Policy",
                "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; "
                "img-src 'self' data:; base-uri 'none'; form-action 'none'; "
                "frame-ancestors 'self'; object-src 'none'",
            )
        if status >= 400:
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _send_json(self, status: int, payload: dict) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self._send_bytes(status, raw, "application/json; charset=utf-8")

    def _read_json_body(self, max_bytes: int = 16 * 1024) -> dict | None:
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            return {}
        try:
            length = int(raw_len.strip())
        except ValueError:
            self._send_json(400, {"ok": False, "error": "请求头格式无效"})
            return None
        if length < 0 or length > max_bytes:
            self._send_json(413 if length > max_bytes else 400, {"ok": False, "error": "请求体大小无效"})
            return None
        raw = self.rfile.read(length) if length > 0 else b""
        if not raw:
            return {}
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            self._send_json(400, {"ok": False, "error": "请求体必须是有效的 JSON"})
            return None
        if not isinstance(parsed, dict):
            self._send_json(400, {"ok": False, "error": "请求体必须是 JSON 对象"})
            return None
        return parsed

    def _is_local_cli_authorized(self) -> bool:
        """Allow local CLI calls authenticated with the 0600 runtime.json instance_id."""
        auth = (self.headers.get("Authorization") or "").strip()
        if not auth.startswith("Bearer "):
            return False
        token = auth[7:].strip()
        return bool(token) and hmac.compare_digest(token, self.server.instance_id)

    def _require_proxy(self) -> bool:
        if self._is_local_cli_authorized():
            return True
        if not self.server.proxy_verifier(self.connection):
            self._send_json(403, {"ok": False, "error": "仅允许通过 Collie 网页入口访问"})
            return False
        return True

    def _require_ui_post(self) -> bool:
        if self._is_local_cli_authorized():
            return True
        if not self._require_proxy():
            return False
        if not _is_same_origin(self.headers):
            self._send_json(403, {"ok": False, "error": "来源校验未通过"})
            return False
        if (self.headers.get(CSRF_HEADER) or "").strip() != CSRF_VALUE:
            self._send_json(403, {"ok": False, "error": "缺少安全校验请求头"})
            return False
        return True

    def do_HEAD(self) -> None:
        self.do_GET()

    def do_GET(self) -> None:
        path, query = self._normalized_path()
        if path == "/health":
            self._handle_hmac_health(query)
            return
        if path == "/api/health":
            self._handle_public_health()
            return
        if path in STATIC_ASSETS:
            if not self._require_proxy():
                return
            filename, content_type = STATIC_ASSETS[path]
            file_path = STATIC_DIR / filename
            if not file_path.is_file():
                self._send_json(404, {"ok": False, "error": "页面资源不存在"})
                return
            self._send_bytes(200, file_path.read_bytes(), content_type, is_html=(filename == "index.html"))
            return
        if path == "/api/ui/state":
            if not self._require_proxy():
                return
            self._handle_ui_state()
            return
        if path == "/api/home/devices":
            if not self._require_proxy():
                return
            self._handle_home_devices(query)
            return
        self._send_json(404, {"ok": False, "error": "未找到对应接口"})

    def do_POST(self) -> None:
        path, _ = self._normalized_path()
        routes = {
            "/api/ui/login": self._handle_ui_login,
            "/api/ui/otp": self._handle_ui_otp,
            "/api/ui/logout": self._handle_ui_logout,
            "/api/ui/speakers/refresh": self._handle_speakers_refresh,
            "/api/ui/speakers/update": self._handle_speakers_update,
            "/api/ui/speakers/test": self._handle_speakers_test,
            "/api/speakers/speak": self._handle_speakers_speak,
            "/api/ui/speakers/speak": self._handle_speakers_speak,
            "/api/speakers/command": self._handle_speakers_command,
            "/api/ui/speakers/command": self._handle_speakers_command,
            "/api/home/control": self._handle_home_control,
            "/api/ui/settings": self._handle_ui_settings,
        }
        handler = routes.get(path)
        if handler is None:
            self._send_json(404, {"ok": False, "error": "未找到对应接口"})
            return
        if not self._require_ui_post():
            return
        handler()

    def _handle_hmac_health(self, query: str) -> None:
        params = parse_qs(query, keep_blank_values=False)
        challenge = (params.get("challenge") or [""])[0].strip()
        if not challenge or len(challenge) > 64:
            self._send_json(400, {"ok": False})
            return
        proof = hmac.new(
            self.server.instance_id.encode("ascii"),
            challenge.encode("ascii"),
            hashlib.sha256,
        ).hexdigest()
        self._send_json(200, {"ok": True, "proof": proof})

    def _handle_public_health(self) -> None:
        try:
            config = self.server.current_config()
            enabled_count = self.server.bridge.enabled_speaker_count(config)
        except service.ServiceError:
            enabled_count = 0
        self._send_json(
            200,
            {
                "ok": True,
                "plugin": service.PLUGIN,
                "version": service.VERSION,
                "uptime_sec": max(0, int(time.time() - self.server.started_at)),
                "hub_connected": self.server.hub_client.check_health(),
                "logged_in": self.server.account.is_logged_in,
                "enabled_speakers": enabled_count,
            },
        )

    def _build_ui_state(self) -> dict:
        config = self.server.current_config()
        account_info = self.server.account.public_status()
        speakers = self.server.bridge.speakers_view(config)
        return {
            "ok": True,
            "version": service.VERSION,
            "hub_connected": self.server.hub_client.check_health(),
            "account": account_info,
            "speakers": speakers,
            "settings": {
                "prefixes": list(config.get("prefixes") or []),
                "dnd_enabled": bool(config.get("dnd_enabled", True)),
                "dnd_start": str(config.get("dnd_start") or "23:00"),
                "dnd_end": str(config.get("dnd_end") or "07:30"),
                "poll_interval_ms": int(config.get("poll_interval_ms") or 1200),
                "long_task_ack_sec": int(config.get("long_task_ack_sec") or 9),
                "max_speak_chars": int(config.get("max_speak_chars") or 250),
                "default_topic": str(config.get("default_topic") or ""),
            },
            "recent": self.server.bridge.recent_logs(),
        }

    def _handle_ui_state(self) -> None:
        try:
            self._send_json(200, self._build_ui_state())
        except service.ServiceError as exc:
            self._send_json(500, {"ok": False, "error": str(exc)})

    def _handle_ui_login(self) -> None:
        data = self._read_json_body()
        if data is None:
            return
        username = str(data.get("username") or "").strip()
        password = str(data.get("password") or "")
        try:
            result = self.server.account.start_login(username, password)
        except MiAuthError as exc:
            self._send_json(400, {"ok": False, "error": str(exc)})
            return
        except MiError as exc:
            self._send_json(502, {"ok": False, "error": str(exc)})
            return

        if result.get("status") == "logged_in":
            try:
                self.server.bridge.refresh_devices()
            except MiError:
                pass
        state = self._build_ui_state()
        state["login_result"] = result
        self._send_json(200, state)

    def _handle_ui_otp(self) -> None:
        data = self._read_json_body()
        if data is None:
            return
        code = str(data.get("code") or "").strip()
        try:
            result = self.server.account.submit_otp(code)
        except MiAuthError as exc:
            self._send_json(400, {"ok": False, "error": str(exc)})
            return
        except MiError as exc:
            self._send_json(502, {"ok": False, "error": str(exc)})
            return

        try:
            self.server.bridge.refresh_devices()
        except MiError:
            pass
        state = self._build_ui_state()
        state["login_result"] = result
        self._send_json(200, state)

    def _handle_ui_logout(self) -> None:
        self.server.account.logout()
        self.server.bridge.clear_devices()
        self.server.mihome.clear_cache()
        state = self._build_ui_state()
        state["message"] = "已退出小米账号并清除本机登录凭证"
        self._send_json(200, state)

    def _handle_speakers_refresh(self) -> None:
        if not self.server.account.is_logged_in:
            self._send_json(400, {"ok": False, "error": "请先登录小米账号"})
            return
        try:
            devices = self.server.bridge.refresh_devices()
        except MiAuthError as exc:
            self._send_json(401, {"ok": False, "error": str(exc)})
            return
        except MiError as exc:
            self._send_json(502, {"ok": False, "error": str(exc)})
            return
        state = self._build_ui_state()
        state["message"] = f"已刷新，共发现 {len(devices)} 台小爱音箱"
        self._send_json(200, state)

    def _handle_speakers_update(self) -> None:
        data = self._read_json_body()
        if data is None:
            return
        dev_id = str(data.get("id") or "").strip()
        if not dev_id:
            self._send_json(400, {"ok": False, "error": "缺少音箱标识"})
            return
        try:
            dev = self.server.bridge.get_device(dev_id)
            transition = {"was_enabled": False, "now_enabled": False}

            def _mutate_speaker(cfg: dict) -> dict:
                speakers = dict(cfg.get("speakers") or {})
                cur = dict(
                    speakers.get(dev_id)
                    or {
                        "enabled": False,
                        "mode": "prefix",
                        "tts_mode": "auto",
                        "alias": dev.name if dev else "",
                    }
                )
                transition["was_enabled"] = bool(cur.get("enabled", False))
                if "enabled" in data:
                    cur["enabled"] = bool(data["enabled"])
                if "mode" in data:
                    cur["mode"] = str(data["mode"]).strip().lower()
                if dev is not None:
                    cur["alias"] = dev.name
                transition["now_enabled"] = bool(cur.get("enabled", False))
                speakers[dev_id] = cur
                return cfg | {"speakers": speakers}

            service.update_config_atomic(self.server.collie_dir, _mutate_speaker)
            if not transition["was_enabled"] and transition["now_enabled"]:
                # Ensure newly enabled speaker skips historical conversations
                self.server.bridge.reset_speaker_cursor(dev_id)
        except service.ServiceError as exc:
            self._send_json(400, {"ok": False, "error": str(exc)})
            return
        state = self._build_ui_state()
        state["message"] = "音箱设置已保存"
        self._send_json(200, state)

    def _handle_speakers_test(self) -> None:
        if not self.server.account.is_logged_in:
            self._send_json(400, {"ok": False, "error": "请先登录小米账号"})
            return
        data = self._read_json_body()
        if data is None:
            return
        dev_id = str(data.get("id") or "").strip()
        if not dev_id:
            self._send_json(400, {"ok": False, "error": "缺少音箱标识"})
            return
        ok, msg = self.server.bridge.test_speaker(dev_id)
        state = self._build_ui_state()
        state["ok"] = ok
        state["message"] = msg
        self._send_json(200 if ok else 502, state)

    def _handle_speakers_speak(self) -> None:
        if not self.server.account.is_logged_in:
            self._send_json(400, {"ok": False, "error": "请先登录小米账号"})
            return
        data = self._read_json_body()
        if data is None:
            return
        target_id = str(data.get("id") or data.get("device_id") or "").strip()
        text = str(data.get("text") or "").strip()
        ok, http_status, msg, spoken_to = self.server.bridge.speak_manual(target_id, text)
        if not ok and http_status in (400, 404):
            self._send_json(http_status, {"ok": False, "error": msg})
            return
        state = self._build_ui_state()
        state["ok"] = ok
        state["message"] = msg
        state["spoken_to"] = spoken_to
        if not ok:
            state["error"] = msg
        self._send_json(http_status, state)

    def _handle_speakers_command(self) -> None:
        if not self.server.account.is_logged_in:
            self._send_json(400, {"ok": False, "error": "请先登录小米账号"})
            return
        data = self._read_json_body()
        if data is None:
            return
        target_id = str(data.get("device_id") or data.get("id") or "").strip()
        text = str(data.get("text") or "").strip()
        silent = bool(data.get("silent", True))
        ok, http_status, msg, speaker_name = self.server.bridge.execute_command(target_id, text, silent=silent)
        if not ok and http_status in (400, 404):
            self._send_json(http_status, {"ok": False, "error": msg})
            return
        state = self._build_ui_state()
        state["ok"] = ok
        state["message"] = msg
        state["speaker"] = speaker_name
        state["silent"] = silent
        if not ok:
            state["error"] = msg
        self._send_json(http_status, state)

    def _handle_home_devices(self, query: str) -> None:
        params = parse_qs(query, keep_blank_values=False)
        home_id = (params.get("home_id") or [""])[0].strip()
        include_offline = (params.get("include_offline") or ["0"])[0].strip().lower() in ("1", "true", "yes")
        refresh = (params.get("refresh") or ["0"])[0].strip().lower() in ("1", "true", "yes")
        try:
            payload = self.server.mihome.list_home_devices(
                home_id=home_id,
                include_offline=include_offline,
                refresh=refresh,
            )
        except MiAuthError as exc:
            self._send_json(401, {"ok": False, "error": str(exc)})
            return
        except MiError as exc:
            self._send_json(502, {"ok": False, "error": str(exc)})
            return
        self._send_json(200, payload)

    def _handle_home_control(self) -> None:
        if not self.server.account.is_logged_in:
            self._send_json(400, {"ok": False, "error": "请先登录小米账号"})
            return
        data = self._read_json_body()
        if data is None:
            return
        dev_id = str(data.get("id") or data.get("device_id") or "").strip()
        action = str(data.get("action") or "").strip()
        value = data.get("value")
        ok, http_status, msg, card = self.server.mihome.control_device(dev_id, action, value)
        if not ok and http_status in (400, 404):
            self._send_json(http_status, {"ok": False, "error": msg})
            return
        resp: dict = {
            "ok": ok,
            "message": msg,
            "device": card,
            "recent": self.server.bridge.recent_logs(),
        }
        if not ok:
            resp["error"] = msg
        self._send_json(http_status, resp)

    def _handle_ui_settings(self) -> None:
        data = self._read_json_body()
        if data is None:
            return
        allowed_keys = {
            "prefixes",
            "dnd_enabled",
            "dnd_start",
            "dnd_end",
            "poll_interval_ms",
            "long_task_ack_sec",
            "max_speak_chars",
            "default_topic",
        }
        patch = {k: v for k, v in data.items() if k in allowed_keys}
        try:
            service.update_config(self.server.collie_dir, patch)
        except service.ServiceError as exc:
            self._send_json(400, {"ok": False, "error": str(exc)})
            return
        state = self._build_ui_state()
        state["message"] = "设置已保存"
        self._send_json(200, state)


def serve(collie_dir: Path, config: dict, instance_id: str, on_ready: Callable[[int], None]) -> None:
    host = str(config.get("host") or "127.0.0.1")
    port = int(config.get("port") or 0)
    httpd = XiaoAiHTTPServer((host, port), collie_dir=collie_dir, instance_id=instance_id)
    try:
        bound_port = httpd.server_address[1]
        on_ready(bound_port)
        httpd.serve_forever(poll_interval=0.25)
    finally:
        httpd.server_close()

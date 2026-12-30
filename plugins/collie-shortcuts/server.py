"""Loopback HTTP server for collie-shortcuts (zero third-party dependencies).

Routes:
  - GET  /health?challenge=...          : HMAC proof for status.py
  - GET  /api/health                    : Public health check (no secrets)
  - POST /api/send                      : iOS Shortcuts message/attachment endpoint (fail-closed Token auth)
  - GET  /, /style.css, /app.js         : Sidebar Web UI (Collie Hub proxy only)
  - GET  /shortcut/collie-send.shortcut : Signed Apple Shortcut binary download (Collie Hub proxy only)
  - GET  /api/shortcut/download         : Alias for signed Apple Shortcut binary download (Collie Hub proxy only)
  - GET  /api/ui/state                  : Sidebar UI state & token display (Collie Hub proxy only)
  - POST /api/ui/rotate-token           : Rotate Shortcuts Token (Collie Hub proxy + same-origin + CSRF header)
  - POST /api/ui/test                   : Run dry_run connectivity test (Collie Hub proxy + same-origin + CSRF header)
  - POST /api/ui/settings               : Update plugin settings (Collie Hub proxy + same-origin + CSRF header)
"""

from __future__ import annotations

import base64
from collections import deque
from collections.abc import Callable
from datetime import datetime, timezone
import hashlib
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import threading
import time
from urllib.parse import parse_qs, urlsplit

from hub_client import CollieHubClient, HubClientError, _entry_num, discover_hub_urls
import health as health_mod
from multipart import MultipartError, UploadedFile, parse_multipart, sanitize_filename
import proxy_guard
import service

STATIC_DIR = Path(__file__).resolve().with_name("static")
PREFIX = "/plugins/collie-shortcuts"
SHORTCUT_FILENAME = "collie-send.shortcut"
SHORTCUT_ASSET_PATH = STATIC_DIR / SHORTCUT_FILENAME
IMAGE_SHORTCUT_FILENAME = "collie-share-image.shortcut"
IMAGE_SHORTCUT_ASSET_PATH = SHORTCUT_ASSET_PATH
HEALTH_SHORTCUT_FILENAME = "collie-health.shortcut"
HEALTH_SHORTCUT_ASSET_PATH = STATIC_DIR / HEALTH_SHORTCUT_FILENAME
SCREENSHOT_SHORTCUT_FILENAME = "collie-screenshot.shortcut"
SCREENSHOT_SHORTCUT_ASSET_PATH = STATIC_DIR / SCREENSHOT_SHORTCUT_FILENAME
SIRI_SHORTCUT_FILENAME = "collie-siri.shortcut"
SIRI_SHORTCUT_ASSET_PATH = STATIC_DIR / SIRI_SHORTCUT_FILENAME
SHORTCUT_CONFIG_SCHEMA = "collie_shortcuts_v1"
SHORTCUT_DOWNLOAD_MAP: dict[str, tuple[str, Path]] = {
    f"/shortcut/{SHORTCUT_FILENAME}": (SHORTCUT_FILENAME, SHORTCUT_ASSET_PATH),
    "/api/shortcut/download": (SHORTCUT_FILENAME, SHORTCUT_ASSET_PATH),
    f"/shortcut/{IMAGE_SHORTCUT_FILENAME}": (SHORTCUT_FILENAME, SHORTCUT_ASSET_PATH),
    "/api/shortcut/download-image": (SHORTCUT_FILENAME, SHORTCUT_ASSET_PATH),
    f"/shortcut/{HEALTH_SHORTCUT_FILENAME}": (HEALTH_SHORTCUT_FILENAME, HEALTH_SHORTCUT_ASSET_PATH),
    "/api/shortcut/download-health": (HEALTH_SHORTCUT_FILENAME, HEALTH_SHORTCUT_ASSET_PATH),
    f"/shortcut/{SCREENSHOT_SHORTCUT_FILENAME}": (SCREENSHOT_SHORTCUT_FILENAME, SCREENSHOT_SHORTCUT_ASSET_PATH),
    "/api/shortcut/download-screenshot": (SCREENSHOT_SHORTCUT_FILENAME, SCREENSHOT_SHORTCUT_ASSET_PATH),
    f"/shortcut/{SIRI_SHORTCUT_FILENAME}": (SIRI_SHORTCUT_FILENAME, SIRI_SHORTCUT_ASSET_PATH),
    "/api/shortcut/download-siri": (SIRI_SHORTCUT_FILENAME, SIRI_SHORTCUT_ASSET_PATH),
}
SHORTCUT_DOWNLOAD_PATHS = frozenset(SHORTCUT_DOWNLOAD_MAP.keys())
MAX_TEXT_LENGTH = 32 * 1024
MAX_JSON_BODY_EXTRA = 2 * 1024 * 1024  # overhead for JSON / base64 wrappers
RECENT_LOG_LIMIT = 30
DEFAULT_SYNC_TIMEOUT = 45
ALERT_REPLY_MAX_CHARS = 800
TIMEOUT_FALLBACK_REPLY = "已发送给 Collie，正在后台处理中…"
WAIT_TIMEOUT_FALLBACK_REPLY = "暂未收到更新的回复，可再点「🔄 等待后续回复」继续等，或打开 Collie 网页查看"
SUGGEST_PREFIX = "💡 "
FIXED_MENU_ITEMS: tuple[str, ...] = (
    "🔄 等待后续回复",
    "💬 继续输入",
    "🖼️ 发送图片",
    "🌐 打开 Collie 网页",
    "✕ 关闭",
)

STATIC_ASSETS: dict[str, tuple[str, str]] = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
}

_TRUTHY = frozenset({"1", "true", "yes", "on", "y"})
_FALSY = frozenset({"0", "false", "no", "off", "n", ""})


def _parse_bool(value: object, *, default: bool = False) -> bool:
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        v = value.strip().lower()
        if v in _TRUTHY:
            return True
        if v in _FALSY:
            return False
    return default


def _parse_timeout(value: object, *, default: int) -> int:
    if value is None or value == "":
        return max(1, min(60, int(default)))
    try:
        parsed = int(float(str(value).strip()))
    except (ValueError, TypeError):
        return max(1, min(60, int(default)))
    return max(1, min(60, parsed))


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


def _now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().strftime("%Y-%m-%d %H:%M:%S")


_MD_FENCE_RE = re.compile(r"```[^\n]*\n?")
_MD_IMAGE_RE = re.compile(r"!\[([^\]]*)\]\([^)]+\)")
_MD_LINK_RE = re.compile(r"\[([^\]]+)\]\([^)]+\)")
_MD_HEADING_RE = re.compile(r"(?m)^\s{0,3}#{1,6}\s+")
_MD_QUOTE_RE = re.compile(r"(?m)^\s*>\s?")
_MD_HR_RE = re.compile(r"(?m)^\s*(?:[-*_]\s*){3,}$")
_MD_INLINE_RE = re.compile(r"(\*\*|__|~~|`)")
_MULTI_BLANK_RE = re.compile(r"\n{3,}")


def _clean_markdown_for_alert(text: str, *, max_chars: int = ALERT_REPLY_MAX_CHARS) -> str:
    """Strip common Markdown syntax and truncate gracefully for iOS Shortcuts Alert popups."""
    if not text:
        return ""
    cleaned = text.replace("\r\n", "\n").replace("\r", "\n")
    cleaned = _MD_FENCE_RE.sub("", cleaned)
    cleaned = _MD_IMAGE_RE.sub(lambda m: (m.group(1).strip() or "[图片]"), cleaned)
    cleaned = _MD_LINK_RE.sub(lambda m: m.group(1), cleaned)
    cleaned = _MD_HEADING_RE.sub("", cleaned)
    cleaned = _MD_QUOTE_RE.sub("", cleaned)
    cleaned = _MD_HR_RE.sub("", cleaned)
    cleaned = _MD_INLINE_RE.sub("", cleaned)
    cleaned = _MULTI_BLANK_RE.sub("\n\n", cleaned).strip()
    if max_chars > 0 and len(cleaned) > max_chars:
        cleaned = cleaned[:max_chars].rstrip() + "…\n（内容较长，可点「打开 Collie 网页」查看完整回复）"
    return cleaned


def _build_menu_items(entry: dict | None) -> list[str]:
    """Build dynamic iOS Shortcuts Choose-from-List items from a Collie reply entry.

    Priority:
      1. Unpicked `--opt` options (`entry["options"]`)
      2. `--suggest` suggestion (`entry["suggest"]`, prefixed with `💡 `)
    Always followed by the 4 fixed action items.
    """
    dynamic: list[str] = []
    if isinstance(entry, dict):
        pick = entry.get("pick")
        already_picked = isinstance(pick, dict) and str(pick.get("state") or "").lower() == "picked"
        raw_opts = entry.get("options")
        if not already_picked and isinstance(raw_opts, list):
            for opt in raw_opts:
                s = str(opt or "").strip()
                if s and s not in dynamic:
                    dynamic.append(s)
        if not dynamic:
            suggest = str(entry.get("suggest") or "").strip()
            if suggest:
                dynamic.append(f"{SUGGEST_PREFIX}{suggest}")
    return dynamic + list(FIXED_MENU_ITEMS)


def _should_pick_option(entries: list[dict], reply_to: str, text: str) -> bool:
    """Return True if `reply_to` refers to an unpicked Collie option card matching `text`."""
    if not reply_to or not text:
        return False
    for item in entries:
        if not isinstance(item, dict) or item.get("id") != reply_to:
            continue
        pick = item.get("pick")
        if isinstance(pick, dict) and str(pick.get("state") or "").lower() == "picked":
            return False
        raw_opts = item.get("options")
        if isinstance(raw_opts, list):
            for opt in raw_opts:
                if str(opt or "").strip() == text:
                    return True
        return False
    return False


def _resolve_web_url(config: dict, headers) -> str:
    """Resolve the best Collie Hub web URL for opening in Safari after Shortcuts alert."""
    xf_host = (headers.get("X-Forwarded-Host") or "").split(",")[0].strip()
    if xf_host and " " not in xf_host and "/" not in xf_host:
        xf_proto = (headers.get("X-Forwarded-Proto") or "").split(",")[0].strip().lower()
        scheme = xf_proto if xf_proto in ("http", "https") else "https"
        return f"{scheme}://{xf_host}"

    configured_public = str(config.get("public_url") or "").strip().rstrip("/")
    if configured_public:
        return configured_public

    discovered = discover_hub_urls()
    for candidate in discovered:
        if candidate.startswith("https://"):
            return candidate.rstrip("/")
    if discovered:
        return discovered[0].rstrip("/")
    return ""


class ShortcutsHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        server_address: tuple[str, int],
        *,
        collie_dir: Path,
        instance_id: str,
        hub_client: CollieHubClient | None = None,
        proxy_verifier: Callable | None = None,
    ) -> None:
        super().__init__(server_address, ShortcutsHandler)
        self.collie_dir = collie_dir.resolve()
        self.instance_id = instance_id
        self.started_at = time.time()
        self.hub_client = hub_client or CollieHubClient(self.collie_dir)
        self.proxy_verifier = proxy_verifier or (lambda conn: proxy_guard.is_collie_proxy(conn, self.collie_dir))
        self._recent_lock = threading.Lock()
        self._recent: deque[dict] = deque(maxlen=RECENT_LOG_LIMIT)

    def current_config(self) -> dict:
        return service.load_config(self.collie_dir)

    def record_delivery(
        self,
        *,
        mode: str,
        status: str,
        http_status: int,
        text_len: int,
        has_attachment: bool,
        topic: str,
        timed_out: bool = False,
    ) -> None:
        """Record a strictly sanitized delivery audit entry (never stores message text or tokens)."""
        entry = {
            "at": _now_iso(),
            "mode": mode,
            "status": status,
            "http_status": int(http_status),
            "text_len": int(text_len),
            "has_attachment": bool(has_attachment),
            "topic": (topic or "")[:40],
            "timed_out": bool(timed_out),
        }
        with self._recent_lock:
            self._recent.appendleft(entry)

    def recent_deliveries(self) -> list[dict]:
        with self._recent_lock:
            return list(self._recent)


class ShortcutsHandler(BaseHTTPRequestHandler):
    server_version = "collie-shortcuts"
    sys_version = ""
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args) -> None:
        # Never log query strings or tokens; emit minimal sanitized access log
        path_only = urlsplit(self.path).path
        sys_msg = f"[{_now_iso()}] {self.command} {path_only}\n"
        try:
            import sys

            sys.stderr.write(sys_msg)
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
        extra_headers: dict[str, str] | None = None,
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
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        if status >= 400:
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _send_json(
        self,
        status: int,
        payload: dict,
        *,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self._send_bytes(status, raw, "application/json; charset=utf-8", extra_headers=extra_headers)

    def _read_body(self, max_bytes: int) -> bytes:
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            return b""
        try:
            length = int(raw_len.strip())
        except ValueError:
            raise MultipartError("无效的 Content-Length 头", 400) from None
        if length < 0:
            raise MultipartError("无效的 Content-Length 头", 400)
        if length > max_bytes:
            raise MultipartError("请求体体积超出上限", 413)
        if length == 0:
            return b""
        data = self.rfile.read(length)
        if len(data) != length:
            raise MultipartError("请求体读取不完整", 400)
        return data

    def _verify_shortcuts_token(self, config: dict) -> bool:
        """Strictly fail-closed token verification using hmac.compare_digest.

        Supports:
          - X-Shortcuts-Token: <plugin_token>  (recommended when going through Collie Hub proxy
            alongside Authorization: Bearer <hub_token>)
          - Authorization: Bearer <plugin_token> (convenient for direct loopback/LAN calls)
        """
        expected = (config.get("shortcuts_token") or "").strip()
        if not expected:
            return False

        candidates: list[str] = []
        x_tok = (self.headers.get("X-Shortcuts-Token") or "").strip()
        if x_tok:
            candidates.append(x_tok)

        auth = (self.headers.get("Authorization") or "").strip()
        if auth.lower().startswith("bearer "):
            bearer = auth[7:].strip()
            if bearer:
                candidates.append(bearer)

        for cand in candidates:
            if hmac.compare_digest(cand, expected):
                return True
        return False

    def _require_hub_proxy(self, *, require_csrf: bool = False, require_xhr: bool = False) -> bool:
        if not self.server.proxy_verifier(self.connection):
            self._send_json(403, {"ok": False, "error": "仅允许通过已鉴权的 Collie Hub 侧边栏访问管理页面"})
            return False
        sec_fetch_site = (self.headers.get("Sec-Fetch-Site") or "").strip().lower()
        if sec_fetch_site and sec_fetch_site not in ("same-origin", "none"):
            self._send_json(403, {"ok": False, "error": "跨站请求已拒绝"})
            return False
        if (self.headers.get("Origin") or self.headers.get("Referer")) and not _is_same_origin(self.headers):
            self._send_json(403, {"ok": False, "error": "跨源请求已拒绝"})
            return False
        if require_xhr or require_csrf:
            if (self.headers.get("X-Requested-With") or "").strip() != "collie-shortcuts-ui":
                self._send_json(403, {"ok": False, "error": "缺少必要的管理请求头"})
                return False
        if require_csrf:
            if not _is_same_origin(self.headers):
                self._send_json(403, {"ok": False, "error": "跨源请求已拒绝"})
                return False
        return True

    def do_HEAD(self) -> None:
        self.do_GET()

    def do_GET(self) -> None:
        path, query = self._normalized_path()

        if path == "/health":
            params = parse_qs(query, keep_blank_values=False)
            challenge = (params.get("challenge") or [""])[0]
            payload: dict[str, object] = {"ok": True, "plugin": service.PLUGIN, "version": service.VERSION}
            if challenge and re.fullmatch(r"[0-9a-f]{16,64}", challenge):
                payload["proof"] = hmac.new(
                    self.server.instance_id.encode("ascii"),
                    challenge.encode("ascii"),
                    hashlib.sha256,
                ).hexdigest()
            self._send_json(200, payload)
            return

        if path == "/api/health":
            self._send_json(
                200,
                {
                    "ok": True,
                    "plugin": service.PLUGIN,
                    "version": service.VERSION,
                    "uptime_sec": max(0, int(time.time() - self.server.started_at)),
                    "hub_connected": self.server.hub_client.check_health(),
                },
            )
            return

        if path == "/api/health/weekly":
            self._handle_health_weekly(query=query)
            return

        if path == "/api/wait":
            self._handle_wait(query=query)
            return

        if path == "/api/ui/state":
            if not self._require_hub_proxy(require_xhr=True):
                return
            self._handle_ui_state()
            return

        if path in SHORTCUT_DOWNLOAD_MAP:
            if not self._require_hub_proxy():
                return
            sc_filename, sc_path = SHORTCUT_DOWNLOAD_MAP[path]
            self._handle_shortcut_download(sc_filename, sc_path)
            return

        if path in STATIC_ASSETS:
            if not self._require_hub_proxy():
                return
            filename, content_type = STATIC_ASSETS[path]
            asset_path = STATIC_DIR / filename
            try:
                content = asset_path.read_bytes()
            except OSError:
                self._send_json(404, {"ok": False, "error": "页面资源不存在"})
                return
            self._send_bytes(200, content, content_type, is_html=(path == "/"))
            return

        self._send_json(404, {"ok": False, "error": "未找到对应接口"})

    def do_POST(self) -> None:
        path, query = self._normalized_path()

        if path == "/api/send":
            self._handle_send()
            return

        if path == "/api/health":
            self._handle_health_sync()
            return

        if path == "/api/health/weekly":
            self._handle_health_weekly(query=query)
            return

        if path == "/api/wait":
            self._handle_wait(query=query)
            return

        if path == "/api/ui/rotate-token":
            if not self._require_hub_proxy(require_csrf=True):
                return
            self._handle_rotate_token()
            return

        if path == "/api/ui/test":
            if not self._require_hub_proxy(require_csrf=True):
                return
            self._handle_ui_test()
            return

        if path == "/api/ui/settings":
            if not self._require_hub_proxy(require_csrf=True):
                return
            self._handle_ui_settings()
            return

        if path == "/api/ui/icloud-links":
            if not self._require_hub_proxy(require_csrf=True):
                return
            self._handle_ui_icloud_links()
            return

        self._send_json(404, {"ok": False, "error": "未找到对应接口"})

    def do_PUT(self) -> None:
        self._send_json(405, {"ok": False, "error": "不支持的请求方法"})

    def do_DELETE(self) -> None:
        self._send_json(405, {"ok": False, "error": "不支持的请求方法"})

    def do_PATCH(self) -> None:
        self._send_json(405, {"ok": False, "error": "不支持的请求方法"})

    def _parse_send_payload(self, max_file_bytes: int) -> tuple[dict[str, object], list[UploadedFile]]:
        ct_raw = (self.headers.get("Content-Type") or "").strip()
        ct_base = ct_raw.split(";", 1)[0].strip().lower()

        if ct_base == "multipart/form-data":
            max_body = max_file_bytes + MAX_JSON_BODY_EXTRA
            body = self._read_body(max_body)
            fields_str, files = parse_multipart(body, ct_raw, max_file_bytes=max_file_bytes)
            return dict(fields_str), files

        if ct_base == "application/x-www-form-urlencoded":
            body = self._read_body(256 * 1024)
            parsed = parse_qs(body.decode("utf-8", errors="replace"), keep_blank_values=True)
            fields = {k: (v[0] if v else "") for k, v in parsed.items()}
            return fields, []

        if ct_base in ("application/json", ""):
            # Allow JSON (and empty Content-Type if body is valid JSON)
            max_body = int(max_file_bytes * 1.4) + MAX_JSON_BODY_EXTRA
            body = self._read_body(max_body)
            if not body.strip():
                return {}, []
            try:
                data = json.loads(body.decode("utf-8"))
            except ValueError:
                raise MultipartError("JSON 请求体格式无效", 400) from None
            if not isinstance(data, dict):
                raise MultipartError("JSON 请求体必须为对象", 400)

            files: list[UploadedFile] = []
            b64_raw = data.get("file_base64") or data.get("image_base64")
            if isinstance(b64_raw, str) and b64_raw.strip():
                raw_str = b64_raw.strip()
                inferred_ct = str(data.get("content_type") or "")
                if raw_str.startswith("data:") and "," in raw_str:
                    header_part, raw_str = raw_str.split(",", 1)
                    if ";" in header_part:
                        inferred_ct = inferred_ct or header_part[5:].split(";", 1)[0]
                try:
                    decoded = base64.b64decode(raw_str, validate=True)
                except ValueError:
                    raise MultipartError("Base64 附件编码无效", 400) from None
                if len(decoded) > max_file_bytes:
                    limit_mb = max(1, max_file_bytes // (1024 * 1024))
                    raise MultipartError(f"附件大小超过限制（最大 {limit_mb} MB）", 413)
                if decoded:
                    raw_fname = str(data.get("filename") or "")
                    safe_name = sanitize_filename(raw_fname, inferred_ct or "image/png")
                    files.append(
                        UploadedFile(
                            field_name="file",
                            filename=safe_name,
                            content_type=inferred_ct or "application/octet-stream",
                            data=decoded,
                        )
                    )
            return data, files

        raise MultipartError(
            "不支持的 Content-Type，请使用 application/json、application/x-www-form-urlencoded 或 multipart/form-data",
            415,
        )

    def _handle_send(self) -> None:
        try:
            config = self.server.current_config()
        except service.ServiceError as exc:
            self._send_json(503, {"ok": False, "error": str(exc)})
            return

        if not self._verify_shortcuts_token(config):
            self._send_json(
                401,
                {"ok": False, "error": "鉴权失败：请提供有效的 X-Shortcuts-Token 或 Authorization Bearer Token"},
                extra_headers={"WWW-Authenticate": 'Bearer realm="collie-shortcuts"'},
            )
            return

        max_upload_mb = int(config.get("max_upload_mb", 20))
        max_file_bytes = max_upload_mb * 1024 * 1024

        try:
            fields, files = self._parse_send_payload(max_file_bytes)
        except MultipartError as exc:
            self.server.record_delivery(
                mode="error",
                status="invalid_request",
                http_status=exc.status,
                text_len=0,
                has_attachment=False,
                topic="",
            )
            self._send_json(exc.status, {"ok": False, "error": str(exc)})
            return

        action = str(fields.get("action") or "").strip().lower()
        if action == "health":
            self._execute_health_sync(config=config, fields=fields)
            return

        wait_only = _parse_bool(fields.get("wait_only"), default=False) or (action == "wait")
        if wait_only:
            self._execute_wait(config=config, fields=fields)
            return

        raw_text = fields.get("text")
        if raw_text is None or str(raw_text).strip() == "":
            raw_text = fields.get("message")
        text = str(raw_text).strip() if raw_text is not None else ""
        if text.startswith(SUGGEST_PREFIX):
            text = text[len(SUGGEST_PREFIX):].strip()

        reply_to_raw = fields.get("reply_to")
        if reply_to_raw is None or str(reply_to_raw).strip() == "":
            reply_to_raw = fields.get("reply_entry_id")
        reply_to = str(reply_to_raw).strip()[:64] if reply_to_raw is not None else ""

        if not text and not files:
            self._send_json(400, {"ok": False, "error": "消息内容（text/message）与附件不能同时为空"})
            return

        if len(text) > MAX_TEXT_LENGTH:
            self._send_json(400, {"ok": False, "error": f"消息文本过长（上限 {MAX_TEXT_LENGTH} 字符）"})
            return

        topic_raw = fields.get("topic")
        topic = (str(topic_raw).strip() if topic_raw is not None else "") or str(config.get("default_topic") or "")
        topic = topic[:80]

        wait = _parse_bool(fields.get("wait"), default=False)
        dry_run = _parse_bool(fields.get("dry_run"), default=False)
        timeout = _parse_timeout(fields.get("timeout"), default=int(config.get("default_timeout", DEFAULT_SYNC_TIMEOUT)))
        web_url = _resolve_web_url(config, self.headers)
        wait_url = f"{web_url.rstrip('/')}{PREFIX}/api/wait" if web_url else f"{PREFIX}/api/wait"

        if dry_run:
            first_file = files[0] if files else None
            self.server.record_delivery(
                mode="dry_run",
                status="ok",
                http_status=200,
                text_len=len(text),
                has_attachment=bool(files),
                topic=topic,
            )
            self._send_json(
                200,
                {
                    "ok": True,
                    "mode": "dry_run",
                    "dry_run": True,
                    "text_length": len(text),
                    "topic": topic,
                    "wait": wait,
                    "timeout": timeout,
                    "has_attachment": bool(files),
                    "attachment_count": len(files),
                    "attachment_name": first_file.filename if first_file else "",
                    "attachment_size": len(first_file.data) if first_file else 0,
                    "hub_connected": self.server.hub_client.check_health(),
                    "message": "dry_run 校验通过（未向 Collie 主程序发送真实消息）",
                },
            )
            return

        # Real delivery to Collie Hub
        try:
            uploaded_paths: list[str] = []
            for item in files:
                up_path = self.server.hub_client.upload_file(item.filename, item.data, item.content_type)
                uploaded_paths.append(up_path)

            if uploaded_paths:
                att_block = "\n".join(uploaded_paths)
                final_text = f"{text}\n\n{att_block}" if text else f"通过 iOS 快捷指令发送附件：\n{att_block}"
            else:
                final_text = text

            baseline_max_num = 0
            existing_entries: list[dict] = []
            if wait or reply_to:
                try:
                    existing_entries = self.server.hub_client.get_super_entries()
                    baseline_max_num = max(
                        (_entry_num(e.get("id")) for e in existing_entries if isinstance(e, dict)),
                        default=0,
                    )
                except HubClientError:
                    existing_entries = []
                    baseline_max_num = 0

            is_pick = _should_pick_option(existing_entries, reply_to, final_text)
            send_kwargs: dict[str, object] = {"topic": topic}
            if reply_to:
                send_kwargs["reply_to"] = reply_to
            if is_pick:
                send_kwargs["pick"] = True
            sent = self.server.hub_client.send_message(final_text, **send_kwargs)
            entry_id = sent.get("entry_id", "")

            if not wait:
                self.server.record_delivery(
                    mode="async",
                    status="ok",
                    http_status=200,
                    text_len=len(text),
                    has_attachment=bool(uploaded_paths),
                    topic=topic,
                )
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "mode": "async",
                        "replied": False,
                        "entry_id": entry_id,
                        "reply_entry_id": entry_id,
                        "topic": topic,
                        "has_attachment": bool(uploaded_paths),
                        "attachment_count": len(uploaded_paths),
                        "display_reply": "已发送给 Collie ✓",
                        "menu_items": list(FIXED_MENU_ITEMS),
                        "web_url": web_url,
                        "wait_url": wait_url,
                        "message": "已送达 Collie 主程序",
                    },
                )
                return

            reply_text, reply_entry_id, timed_out = self.server.hub_client.wait_for_reply(
                after_entry_id=entry_id,
                baseline_max_num=baseline_max_num,
                timeout_sec=timeout,
            )
            self.server.record_delivery(
                mode="sync",
                status="timeout" if timed_out else "ok",
                http_status=200,
                text_len=len(text),
                has_attachment=bool(uploaded_paths),
                topic=topic,
                timed_out=timed_out,
            )
            if timed_out:
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "mode": "sync",
                        "replied": False,
                        "entry_id": entry_id,
                        "reply_entry_id": entry_id,
                        "reply": "",
                        "display_reply": TIMEOUT_FALLBACK_REPLY,
                        "menu_items": list(FIXED_MENU_ITEMS),
                        "web_url": web_url,
                        "wait_url": wait_url,
                        "timed_out": True,
                        "message": TIMEOUT_FALLBACK_REPLY,
                    },
                )
            else:
                reply_entry = getattr(self.server.hub_client, "last_reply_entry", None)
                display_reply = _clean_markdown_for_alert(reply_text) or "已收到 Collie 回复"
                menu_items = _build_menu_items(reply_entry)
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "mode": "sync",
                        "replied": True,
                        "entry_id": entry_id,
                        "reply_entry_id": reply_entry_id,
                        "reply": reply_text,
                        "display_reply": display_reply,
                        "menu_items": menu_items,
                        "web_url": web_url,
                        "wait_url": wait_url,
                        "timed_out": False,
                    },
                )
        except HubClientError as exc:
            self.server.record_delivery(
                mode="sync" if wait else "async",
                status="hub_error",
                http_status=exc.status,
                text_len=len(text),
                has_attachment=bool(files),
                topic=topic,
            )
            self._send_json(exc.status, {"ok": False, "error": str(exc)})

    def _handle_wait(self, *, query: str = "") -> None:
        """Long-poll for a newer Collie reply after `after` (supports GET and POST)."""
        try:
            config = self.server.current_config()
        except service.ServiceError as exc:
            self._send_json(503, {"ok": False, "error": str(exc)})
            return

        if not self._verify_shortcuts_token(config):
            self._send_json(
                401,
                {"ok": False, "error": "鉴权失败：请提供有效的 X-Shortcuts-Token 或 Authorization Bearer Token"},
                extra_headers={"WWW-Authenticate": 'Bearer realm="collie-shortcuts"'},
            )
            return

        fields: dict[str, object] = {}
        if query:
            qs = parse_qs(query, keep_blank_values=True)
            for k, vals in qs.items():
                if vals:
                    fields[k] = vals[0]

        if self.command == "POST":
            ct_raw = (self.headers.get("Content-Type") or "").strip()
            ct_base = ct_raw.split(";", 1)[0].strip().lower()
            try:
                body = self._read_body(64 * 1024)
            except MultipartError as exc:
                self._send_json(exc.status, {"ok": False, "error": str(exc)})
                return
            if body.strip():
                if ct_base == "application/x-www-form-urlencoded":
                    parsed = parse_qs(body.decode("utf-8", errors="replace"), keep_blank_values=True)
                    for k, vals in parsed.items():
                        if vals:
                            fields[k] = vals[0]
                else:
                    try:
                        data = json.loads(body.decode("utf-8"))
                    except ValueError:
                        self._send_json(400, {"ok": False, "error": "JSON 请求体格式无效"})
                        return
                    if not isinstance(data, dict):
                        self._send_json(400, {"ok": False, "error": "JSON 请求体必须为对象"})
                        return
                    fields.update(data)

        self._execute_wait(config=config, fields=fields)

    def _execute_wait(self, *, config: dict, fields: dict[str, object]) -> None:
        """Shared long-poll implementation for /api/wait and /api/send (wait_only=true)."""
        after_raw = fields.get("after")
        if after_raw is None or str(after_raw).strip() == "":
            after_raw = fields.get("reply_entry_id")
        if after_raw is None or str(after_raw).strip() == "":
            after_raw = fields.get("reply_to")
        after = str(after_raw).strip()[:64] if after_raw is not None else ""

        timeout = _parse_timeout(fields.get("timeout"), default=int(config.get("default_timeout", DEFAULT_SYNC_TIMEOUT)))
        web_url = _resolve_web_url(config, self.headers)
        wait_url = f"{web_url.rstrip('/')}{PREFIX}/api/wait" if web_url else f"{PREFIX}/api/wait"

        try:
            baseline_max_num = _entry_num(after)
            if not after:
                try:
                    existing = self.server.hub_client.get_super_entries()
                    baseline_max_num = max(
                        (_entry_num(e.get("id")) for e in existing if isinstance(e, dict)),
                        default=0,
                    )
                except HubClientError:
                    baseline_max_num = 0

            reply_text, reply_entry_id, timed_out = self.server.hub_client.wait_for_reply(
                after_entry_id=after,
                baseline_max_num=baseline_max_num,
                timeout_sec=timeout,
            )
            if timed_out:
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "mode": "wait",
                        "replied": False,
                        "entry_id": after,
                        "reply_entry_id": after,
                        "reply": "",
                        "display_reply": WAIT_TIMEOUT_FALLBACK_REPLY,
                        "menu_items": list(FIXED_MENU_ITEMS),
                        "web_url": web_url,
                        "wait_url": wait_url,
                        "timed_out": True,
                        "message": WAIT_TIMEOUT_FALLBACK_REPLY,
                    },
                )
            else:
                reply_entry = getattr(self.server.hub_client, "last_reply_entry", None)
                display_reply = _clean_markdown_for_alert(reply_text) or "已收到 Collie 回复"
                menu_items = _build_menu_items(reply_entry)
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "mode": "wait",
                        "replied": True,
                        "entry_id": after,
                        "reply_entry_id": reply_entry_id,
                        "reply": reply_text,
                        "display_reply": display_reply,
                        "menu_items": menu_items,
                        "web_url": web_url,
                        "wait_url": wait_url,
                        "timed_out": False,
                    },
                )
        except HubClientError as exc:
            self._send_json(exc.status, {"ok": False, "error": str(exc)})

    def _handle_health_sync(self) -> None:
        """Handle POST /api/health with fail-closed Shortcuts Token auth."""
        try:
            config = self.server.current_config()
        except service.ServiceError as exc:
            self._send_json(503, {"ok": False, "error": str(exc)})
            return

        if not self._verify_shortcuts_token(config):
            self._send_json(
                401,
                {"ok": False, "error": "鉴权失败：请提供有效的 X-Shortcuts-Token 或 Authorization Bearer Token"},
                extra_headers={"WWW-Authenticate": 'Bearer realm="collie-shortcuts"'},
            )
            return

        try:
            fields, _files = self._parse_send_payload(max_file_bytes=2 * 1024 * 1024)
        except MultipartError as exc:
            self.server.record_delivery(
                mode="health",
                status="invalid_request",
                http_status=exc.status,
                text_len=0,
                has_attachment=False,
                topic="每日健康简报",
            )
            self._send_json(exc.status, {"ok": False, "error": str(exc)})
            return

        self._execute_health_sync(config=config, fields=fields)

    def _execute_health_sync(self, *, config: dict, fields: dict[str, object]) -> None:
        """Shared Apple Health sync pipeline for POST /api/health and POST /api/send (action='health')."""
        dry_run = _parse_bool(fields.get("dry_run"), default=False)
        send_briefing = _parse_bool(fields.get("send_briefing"), default=True)
        topic_raw = fields.get("topic")
        topic = (str(topic_raw).strip() if topic_raw is not None else "") or "每日健康简报"
        topic = topic[:80]
        source = str(fields.get("source") or "ios_shortcuts").strip()[:40] or "ios_shortcuts"

        parsed = health_mod.parse_health_payload(dict(fields))
        metrics = parsed["metrics"]
        trends = health_mod.compute_trends(self.server.collie_dir, parsed["date"], metrics)

        if dry_run:
            preview_record = {
                "date": parsed["date"],
                "source": source,
                "metrics": metrics,
                "details": parsed["details"],
            }
            if parsed.get("window"):
                preview_record["window"] = parsed["window"]
            alerts = health_mod.detect_health_alerts(self.server.collie_dir, preview_record, trends)
            briefing_md, plain_summary = health_mod.format_daily_briefing(preview_record, trends, alerts=alerts)
            self.server.record_delivery(
                mode="health_dry_run",
                status="ok",
                http_status=200,
                text_len=len(briefing_md),
                has_attachment=False,
                topic=topic,
            )
            self._send_json(
                200,
                {
                    "ok": True,
                    "mode": "health_dry_run",
                    "dry_run": True,
                    "date": parsed["date"],
                    "metrics": metrics,
                    "details": parsed["details"],
                    "metrics_count": len(metrics),
                    "trends": trends,
                    "alerts": alerts,
                    "briefing": briefing_md,
                    "briefing_sent": False,
                    "display_reply": plain_summary,
                },
            )
            return

        record = health_mod.save_daily_record(self.server.collie_dir, parsed, source=source)
        alerts = health_mod.detect_health_alerts(self.server.collie_dir, record, trends)
        briefing_md, plain_summary = health_mod.format_daily_briefing(record, trends, alerts=alerts)

        briefing_sent = False
        entry_id = ""
        if send_briefing and metrics:
            try:
                sent = self.server.hub_client.post_reply(
                    briefing_md,
                    topic=topic,
                    thread="chat:main",
                    source_label="Apple 健康",
                )
                briefing_sent = True
                entry_id = str(sent.get("entry_id") or "")
            except HubClientError as exc:
                self.server.record_delivery(
                    mode="health",
                    status="hub_error",
                    http_status=exc.status,
                    text_len=len(briefing_md),
                    has_attachment=False,
                    topic=topic,
                )
                self._send_json(exc.status, {"ok": False, "error": str(exc)})
                return

        self.server.record_delivery(
            mode="health",
            status="ok",
            http_status=200,
            text_len=len(briefing_md),
            has_attachment=False,
            topic=topic,
        )
        self._send_json(
            200,
            {
                "ok": True,
                "mode": "health",
                "date": record["date"],
                "sync_count": record["sync_count"],
                "metrics": metrics,
                "details": record["details"],
                "metrics_count": len(metrics),
                "trends": trends,
                "alerts": alerts,
                "briefing": briefing_md,
                "briefing_sent": briefing_sent,
                "entry_id": entry_id,
                "display_reply": plain_summary,
                "message": plain_summary,
            },
        )

    def _handle_health_weekly(self, *, query: str = "") -> None:
        """Read-only authenticated GET /api/health/weekly endpoint returning N-day stats + Markdown."""
        try:
            config = self.server.current_config()
        except service.ServiceError as exc:
            self._send_json(503, {"ok": False, "error": str(exc)})
            return

        if not self._verify_shortcuts_token(config):
            self._send_json(
                401,
                {"ok": False, "error": "鉴权失败：请提供有效的 X-Shortcuts-Token 或 Authorization Bearer Token"},
                extra_headers={"WWW-Authenticate": 'Bearer realm="collie-shortcuts"'},
            )
            return

        params = parse_qs(query, keep_blank_values=False) if query else {}
        days_raw = (params.get("days") or ["7"])[0]
        try:
            days = max(1, min(30, int(days_raw)))
        except ValueError:
            days = 7
        end_date = (params.get("end_date") or [""])[0].strip() or None

        report = health_mod.build_weekly_report(
            health_mod.health_data_dir(self.server.collie_dir, create=False),
            days=days,
            end_date=end_date,
        )
        self._send_json(200, {"ok": True, **report})

    def _handle_shortcut_download(
        self,
        filename: str = SHORTCUT_FILENAME,
        asset_path: Path = SHORTCUT_ASSET_PATH,
    ) -> None:
        try:
            content = asset_path.read_bytes()
        except OSError:
            self._send_json(404, {"ok": False, "error": f"内置签名快捷指令文件不存在：{filename}"})
            return
        digest = hashlib.sha256(content).hexdigest()
        self._send_bytes(
            200,
            content,
            "application/octet-stream",
            extra_headers={
                "Content-Disposition": (
                    f'attachment; filename="{filename}"; '
                    f"filename*=UTF-8''{filename}"
                ),
                "X-Shortcut-SHA256": digest,
            },
        )

    def _handle_ui_state(self) -> None:
        try:
            config = self.server.current_config()
        except service.ServiceError as exc:
            self._send_json(500, {"ok": False, "error": str(exc)})
            return

        discovered_urls = discover_hub_urls()
        configured_public = config.get("public_url") or ""
        public_base = configured_public
        lan_base = ""
        for u in discovered_urls:
            if not public_base and u.startswith("https://"):
                public_base = u
            elif not lan_base and u.startswith("http://"):
                lan_base = u

        token = str(config.get("shortcuts_token") or "")
        bound_port = self.server.server_address[1]
        proxy_path = f"{PREFIX}/api/send"
        public_endpoint = f"{public_base.rstrip('/')}{proxy_path}" if public_base else proxy_path
        lan_endpoint = f"{lan_base.rstrip('/')}{proxy_path}" if lan_base else ""
        icloud_links = {key: str(config.get(key) or "") for key in service.ICLOUD_LINK_KEYS}
        shortcut_available = False
        shortcut_size = 0
        shortcut_sha256 = ""
        try:
            shortcut_raw = SHORTCUT_ASSET_PATH.read_bytes()
            shortcut_available = True
            shortcut_size = len(shortcut_raw)
            shortcut_sha256 = hashlib.sha256(shortcut_raw).hexdigest()
        except OSError:
            pass

        image_shortcut_available = False
        image_shortcut_size = 0
        image_shortcut_sha256 = ""
        try:
            img_shortcut_raw = IMAGE_SHORTCUT_ASSET_PATH.read_bytes()
            image_shortcut_available = True
            image_shortcut_size = len(img_shortcut_raw)
            image_shortcut_sha256 = hashlib.sha256(img_shortcut_raw).hexdigest()
        except OSError:
            pass

        health_shortcut_available = False
        health_shortcut_size = 0
        health_shortcut_sha256 = ""
        try:
            health_shortcut_raw = HEALTH_SHORTCUT_ASSET_PATH.read_bytes()
            health_shortcut_available = True
            health_shortcut_size = len(health_shortcut_raw)
            health_shortcut_sha256 = hashlib.sha256(health_shortcut_raw).hexdigest()
        except OSError:
            pass

        screenshot_shortcut_available = False
        screenshot_shortcut_size = 0
        screenshot_shortcut_sha256 = ""
        try:
            screenshot_shortcut_raw = SCREENSHOT_SHORTCUT_ASSET_PATH.read_bytes()
            screenshot_shortcut_available = True
            screenshot_shortcut_size = len(screenshot_shortcut_raw)
            screenshot_shortcut_sha256 = hashlib.sha256(screenshot_shortcut_raw).hexdigest()
        except OSError:
            pass

        siri_shortcut_available = False
        siri_shortcut_size = 0
        siri_shortcut_sha256 = ""
        try:
            siri_shortcut_raw = SIRI_SHORTCUT_ASSET_PATH.read_bytes()
            siri_shortcut_available = True
            siri_shortcut_size = len(siri_shortcut_raw)
            siri_shortcut_sha256 = hashlib.sha256(siri_shortcut_raw).hexdigest()
        except OSError:
            pass
        shortcut_config = {
            "schema": SHORTCUT_CONFIG_SCHEMA,
            "url": public_endpoint,
            "base_url": public_base.rstrip("/") if public_base else (lan_base.rstrip("/") if lan_base else ""),
            "authorization": "",
            "shortcuts_token": token,
        }
        import_params = {
            "endpoint_url": public_endpoint,
            "lan_endpoint_url": lan_endpoint,
            "shortcuts_token": token,
            "shortcuts_token_header": "X-Shortcuts-Token",
            "hub_auth_header": "Bearer <你的 Collie 设备 Token / Hub Token>",
            "default_timeout": config.get("default_timeout", DEFAULT_SYNC_TIMEOUT),
            "default_topic": config.get("default_topic", ""),
        }
        self._send_json(
            200,
            {
                "ok": True,
                "plugin": service.PLUGIN,
                "version": service.VERSION,
                "uptime_sec": max(0, int(time.time() - self.server.started_at)),
                "listen_port": bound_port,
                "hub_connected": self.server.hub_client.check_health(),
                "hub_port": service.hub_port(self.server.collie_dir),
                "public_url": public_base,
                "lan_url": lan_base,
                "discovered_urls": discovered_urls,
                "proxy_path": proxy_path,
                "health_path": f"{PREFIX}/api/health",
                "shortcut_download_path": f"{PREFIX}/shortcut/{SHORTCUT_FILENAME}",
                "shortcut_available": shortcut_available,
                "shortcut_size": shortcut_size,
                "shortcut_sha256": shortcut_sha256,
                "image_shortcut_download_path": f"{PREFIX}/shortcut/{IMAGE_SHORTCUT_FILENAME}",
                "image_shortcut_available": image_shortcut_available,
                "image_shortcut_size": image_shortcut_size,
                "image_shortcut_sha256": image_shortcut_sha256,
                "health_shortcut_download_path": f"{PREFIX}/shortcut/{HEALTH_SHORTCUT_FILENAME}",
                "health_shortcut_available": health_shortcut_available,
                "health_shortcut_size": health_shortcut_size,
                "health_shortcut_sha256": health_shortcut_sha256,
                "screenshot_shortcut_download_path": f"{PREFIX}/shortcut/{SCREENSHOT_SHORTCUT_FILENAME}",
                "screenshot_shortcut_available": screenshot_shortcut_available,
                "screenshot_shortcut_size": screenshot_shortcut_size,
                "screenshot_shortcut_sha256": screenshot_shortcut_sha256,
                "siri_shortcut_download_path": f"{PREFIX}/shortcut/{SIRI_SHORTCUT_FILENAME}",
                "siri_shortcut_available": siri_shortcut_available,
                "siri_shortcut_size": siri_shortcut_size,
                "siri_shortcut_sha256": siri_shortcut_sha256,
                "shortcut_config": shortcut_config,
                "token_masked": service.mask_token(token),
                "token_value": token,
                "default_timeout": config.get("default_timeout", 30),
                "max_upload_mb": config.get("max_upload_mb", 20),
                "default_topic": config.get("default_topic", ""),
                "icloud_links": icloud_links,
                "import_params": import_params,
                "recent": self.server.recent_deliveries(),
            },
        )

    def _handle_rotate_token(self) -> None:
        try:
            new_tok = service.rotate_token(self.server.collie_dir)
        except service.ServiceError as exc:
            self._send_json(500, {"ok": False, "error": str(exc)})
            return
        self._send_json(
            200,
            {
                "ok": True,
                "token_masked": service.mask_token(new_tok),
                "token_value": new_tok,
                "message": "快捷指令 Token 已轮换，旧 Token 立即失效",
            },
        )

    def _handle_ui_test(self) -> None:
        try:
            config = self.server.current_config()
        except service.ServiceError as exc:
            self._send_json(500, {"ok": False, "error": str(exc)})
            return
        hub_ok = self.server.hub_client.check_health()
        has_token = bool((config.get("shortcuts_token") or "").strip())
        self.server.record_delivery(
            mode="dry_run",
            status="ok" if (hub_ok and has_token) else "degraded",
            http_status=200,
            text_len=12,
            has_attachment=False,
            topic=str(config.get("default_topic") or ""),
        )
        self._send_json(
            200,
            {
                "ok": hub_ok and has_token,
                "mode": "dry_run",
                "dry_run": True,
                "token_ready": has_token,
                "hub_connected": hub_ok,
                "message": "连通性自检通过（dry_run 未触发主程序回复）"
                if (hub_ok and has_token)
                else "自检异常：请检查 Collie Hub 连接或 Token 配置",
                "recent": self.server.recent_deliveries(),
            },
        )

    def _handle_ui_settings(self) -> None:
        try:
            body = self._read_body(16 * 1024)
            data = json.loads(body.decode("utf-8")) if body else {}
        except (MultipartError, ValueError):
            self._send_json(400, {"ok": False, "error": "配置请求体格式无效"})
            return
        if not isinstance(data, dict):
            self._send_json(400, {"ok": False, "error": "配置必须为 JSON 对象"})
            return
        allowed_keys = {
            "public_url",
            "default_timeout",
            "max_upload_mb",
            "default_topic",
            *service.ICLOUD_LINK_KEYS,
        }
        patch = {k: v for k, v in data.items() if k in allowed_keys}
        try:
            updated = service.update_config(self.server.collie_dir, patch)
        except service.ServiceError as exc:
            self._send_json(400, {"ok": False, "error": str(exc)})
            return
        self._send_json(
            200,
            {
                "ok": True,
                "public_url": updated.get("public_url", ""),
                "default_timeout": updated.get("default_timeout", 30),
                "max_upload_mb": updated.get("max_upload_mb", 20),
                "default_topic": updated.get("default_topic", ""),
                "icloud_links": {key: str(updated.get(key) or "") for key in service.ICLOUD_LINK_KEYS},
                "message": "配置已保存",
            },
        )

    def _handle_ui_icloud_links(self) -> None:
        try:
            body = self._read_body(16 * 1024)
            data = json.loads(body.decode("utf-8")) if body else {}
        except (MultipartError, ValueError):
            self._send_json(400, {"ok": False, "error": "请求体必须为有效 JSON"})
            return
        if not isinstance(data, dict) or not data:
            self._send_json(400, {"ok": False, "error": "请提供至少一个 iCloud 快捷指令链接字段"})
            return
        unknown = set(data.keys()) - set(service.ICLOUD_LINK_KEYS)
        if unknown:
            self._send_json(400, {"ok": False, "error": "包含不支持的字段，仅允许 icloud_url_quick / icloud_url_siri / icloud_url_image"})
            return
        try:
            patch = {k: service.validate_icloud_shortcut_url(v, k) for k, v in data.items()}
            updated = service.update_config(self.server.collie_dir, patch)
        except service.ServiceError as exc:
            self._send_json(400, {"ok": False, "error": str(exc)})
            return
        self._send_json(
            200,
            {
                "ok": True,
                "icloud_links": {key: str(updated.get(key) or "") for key in service.ICLOUD_LINK_KEYS},
                "message": "iCloud 快捷指令链接已保存",
            },
        )


def serve(collie_dir: Path, config: dict, instance_id: str, on_ready: Callable[[int], None]) -> None:
    host = config.get("host", "127.0.0.1")
    port = int(config.get("port", 0))
    httpd = ShortcutsHTTPServer((host, port), collie_dir=collie_dir, instance_id=instance_id)
    try:
        bound_port = httpd.server_address[1]
        on_ready(bound_port)
        httpd.serve_forever(poll_interval=0.25)
    finally:
        httpd.server_close()

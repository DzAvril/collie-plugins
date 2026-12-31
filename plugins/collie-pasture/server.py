"""Loopback HTTP server for collie-pasture.

Responsibilities:
  1. Serve static frontend assets with strict CSP & security headers.
  2. Answer /health?challenge=... HMAC probes for fail-closed status.py.
  3. Serve proxy_guard-verified plugin endpoints:
     - GET /api/config (plugin view preferences)
     - GET /api/skins (hot-discovered built-in + external DIY skin pack catalog)
     - GET /skins/<skin-id>/<asset> (strictly confined, sandbox-CSP external skin image assets)
     - GET /api/environment (and /api/weather alias): pinned > browser > IP weather/solar data.
     - GET /api/city-search: city search via Open-Meteo Geocoding + built-in fallback table.
     - GET/POST/DELETE /api/location: plugin-local pinned city persistence (location.json).

Strictly forbidden (enforced here):
  - Never accepts POST/PUT/PATCH/DELETE on any route other than /api/location (returns 405).
  - Never touches herd.db or reads Collie credentials.
  - Never relays Collie writes or wakes the Router.
"""

from __future__ import annotations

import contextlib
import gzip
import hashlib
import hmac
import ipaddress
import json
import os
import re
import stat
import threading
from collections import OrderedDict
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

import proxy_guard
import service
import skins_loader
import weather_env

STATIC = Path(__file__).resolve().with_name("static")
PREFIX = "/plugins/collie-pasture"
# Collie Pasture uses exclusively relative URLs (./ and ../../api/), so strict `script-src 'self'`
# works across Collie Hub versions without hardcoding a brittle proxy-shim SHA-256 hash.
# Operators who also wish to allowlist a specific Hub inline shim may set COLLIE_PASTURE_HUB_SCRIPT_HASH.
_CSP_HASH_RE = re.compile(r"^'sha(?:256|384|512)-[A-Za-z0-9+/=]{32,128}'$")


def _optional_hub_script_hash() -> str | None:
    raw = os.environ.get("COLLIE_PASTURE_HUB_SCRIPT_HASH", "").strip()
    if raw and _CSP_HASH_RE.fullmatch(raw):
        return raw
    return None


ASSETS: dict[str, tuple[str, str]] = {
    "/": ("index.html", "text/html"),
    "/style.css": ("style.css", "text/css"),
    "/appearance.js": ("appearance.js", "text/javascript"),
    "/store.js": ("store.js", "text/javascript"),
    "/camera.js": ("camera.js", "text/javascript"),
    "/weather.js": ("weather.js", "text/javascript"),
    "/sprites.js": ("sprites.js", "text/javascript"),
    "/creatures.js": ("creatures.js", "text/javascript"),
    "/layout.js": ("layout.js", "text/javascript"),
    "/game.js": ("game.js", "text/javascript"),
    "/renderer.js": ("renderer.js", "text/javascript"),
    "/actions.js": ("actions.js", "text/javascript"),
    "/sound.js": ("sound.js", "text/javascript"),
    "/markdown.js": ("markdown.js", "text/javascript"),
    "/settings.js": ("settings.js", "text/javascript"),
    "/search.js": ("search.js", "text/javascript"),
    "/drawer.js": ("drawer.js", "text/javascript"),
    "/stage_strip.js": ("stage_strip.js", "text/javascript"),
    "/app.js": ("app.js", "text/javascript"),
    "/icon.svg": ("icon.svg", "image/svg+xml"),
    "/assets/backdrop-day.webp": ("assets/backdrop-day.webp", "image/webp"),
    "/assets/backdrop-night.webp": ("assets/backdrop-night.webp", "image/webp"),
    "/assets/backdrop-fg-mask-day.webp": ("assets/backdrop-fg-mask-day.webp", "image/webp"),
    "/assets/backdrop-fg-mask-night.webp": ("assets/backdrop-fg-mask-night.webp", "image/webp"),
    "/assets/sprites/sheep-sheet.webp": ("assets/sprites/sheep-sheet.webp", "image/webp"),
    "/assets/sprites/collie-sheet.webp": ("assets/sprites/collie-sheet.webp", "image/webp"),
    "/assets/sprites/husky-sheet.webp": ("assets/sprites/husky-sheet.webp", "image/webp"),
    "/assets/sprites/sheep-rest.webp": ("assets/sprites/sheep-rest.webp", "image/webp"),
    "/assets/sprites/sheep-lie.webp": ("assets/sprites/sheep-lie.webp", "image/webp"),
    "/assets/sprites/sheep-graze.webp": ("assets/sprites/sheep-graze.webp", "image/webp"),
    "/assets/sprites/collie-sleep.webp": ("assets/sprites/collie-sleep.webp", "image/webp"),
    "/assets/sprites/mailbox-down.webp": ("assets/sprites/mailbox-down.webp", "image/webp"),
    "/assets/sprites/mailbox-up.webp": ("assets/sprites/mailbox-up.webp", "image/webp"),
    "/assets/sprites/windmill-blades.webp": ("assets/sprites/windmill-blades.webp", "image/webp"),
    "/audio/sheep-baa.mp3": ("audio/sheep-baa.mp3", "audio/mpeg"),
    "/audio/dog-bark.mp3": ("audio/dog-bark.mp3", "audio/mpeg"),
    "/audio/whistle.mp3": ("audio/whistle.mp3", "audio/mpeg"),
}

SKIN_ASSET_FILES: tuple[str, ...] = (
    "backdrop-day.webp",
    "backdrop-night.webp",
    "backdrop-fg-mask-day.webp",
    "backdrop-fg-mask-night.webp",
    "sprites/sheep-sheet.webp",
    "sprites/collie-sheet.webp",
    "sprites/husky-sheet.webp",
    "sprites/sheep-graze.webp",
    "sprites/sheep-lie.webp",
    "sprites/sheep-rest.webp",
    "sprites/collie-sleep.webp",
    "sprites/mailbox-down.webp",
    "sprites/mailbox-up.webp",
    "sprites/windmill-blades.webp",
)
REGISTERED_SKINS: tuple[str, ...] = ("shanshui",)
SKIN_EXTRA_ASSET_FILES: dict[str, tuple[str, ...]] = {
    "shanshui": (
        "sprites/pet-crane.webp",
        "sprites/pet-swordsman.webp",
        "sprites/pet-angler.webp",
        "sprites/pet-panda.webp",
    ),
}
for _skin_id in REGISTERED_SKINS:
    for _rel in SKIN_ASSET_FILES + SKIN_EXTRA_ASSET_FILES.get(_skin_id, ()):
        ASSETS[f"/assets/skins/{_skin_id}/{_rel}"] = (f"assets/skins/{_skin_id}/{_rel}", "image/webp")

COMPRESSIBLE_PREFIXES = ("text/", "image/svg+xml", "application/json")
LOCATION_BODY_MAX_BYTES = 16 * 1024


def _accepts_gzip(header_val: str | None) -> bool:
    if not header_val:
        return False
    for part in header_val.lower().split(","):
        token = part.strip()
        if not token:
            continue
        name, *params = token.split(";")
        if name.strip() == "gzip":
            for p in params:
                kv = p.strip().split("=", 1)
                if len(kv) == 2 and kv[0].strip() == "q":
                    try:
                        if float(kv[1].strip()) <= 0.0:
                            return False
                    except ValueError:
                        pass
            return True
    return False


def _parse_http_origin(raw: str) -> tuple[str, str, str] | None:
    """Validate an Origin header value and return (normalized_origin, netloc_lower, hostname_lower)."""
    s = (raw or "").strip()
    if not s or s.lower() == "null":
        return None
    parts = urlsplit(s)
    scheme = parts.scheme.lower()
    if scheme not in ("http", "https"):
        return None
    if not parts.netloc or parts.username is not None or parts.password is not None:
        return None
    if parts.path not in ("", "/") or parts.query or parts.fragment:
        return None
    if parts.path == "/":
        return None
    hostname = (parts.hostname or "").lower()
    if not hostname:
        return None
    netloc = parts.netloc.lower()
    return f"{scheme}://{netloc}", netloc, hostname


def _parse_http_referer_origin(raw: str) -> tuple[str, str, str] | None:
    """Extract (normalized_origin, netloc_lower, hostname_lower) from a Referer URL."""
    s = (raw or "").strip()
    if not s:
        return None
    parts = urlsplit(s)
    scheme = parts.scheme.lower()
    if scheme not in ("http", "https"):
        return None
    if not parts.netloc or parts.username is not None or parts.password is not None:
        return None
    hostname = (parts.hostname or "").lower()
    if not hostname:
        return None
    netloc = parts.netloc.lower()
    return f"{scheme}://{netloc}", netloc, hostname


def _is_lan_or_loopback_host(hostname: str) -> bool:
    h = (hostname or "").strip().lower().strip("[]")
    if not h:
        return False
    if h == "localhost" or h.endswith(".local"):
        return True
    try:
        ip = ipaddress.ip_address(h)
        return bool(ip.is_loopback or ip.is_private or ip.is_link_local)
    except ValueError:
        return False


def _allowed_proxy_hosts(host: str, x_forwarded_host: str | None, forwarded: str | None) -> set[str]:
    allowed: set[str] = set()
    if host:
        allowed.add(host.strip().lower())
    if x_forwarded_host:
        for item in x_forwarded_host.split(","):
            cand = item.strip().lower()
            if cand and " " not in cand and "/" not in cand:
                allowed.add(cand)
    if forwarded:
        for m in re.finditer(r'(?:^|[;,\s])host=("?)([^";,\s]+)\1', forwarded, re.I):
            cand = m.group(2).strip().lower()
            if cand and "/" not in cand:
                allowed.add(cand)
    return allowed


def _etag_matches(if_none_match: str | None, etag: str) -> bool:
    if not if_none_match:
        return False
    raw = if_none_match.strip()
    if raw == "*":
        return True
    for candidate in raw.split(","):
        c = candidate.strip()
        if c == etag or (c.startswith("W/") and c[2:].strip() == etag):
            return True
    return False


_SINGLE_BYTE_RANGE_RE = re.compile(r"^bytes\s*=\s*(\d*)\s*-\s*(\d*)$", re.I)


def _parse_single_byte_range(
    range_header: str | None, total_len: int
) -> tuple[str, int, int] | None:
    """Parse a single-range HTTP Range header (`bytes=start-end`, `bytes=start-`, `bytes=-suffix`).

    Returns:
      - `("range", start, end)` (inclusive indices) when satisfiable,
      - `("unsatisfiable", 0, 0)` when syntactically valid but out of bounds (HTTP 416),
      - `None` when absent, multi-range, non-bytes unit, or syntactically invalid (caller serves 200).
    """
    if not range_header:
        return None
    raw = range_header.strip()
    if not raw or "," in raw:
        return None
    m = _SINGLE_BYTE_RANGE_RE.fullmatch(raw)
    if not m:
        return None
    start_s, end_s = m.group(1), m.group(2)
    if not start_s and not end_s:
        return None
    if total_len <= 0:
        return ("unsatisfiable", 0, 0)
    if not start_s:
        suffix = int(end_s)
        if suffix <= 0:
            return ("unsatisfiable", 0, 0)
        start_idx = max(0, total_len - suffix)
        return ("range", start_idx, total_len - 1)
    start_idx = int(start_s)
    if start_idx >= total_len:
        return ("unsatisfiable", 0, 0)
    if not end_s:
        return ("range", start_idx, total_len - 1)
    end_idx = int(end_s)
    if end_idx < start_idx:
        return ("unsatisfiable", 0, 0)
    return ("range", start_idx, min(end_idx, total_len - 1))


class _StaticAssetCache:
    """Mtime-validated in-memory cache of static bytes, strong ETag, and optional gzip body."""

    def __init__(self, static_dir: Path):
        self._dir = static_dir
        self._lock = threading.Lock()
        self._entries: dict[str, tuple[int, int, bytes, bytes | None, str]] = {}

    def get(self, rel_name: str, kind: str) -> tuple[bytes, bytes | None, str]:
        path = self._dir / rel_name
        st = os.stat(path)
        sig_mtime = st.st_mtime_ns
        sig_size = st.st_size
        with self._lock:
            cached = self._entries.get(rel_name)
            if cached is not None and cached[0] == sig_mtime and cached[1] == sig_size:
                return cached[2], cached[3], cached[4]
        raw = path.read_bytes()
        etag = f'"{hashlib.sha256(raw).hexdigest()[:16]}"'
        gz: bytes | None = None
        if len(raw) > 512 and kind.startswith(COMPRESSIBLE_PREFIXES):
            compressed = gzip.compress(raw, compresslevel=6, mtime=0)
            if len(compressed) < len(raw):
                gz = compressed
        with self._lock:
            self._entries[rel_name] = (sig_mtime, sig_size, raw, gz, etag)
        return raw, gz, etag


class _ExternalAssetCache:
    """Mtime/size-validated LRU-bounded cache for external skin static assets (images & audio)."""

    def __init__(self, max_entries: int = 256, max_bytes: int = 64 * 1024 * 1024):
        self._max_entries = max(1, int(max_entries))
        self._max_bytes = max(1, int(max_bytes))
        self._lock = threading.Lock()
        self._entries: OrderedDict[str, tuple[int, int, bytes, str]] = OrderedDict()
        self._total_bytes: int = 0

    def get(self, path: Path) -> tuple[bytes, str]:
        key = str(path)
        st = os.stat(path)
        if not stat.S_ISREG(st.st_mode) or st.st_size <= 0 or st.st_size > skins_loader.MAX_ASSET_BYTES:
            raise OSError("external skin asset size out of bounds")
        sig_mtime = st.st_mtime_ns
        sig_size = st.st_size
        with self._lock:
            cached = self._entries.get(key)
            if cached is not None and cached[0] == sig_mtime and cached[1] == sig_size:
                self._entries.move_to_end(key)
                return cached[2], cached[3]
        with open(path, "rb") as f:
            raw = f.read(skins_loader.MAX_ASSET_BYTES + 1)
        if not raw or len(raw) > skins_loader.MAX_ASSET_BYTES:
            raise OSError("external skin asset size out of bounds")
        etag = f'"{hashlib.sha256(raw).hexdigest()[:16]}"'
        raw_len = len(raw)
        with self._lock:
            old = self._entries.pop(key, None)
            if old is not None:
                self._total_bytes -= len(old[2])
            if raw_len <= self._max_bytes:
                while self._entries and (
                    len(self._entries) >= self._max_entries
                    or self._total_bytes + raw_len > self._max_bytes
                ):
                    _, evicted = self._entries.popitem(last=False)
                    self._total_bytes -= len(evicted[2])
                self._entries[key] = (sig_mtime, sig_size, raw, etag)
                self._total_bytes += raw_len
        return raw, etag


class RequestError(Exception):
    def __init__(self, status: int, message: str, code: str | None = None):
        self.status = status
        self.code = code
        super().__init__(message)


class Application:
    def __init__(
        self,
        root: Path,
        config: dict,
        instance_id: str,
        env_service: weather_env.EnvironmentService | None = None,
        skins_dir: Path | None = None,
    ):
        self.root = root
        self.config = config
        self.instance_id = instance_id
        self._explicit_skins_dir = Path(skins_dir).expanduser() if skins_dir is not None else None
        if env_service is not None:
            self.env_service = env_service
        else:
            self.env_service = weather_env.EnvironmentService(
                location_file=service.data_root(root) / "location.json",
            )
        self.static_cache = _StaticAssetCache(STATIC)
        self.external_skin_cache = _ExternalAssetCache()
        cfg_obj = self.public_config()
        self._config_json: bytes = json.dumps(cfg_obj, separators=(",", ":")).encode("ascii")
        self._config_etag: str = f'"{hashlib.sha256(self._config_json).hexdigest()[:16]}"'

    def skins_dir(self) -> Path:
        return skins_loader.resolve_skins_dir(self.root, self._explicit_skins_dir)

    def get_skins_catalog_encoded(self) -> tuple[dict, bytes, str]:
        catalog = skins_loader.build_skins_catalog(self.skins_dir())
        encoded = json.dumps(catalog, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        etag = f'"{hashlib.sha256(encoded).hexdigest()[:16]}"'
        return catalog, encoded, etag

    def get_external_skin_asset(self, skin_id: str, rel_asset: str) -> tuple[bytes, str, str] | None:
        resolved = skins_loader.resolve_external_skin_asset(self.skins_dir(), skin_id, rel_asset)
        if resolved is None:
            return None
        target, mime = resolved
        try:
            raw, etag = self.external_skin_cache.get(target)
        except OSError:
            return None
        return raw, mime, etag

    def public_config(self) -> dict:
        return {
            "default_view": self.config.get("default_view", "topic"),
        }

    def get_config_encoded(self) -> tuple[bytes, str]:
        return self._config_json, self._config_etag

    def get_environment_encoded(
        self,
        *,
        lat: float | None = None,
        lon: float | None = None,
        tz_hint: str | None = None,
        force: bool = False,
    ) -> tuple[dict, bytes, str]:
        result = self.env_service.get_environment(lat=lat, lon=lon, tz_hint=tz_hint, force=force)
        encoded = json.dumps(result, separators=(",", ":")).encode("ascii")
        etag = f'"{hashlib.sha256(encoded).hexdigest()[:16]}"'
        return result, encoded, etag

    def search_cities(self, query: str | None, *, limit: int = 8) -> dict:
        return self.env_service.search_cities(query, limit=limit)

    def get_pinned_location(self) -> dict | None:
        return self.env_service.get_pinned_location()

    def set_pinned_location(self, raw: dict) -> dict:
        return self.env_service.set_pinned_location(raw)

    def clear_pinned_location(self) -> None:
        self.env_service.clear_pinned_location()


class PastureHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "collie-pasture"
    sys_version = ""

    def log_message(self, format: str, *args) -> None:  # noqa: A002
        return

    def _one(self, name: str) -> str | None:
        values = self.headers.get_all(name)
        if not values:
            return None
        if len(values) != 1:
            raise RequestError(400, f"重复的请求头 {name}")
        return values[0].strip()

    def _validate_host(self) -> None:
        host = self._one("Host")
        if not host or not re.fullmatch(r"(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?", host, re.I):
            raise RequestError(403, "仅允许本机回环访问")

    def _verify_hub_proxy(self, *, require_pasture_header: bool) -> None:
        site = self._one("Sec-Fetch-Site")
        if site is not None and site != "same-origin":
            raise RequestError(403, "仅接受同源页面的请求")
        if require_pasture_header and self._one("X-Collie-Pasture") != "1":
            raise RequestError(403, "缺少牧场只读请求标记")
        if self._one("X-Forwarded-Prefix") != PREFIX:
            raise RequestError(403, "直连端口不支持内部数据接口，请从已登录的 Hub 打开", "hub_required")
        if not proxy_guard.trusted_hub(self.server.app.root, self.connection):
            raise RequestError(403, "无法核实本机 Hub 代理连接，请从已登录的 Hub 重试", "hub_unverified")

        host = (self._one("Host") or "").lower()
        allowed_hosts = _allowed_proxy_hosts(host, self._one("X-Forwarded-Host"), self._one("Forwarded"))
        origin = self._one("Origin")
        referer = self._one("Referer")

        ref_parsed = None
        if referer is not None:
            ref_parsed = _parse_http_referer_origin(referer)
            if ref_parsed is None:
                raise RequestError(403, "来源页面与牧场不一致")

        if origin is not None:
            orig_parsed = _parse_http_origin(origin)
            if orig_parsed is None:
                raise RequestError(403, "页面来源与牧场不一致")
            orig_norm, orig_netloc, orig_host = orig_parsed
            origin_ok = (
                orig_netloc in allowed_hosts
                or _is_lan_or_loopback_host(orig_host)
                or site == "same-origin"
            )
            if not origin_ok:
                raise RequestError(403, "页面来源与牧场不一致")
            if ref_parsed is not None and ref_parsed[0] != orig_norm:
                raise RequestError(403, "来源页面与牧场不一致")
        elif ref_parsed is not None:
            _, ref_netloc, ref_host = ref_parsed
            ref_ok = (
                ref_netloc in allowed_hosts
                or _is_lan_or_loopback_host(ref_host)
                or site == "same-origin"
            )
            if not ref_ok:
                raise RequestError(403, "来源页面与牧场不一致")

    def _require_hub_proxy(self) -> None:
        self._verify_hub_proxy(require_pasture_header=True)

    def _require_hub_asset_proxy(self) -> None:
        self._verify_hub_proxy(require_pasture_header=False)

    def _headers(
        self,
        status: int,
        kind: str,
        size: int | None,
        extra: dict | None = None,
        *,
        cache_control: str = "no-store",
        csp_override: str | None = None,
    ) -> None:
        scripts = "'self'"
        if kind.startswith("text/html") and self.headers.get_all("X-Forwarded-Prefix") == [PREFIX]:
            opt_hash = _optional_hub_script_hash()
            if opt_hash:
                scripts += " " + opt_hash
        self.send_response(status)
        if kind:
            self.send_header("Content-Type", kind)
        self.send_header("Cache-Control", cache_control)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        csp = csp_override or (
            f"default-src 'none'; script-src {scripts}; style-src 'self'; "
            "connect-src 'self'; img-src 'self' data: blob:; media-src 'self'; base-uri 'none'; "
            "form-action 'none'; frame-ancestors 'self'; object-src 'none'"
        )
        self.send_header("Content-Security-Policy", csp)
        if size is not None:
            self.send_header("Content-Length", str(size))
        for name, value in (extra or {}).items():
            self.send_header(name, value)
        self.send_header("Connection", "close")
        self.close_connection = True
        self.end_headers()

    def send_data(
        self,
        status: int,
        kind: str,
        payload: bytes,
        extra: dict | None = None,
        *,
        cache_control: str = "no-store",
        csp_override: str | None = None,
    ) -> None:
        self._headers(status, kind, len(payload), extra, cache_control=cache_control, csp_override=csp_override)
        if self.command != "HEAD":
            self.wfile.write(payload)

    def send_not_modified(self, etag: str, *, cache_control: str = "no-cache", extra: dict | None = None) -> None:
        hdrs = {"ETag": etag}
        if extra:
            hdrs.update(extra)
        self._headers(304, "", None, hdrs, cache_control=cache_control)

    def send_json(self, value, status: int = 200, extra: dict | None = None) -> None:
        body = json.dumps(value, separators=(",", ":")).encode("ascii")
        self.send_data(status, "application/json; charset=utf-8", body, extra)

    def send_encoded_json(self, body: bytes, etag: str) -> None:
        if _etag_matches(self.headers.get("If-None-Match"), etag):
            self.send_not_modified(etag, cache_control="no-store")
            return
        extra: dict[str, str] = {"ETag": etag}
        payload = body
        if len(body) > 512 and _accepts_gzip(self.headers.get("Accept-Encoding")):
            gz = gzip.compress(body, compresslevel=6, mtime=0)
            if len(gz) < len(body):
                payload = gz
                extra["Content-Encoding"] = "gzip"
                extra["Vary"] = "Accept-Encoding"
        self.send_data(200, "application/json; charset=utf-8", payload, extra, cache_control="no-store")

    def error_json(self, status: int, message: str, code: str | None = None) -> None:
        payload = {"error": message}
        if code:
            payload["code"] = code
        self.send_json(payload, status)

    def target(self) -> tuple[str, dict]:
        raw = self.path
        if len(raw) > 4096 or not raw.startswith("/") or raw.startswith("//") or "#" in raw:
            raise RequestError(400, "请求路径无效")
        if re.search(r"%(?![a-fA-F0-9]{2})", raw):
            raise RequestError(400, "路径编码无效")
        parts = urlsplit(raw)
        path = unquote(parts.path, errors="strict")
        if (
            "\\" in path
            or "\x00" in path
            or re.search(r"%2f|%5c", parts.path, re.I)
            or any(part in (".", "..") for part in path.split("/"))
        ):
            raise RequestError(400, "请求路径无效")
        query = parse_qs(parts.query, keep_blank_values=True, errors="strict", max_num_fields=6)
        if any(len(values) != 1 for values in query.values()):
            raise RequestError(400, "查询参数重复")
        return path, {key: values[0] for key, values in query.items()}

    def _handle_read(self) -> None:
        with contextlib.suppress(BrokenPipeError, ConnectionResetError, TimeoutError):
            try:
                self._validate_host()
                path, query = self.target()
                app: Application = self.server.app
                if path in ASSETS:
                    name, kind = ASSETS[path]
                    raw, gz, etag = app.static_cache.get(name, kind)
                    is_html = kind == "text/html"
                    cache_ctl = "no-store" if is_html else "no-cache"
                    extra: dict[str, str] = {"ETag": etag}
                    if not is_html and _etag_matches(self.headers.get("If-None-Match"), etag):
                        if gz is not None:
                            extra["Vary"] = "Accept-Encoding"
                        self.send_not_modified(etag, cache_control=cache_ctl, extra=extra)
                        return
                    payload = raw
                    if gz is not None:
                        extra["Vary"] = "Accept-Encoding"
                        if _accepts_gzip(self.headers.get("Accept-Encoding")):
                            payload = gz
                            extra["Content-Encoding"] = "gzip"
                    ctype = kind if kind.startswith(("image/", "audio/")) else kind + "; charset=utf-8"
                    self.send_data(200, ctype, payload, extra, cache_control=cache_ctl)
                    return
                if path.startswith("/skins/"):
                    self._require_hub_asset_proxy()
                    rest = path[len("/skins/"):]
                    if "/" not in rest:
                        raise RequestError(404, "未找到此皮肤资源")
                    skin_id, rel_asset = rest.split("/", 1)
                    if not skins_loader.SKIN_ID_RE.fullmatch(skin_id) or skin_id in skins_loader.BUILTIN_SKIN_IDS:
                        raise RequestError(404, "未找到此皮肤资源")
                    ext = Path(rel_asset).suffix.lower()
                    if ext not in skins_loader.ALLOWED_ASSET_MIME:
                        raise RequestError(403, "不允许访问该类型的外部皮肤文件")
                    asset_res = app.get_external_skin_asset(skin_id, rel_asset)
                    if asset_res is None:
                        raise RequestError(404, "未找到此皮肤资源")
                    raw_asset, mime, etag = asset_res
                    is_audio = mime.startswith("audio/")
                    extra = {
                        "ETag": etag,
                        "Cross-Origin-Resource-Policy": "same-origin",
                    }
                    if is_audio:
                        extra["Accept-Ranges"] = "bytes"
                    if _etag_matches(self.headers.get("If-None-Match"), etag):
                        self.send_not_modified(etag, cache_control="no-cache", extra=extra)
                        return
                    skin_csp = (
                        "default-src 'none'; script-src 'none'; style-src 'none'; "
                        "img-src 'self'; media-src 'self'; sandbox"
                    )
                    if is_audio:
                        range_hdr = self.headers.get("Range")
                        if_range = (self.headers.get("If-Range") or "").strip()
                        use_range = bool(range_hdr) and (not if_range or if_range == etag)
                        if use_range:
                            parsed = _parse_single_byte_range(range_hdr, len(raw_asset))
                            if parsed is not None:
                                kind_r, start_idx, end_idx = parsed
                                if kind_r == "unsatisfiable":
                                    extra["Content-Range"] = f"bytes */{len(raw_asset)}"
                                    self.send_data(
                                        416,
                                        mime,
                                        b"",
                                        extra,
                                        cache_control="no-cache",
                                        csp_override=skin_csp,
                                    )
                                    return
                                extra["Content-Range"] = f"bytes {start_idx}-{end_idx}/{len(raw_asset)}"
                                self.send_data(
                                    206,
                                    mime,
                                    raw_asset[start_idx : end_idx + 1],
                                    extra,
                                    cache_control="no-cache",
                                    csp_override=skin_csp,
                                )
                                return
                    self.send_data(
                        200,
                        mime,
                        raw_asset,
                        extra,
                        cache_control="no-cache",
                        csp_override=skin_csp,
                    )
                    return
                if path == "/health":
                    challenge = query.get("challenge", "")
                    if not re.fullmatch(r"[0-9a-f]{32}", challenge):
                        raise RequestError(400, "探针参数无效")
                    proof = hmac.new(
                        app.instance_id.encode("ascii"),
                        challenge.encode("ascii"),
                        hashlib.sha256,
                    ).hexdigest()
                    self.send_json({"proof": proof})
                    return
                if path == "/api/config":
                    self._require_hub_proxy()
                    body, etag = app.get_config_encoded()
                    self.send_encoded_json(body, etag)
                    return
                if path == "/api/skins":
                    self._require_hub_proxy()
                    _, body, etag = app.get_skins_catalog_encoded()
                    self.send_encoded_json(body, etag)
                    return
                if path in ("/api/environment", "/api/weather"):
                    self._require_hub_proxy()
                    try:
                        coords = weather_env.parse_coords(query.get("lat"), query.get("lon"))
                    except ValueError as err:
                        raise RequestError(400, str(err)) from err
                    force = query.get("refresh") == "1"
                    tz_hint = query.get("tz") or None
                    lat = coords[0] if coords else None
                    lon = coords[1] if coords else None
                    _, body, etag = app.get_environment_encoded(
                        lat=lat,
                        lon=lon,
                        tz_hint=tz_hint,
                        force=force,
                    )
                    self.send_encoded_json(body, etag)
                    return
                if path == "/api/city-search":
                    self._require_hub_proxy()
                    q = query.get("q", "")
                    limit_raw = query.get("limit", "8")
                    try:
                        limit = int(limit_raw) if limit_raw.strip() else 8
                    except ValueError as err:
                        raise RequestError(400, "limit 必须为整数") from err
                    if not 1 <= limit <= 12:
                        raise RequestError(400, "limit 需在 1–12 之间")
                    self.send_json(app.search_cities(q, limit=limit))
                    return
                if path == "/api/location":
                    self._require_hub_proxy()
                    self.send_json({"pinned": app.get_pinned_location()})
                    return
                raise RequestError(404, "未找到此页面")
            except RequestError as err:
                self.error_json(err.status, str(err), err.code)
            except Exception:
                self.error_json(500, "服务器内部错误")

    def _read_json_body(self, max_bytes: int = LOCATION_BODY_MAX_BYTES) -> dict:
        ctype = (self._one("Content-Type") or "").split(";", 1)[0].strip().lower()
        if ctype != "application/json":
            raise RequestError(415, "请求须使用 application/json 格式")
        cl_raw = self._one("Content-Length")
        if cl_raw is None or not cl_raw.isdigit():
            raise RequestError(411, "缺少有效的 Content-Length")
        length = int(cl_raw)
        if length <= 0 or length > max_bytes:
            raise RequestError(413 if length > max_bytes else 400, "请求体大小无效")
        raw = self.rfile.read(length)
        if len(raw) != length:
            raise RequestError(400, "请求体读取不完整")
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError) as err:
            raise RequestError(400, "JSON 格式无效") from err
        if not isinstance(parsed, dict):
            raise RequestError(400, "请求体必须为 JSON 对象")
        return parsed

    def _handle_location_post(self) -> None:
        with contextlib.suppress(BrokenPipeError, ConnectionResetError, TimeoutError):
            try:
                self._validate_host()
                path, _ = self.target()
                if path != "/api/location":
                    self.error_json(405, "青青草原后端仅允许对 /api/location 写入本地城市偏好，其他操作须由页面同源直连 Hub")
                    return
                self._require_hub_proxy()
                payload = self._read_json_body()
                app: Application = self.server.app
                if (
                    payload.get("clear") is True
                    or payload.get("action") == "clear"
                    or ("pinned" in payload and payload["pinned"] is None)
                ):
                    app.clear_pinned_location()
                    self.send_json({"ok": True, "pinned": None})
                    return
                city_obj = payload["pinned"] if isinstance(payload.get("pinned"), dict) else payload
                try:
                    saved = app.set_pinned_location(city_obj)
                except ValueError as err:
                    raise RequestError(400, str(err)) from err
                self.send_json({"ok": True, "pinned": saved})
            except RequestError as err:
                self.error_json(err.status, str(err), err.code)
            except Exception:
                self.error_json(500, "服务器内部错误")

    def _handle_location_delete(self) -> None:
        with contextlib.suppress(BrokenPipeError, ConnectionResetError, TimeoutError):
            try:
                self._validate_host()
                path, _ = self.target()
                if path != "/api/location":
                    self.error_json(405, "青青草原后端仅允许对 /api/location 清除本地城市偏好，其他操作须由页面同源直连 Hub")
                    return
                self._require_hub_proxy()
                app: Application = self.server.app
                app.clear_pinned_location()
                self.send_json({"ok": True, "pinned": None})
            except RequestError as err:
                self.error_json(err.status, str(err), err.code)
            except Exception:
                self.error_json(500, "服务器内部错误")

    def _reject_write(self) -> None:
        with contextlib.suppress(BrokenPipeError, ConnectionResetError, TimeoutError):
            self.error_json(405, "青青草原后端仅提供只读服务，所有操作须由页面同源直连 Hub")

    def do_GET(self) -> None:
        self._handle_read()

    def do_HEAD(self) -> None:
        self._handle_read()

    def do_POST(self) -> None:
        self._handle_location_post()

    def do_PUT(self) -> None:
        self._reject_write()

    def do_PATCH(self) -> None:
        self._reject_write()

    def do_DELETE(self) -> None:
        self._handle_location_delete()


class PastureServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, address: tuple[str, int], app: Application):
        self.app = app
        super().__init__(address, PastureHandler)


def serve(root: Path, config: dict, instance_id: str, ready: Callable[[int], None]) -> None:
    if config.get("host") != "127.0.0.1":
        raise ValueError("仅允许监听 127.0.0.1")
    app = Application(root, config, instance_id)
    httpd = PastureServer(("127.0.0.1", int(config.get("port", 0))), app)
    bound_port = httpd.server_address[1]
    try:
        ready(bound_port)
        httpd.serve_forever(poll_interval=0.5)
    finally:
        httpd.server_close()

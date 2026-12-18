"""Loopback HTTP server for collie-pasture.

Responsibilities:
  1. Serve static frontend assets with strict CSP & security headers.
  2. Answer /health?challenge=... HMAC probes for fail-closed status.py.
  3. Serve proxy_guard-verified plugin endpoints:
     - GET /api/config (plugin view preferences)
     - GET /api/usage-rank (read-only local 127.0.0.1 usage-rank?team=0 proxy with
       60s TTL cache, 1.5s timeout, sanitized single-user fields, graceful fallback).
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
import http.client
import ipaddress
import json
import os
import re
import socket
import sys
import threading
import time
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

import proxy_guard
import service
import weather_env

STATIC = Path(__file__).resolve().with_name("static")
PREFIX = "/plugins/collie-pasture"
# Exact SHA-256 of the URL-rewriting script injected by Collie Hub proxy for /plugins/collie-pasture.
HUB_SCRIPT_HASH = "'sha256-gnQHPKhsLo+O09enOE28qkcpj90uTzEhpvTnzk6b4KY='"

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
    "/renderer.js": ("renderer.js", "text/javascript"),
    "/actions.js": ("actions.js", "text/javascript"),
    "/sound.js": ("sound.js", "text/javascript"),
    "/markdown.js": ("markdown.js", "text/javascript"),
    "/drawer.js": ("drawer.js", "text/javascript"),
    "/app.js": ("app.js", "text/javascript"),
    "/icon.svg": ("icon.svg", "image/svg+xml"),
    "/assets/backdrop-day.webp": ("assets/backdrop-day.webp", "image/webp"),
    "/assets/backdrop-night.webp": ("assets/backdrop-night.webp", "image/webp"),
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
    "/assets/sprites/collie-stand.png": ("assets/sprites/collie-stand.png", "image/png"),
    "/assets/sprites/collie-run.png": ("assets/sprites/collie-run.png", "image/png"),
    "/assets/sprites/collie-sleep.png": ("assets/sprites/collie-sleep.png", "image/png"),
    "/assets/sprites/sheep-graze.png": ("assets/sprites/sheep-graze.png", "image/png"),
    "/assets/sprites/sheep-walk.png": ("assets/sprites/sheep-walk.png", "image/png"),
    "/assets/sprites/sheep-rest.png": ("assets/sprites/sheep-rest.png", "image/png"),
    "/assets/sprites/sheep-lie.png": ("assets/sprites/sheep-lie.png", "image/png"),
    "/assets/sprites/sheep-sheet.png": ("assets/sprites/sheep-sheet.png", "image/png"),
    "/assets/sprites/collie-sheet.png": ("assets/sprites/collie-sheet.png", "image/png"),
    "/assets/sprites/husky-sheet.png": ("assets/sprites/husky-sheet.png", "image/png"),
    "/assets/sprites/mailbox-down.png": ("assets/sprites/mailbox-down.png", "image/png"),
    "/assets/sprites/mailbox-up.png": ("assets/sprites/mailbox-up.png", "image/png"),
    "/assets/sprites/signpost.png": ("assets/sprites/signpost.png", "image/png"),
    "/assets/sprites/windmill-blades.png": ("assets/sprites/windmill-blades.png", "image/png"),
    "/audio/sheep-baa.mp3": ("audio/sheep-baa.mp3", "audio/mpeg"),
    "/audio/dog-bark.mp3": ("audio/dog-bark.mp3", "audio/mpeg"),
    "/audio/whistle.mp3": ("audio/whistle.mp3", "audio/mpeg"),
}

COMPRESSIBLE_PREFIXES = ("text/", "image/svg+xml", "application/json")
USAGE_RANK_CACHE_TTL = 60.0
USAGE_RANK_TIMEOUT = 1.5
USAGE_RANK_MAX_BYTES = 2 * 1024 * 1024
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


class RequestError(Exception):
    def __init__(self, status: int, message: str, code: str | None = None):
        self.status = status
        self.code = code
        super().__init__(message)


def sanitize_usage_rank(raw: dict) -> dict:
    """Extract only single-user, non-sensitive telemetry from usage-rank?team=0."""
    if not isinstance(raw, dict):
        return {"available": False, "reason": "invalid_payload"}

    windows = raw.get("windows") if isinstance(raw.get("windows"), dict) else {}
    week = windows.get("week") if isinstance(windows.get("week"), dict) else {}
    win14 = windows.get("14d") if isinstance(windows.get("14d"), dict) else {}
    daily_raw = raw.get("daily_14") if isinstance(raw.get("daily_14"), list) else []

    daily_14 = []
    for item in daily_raw[-14:]:
        if not isinstance(item, dict):
            continue
        inp = int(item.get("input_tokens") or 0)
        out = int(item.get("output_tokens") or 0)
        cache = int(item.get("cache_read_tokens") or 0)
        daily_14.append({
            "date": str(item.get("date") or "")[:16],
            "label": str(item.get("label") or "")[:16],
            "weekday": str(item.get("weekday") or "")[:8],
            "turns": int(item.get("turns") or 0),
            "peak": int(item.get("peak") or 0),
            "hours": round(float(item.get("hours") or 0.0), 1),
            "completed_tasks": int(item.get("completed_tasks") or 0),
            "input_tokens": inp,
            "output_tokens": out,
            "cache_read_tokens": cache,
            "total_tokens": inp + out + cache,
        })

    today_row = daily_14[-1] if daily_14 else {}
    rhythm = week.get("rhythm") if isinstance(week.get("rhythm"), dict) else {}
    hourly_src = rhythm.get("hourly_turns") if isinstance(rhythm.get("hourly_turns"), list) else week.get("hourly_turns")
    hourly_turns = [int(x or 0) for x in (hourly_src or [])[:24]]
    while len(hourly_turns) < 24:
        hourly_turns.append(0)

    models = []
    for m in (week.get("models") or [])[:8]:
        if not isinstance(m, dict):
            continue
        models.append({
            "name": str(m.get("name") or "")[:64],
            "pct": int(m.get("pct") or 0),
            "exact_pct": round(float(m.get("exact_pct") or m.get("pct") or 0), 1),
            "turns": int(m.get("turns") or 0),
            "input_tokens": int(m.get("input_tokens") or 0),
            "output_tokens": int(m.get("output_tokens") or 0),
            "cache_read_tokens": int(m.get("cache_read_tokens") or 0),
            "p50_sec": round(float(m["p50_sec"]), 1) if m.get("p50_sec") is not None else None,
        })

    engines = []
    for e in (week.get("engines") or [])[:8]:
        if not isinstance(e, dict):
            continue
        engines.append({
            "key": str(e.get("key") or "")[:32],
            "name": str(e.get("name") or "")[:48],
            "pct": int(e.get("pct") or 0),
            "turns": int(e.get("turns") or 0),
            "input_tokens": int(e.get("input_tokens") or 0),
            "output_tokens": int(e.get("output_tokens") or 0),
            "cache_read_tokens": int(e.get("cache_read_tokens") or 0),
            "active_hours": round(float(e.get("active_hours") or 0.0), 1),
        })

    def _window_summary(w: dict) -> dict:
        inp = int(w.get("input_tokens") or 0)
        out = int(w.get("output_tokens") or 0)
        cache = int(w.get("cache_read_tokens") or 0)
        total = int(w.get("total_tokens") or (inp + out + cache))
        return {
            "input_tokens": inp,
            "output_tokens": out,
            "cache_read_tokens": cache,
            "total_tokens": total,
            "turns": int(w.get("turns") or 0),
            "peak": int(w.get("peak") or 0),
            "worker_ok_pct": round(float(w["worker_ok_pct"]), 1) if w.get("worker_ok_pct") is not None else None,
            "worker_p50_sec": round(float(w["worker_p50_sec"]), 1) if w.get("worker_p50_sec") is not None else None,
            "completed_tasks": int(w.get("completed_tasks") or 0),
            "active_days": int(w.get("active_days") or 0),
        }

    return {
        "available": True,
        "generated_at": str(raw.get("generated_at") or "")[:40],
        "today": today_row,
        "week": _window_summary(week),
        "days14": _window_summary(win14),
        "hourly_turns": hourly_turns,
        "peak_hour": rhythm.get("peak_hour"),
        "peak_window": str(rhythm.get("peak_window") or "")[:32],
        "models": models,
        "engines": engines,
        "daily_14": daily_14,
    }


def fetch_local_usage_rank(port: int, timeout: float = USAGE_RANK_TIMEOUT) -> dict:
    """Fetch local 127.0.0.1 usage-rank dashboard with team=0 (strictly loopback, read-only)."""
    if type(port) is not int or not 1024 <= port <= 65535:
        return {"available": False, "reason": "disabled"}
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        conn.request("GET", "/api/dashboard?team=0", headers={"Accept": "application/json"})
        resp = conn.getresponse()
        if resp.status != 200:
            return {"available": False, "reason": f"http_{resp.status}"}
        body = resp.read(USAGE_RANK_MAX_BYTES + 1)
        if len(body) > USAGE_RANK_MAX_BYTES:
            return {"available": False, "reason": "payload_too_large"}
        data = json.loads(body.decode("utf-8"))
        return sanitize_usage_rank(data)
    except (OSError, ValueError, TimeoutError, http.client.HTTPException):
        return {"available": False, "reason": "offline"}
    finally:
        conn.close()


class Application:
    def __init__(
        self,
        root: Path,
        config: dict,
        instance_id: str,
        fetcher: Callable[[int], dict] | None = None,
        env_service: weather_env.EnvironmentService | None = None,
    ):
        self.root = root
        self.config = config
        self.instance_id = instance_id
        self._fetcher = fetcher or fetch_local_usage_rank
        if env_service is not None:
            self.env_service = env_service
        else:
            self.env_service = weather_env.EnvironmentService(
                location_file=service.data_root(root) / "location.json",
            )
        self._cache_lock = threading.Lock()
        self._fetch_lock = threading.Lock()
        self._usage_cache: dict | None = None
        self._usage_json: bytes | None = None
        self._usage_etag: str = ""
        self._usage_cached_at: float = 0.0
        self.static_cache = _StaticAssetCache(STATIC)
        cfg_obj = self.public_config()
        self._config_json: bytes = json.dumps(cfg_obj, separators=(",", ":")).encode("ascii")
        self._config_etag: str = f'"{hashlib.sha256(self._config_json).hexdigest()[:16]}"'

    def public_config(self) -> dict:
        return {
            "default_view": self.config.get("default_view", "topic"),
            "usage_rank_enabled": bool(self.config.get("usage_rank_port", 0)),
        }

    def get_config_encoded(self) -> tuple[bytes, str]:
        return self._config_json, self._config_etag

    def get_usage_rank(self, *, force: bool = False) -> dict:
        data, _, _ = self.get_usage_rank_encoded(force=force)
        return data

    def get_usage_rank_encoded(self, *, force: bool = False) -> tuple[dict, bytes, str]:
        port = self.config.get("usage_rank_port", 0)
        if not port:
            res = {"available": False, "reason": "disabled"}
            raw = b'{"available":false,"reason":"disabled"}'
            return res, raw, '"disabled"'
        now = time.monotonic()
        with self._cache_lock:
            if not force and self._usage_cache is not None and self._usage_json is not None and (now - self._usage_cached_at) < USAGE_RANK_CACHE_TTL:
                return self._usage_cache, self._usage_json, self._usage_etag
        with self._fetch_lock:
            now = time.monotonic()
            with self._cache_lock:
                if not force and self._usage_cache is not None and self._usage_json is not None and (now - self._usage_cached_at) < USAGE_RANK_CACHE_TTL:
                    return self._usage_cache, self._usage_json, self._usage_etag
            result = self._fetcher(port)
            encoded = json.dumps(result, separators=(",", ":")).encode("ascii")
            etag = f'"{hashlib.sha256(encoded).hexdigest()[:16]}"'
            with self._cache_lock:
                self._usage_cache = result
                self._usage_json = encoded
                self._usage_etag = etag
                self._usage_cached_at = time.monotonic()
            return result, encoded, etag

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

    def _require_hub_proxy(self) -> None:
        site = self._one("Sec-Fetch-Site")
        if site is not None and site != "same-origin":
            raise RequestError(403, "仅接受同源页面的请求")
        if self._one("X-Collie-Pasture") != "1":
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

    def _headers(self, status: int, kind: str, size: int | None, extra: dict | None = None, *, cache_control: str = "no-store") -> None:
        scripts = "'self'"
        if kind.startswith("text/html") and self.headers.get_all("X-Forwarded-Prefix") == [PREFIX]:
            scripts += " " + HUB_SCRIPT_HASH
        self.send_response(status)
        if kind:
            self.send_header("Content-Type", kind)
        self.send_header("Cache-Control", cache_control)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header(
            "Content-Security-Policy",
            f"default-src 'none'; script-src {scripts}; style-src 'self'; "
            "connect-src 'self'; img-src 'self' data: blob:; media-src 'self'; base-uri 'none'; "
            "form-action 'none'; frame-ancestors 'self'; object-src 'none'",
        )
        if size is not None:
            self.send_header("Content-Length", str(size))
        for name, value in (extra or {}).items():
            self.send_header(name, value)
        self.send_header("Connection", "close")
        self.close_connection = True
        self.end_headers()

    def send_data(self, status: int, kind: str, payload: bytes, extra: dict | None = None, *, cache_control: str = "no-store") -> None:
        self._headers(status, kind, len(payload), extra, cache_control=cache_control)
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
                if path == "/api/usage-rank":
                    self._require_hub_proxy()
                    force = query.get("refresh") == "1"
                    _, body, etag = app.get_usage_rank_encoded(force=force)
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

#!/usr/bin/env python3
"""Zero-dependency transparent reverse proxy + read-only telemetry server for Collie `task-radar`.

Pure Python standard library only (`ThreadingHTTPServer`, runs cleanly under `python3 -I`).
- Strictly binds to `127.0.0.1` (default port `17799`).
- Strictly read-only towards `~/.collie/herd.db` and `~/.collie/router/memory/tasks/*.md`.
- Local exclusive namespace `/_task_radar/*`:
  - `/_task_radar/health` (and `/_task_radar/api/health`)
  - `/_task_radar/api/snapshot`
  - `/_task_radar/api/stream` (SSE 1.5s active push + 5s idle backoff)
  - `/_task_radar/sidebar.html`
  - `/_task_radar/static/*` (and `/_task_radar/<asset>` for relative sidebar assets)
- Transparently reverse-proxies all other requests (HTTP + zero-buffered SSE + WebSocket/Upgrade)
  to `upstream_url` (default `"auto"`, automatically chaining with any verified running loopback
  Collie UI proxy plugin and falling back to `fallback_upstream_url` `http://127.0.0.1:7788`,
  with loop protection via `X-Task-Radar-Hop` and `X-Task-Radar-Origin`).
- Injects a single `<script src="/_task_radar/static/inject.js" defer></script>` before `</body>`
  ONLY on root HTML responses (`/` or `/index.html`, `200`, `text/html`, without `?native=1`).
- Supports `--start-service`, `--stop-service`, `--restart-service`, and `--serve`
  with verified PID ownership and zero-residue clean shutdown.
"""

from __future__ import annotations

import argparse
import gzip
import http.client
import json
import mimetypes
import os
import re
import select
import signal
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import uuid
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple, Union
from urllib.parse import parse_qs, quote, unquote, urlsplit

# Support `python3 -I` isolated mode where script directory is omitted from sys.path
_SCRIPT_DIR = Path(__file__).resolve().parent
if str(_SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPT_DIR))

import collector  # noqa: E402
import runtime_probe  # noqa: E402

__version__ = "0.9.6"
PLUGIN_VERSION = __version__
PLUGIN_ID = "task-radar"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 17799
AUTO_UPSTREAM_VALUE = "auto"
DEFAULT_UPSTREAM_URL = "http://127.0.0.1:7788"
DEFAULT_FALLBACK_UPSTREAM_URL = "http://127.0.0.1:7788"

LOOP_HOP_HEADER = "X-Task-Radar-Hop"
LOOP_ORIGIN_HEADER = "X-Task-Radar-Origin"
SELF_MARKER_HEADER = "X-Task-Radar-Self"
MAX_PROXY_HOPS = 2
HARD_LOOP_ABORT_HOPS = 4
AUTO_PROBE_TIMEOUT_SEC = 0.45
AUTO_DISCOVERY_BUDGET_SEC = 2.0
AUTO_PROBE_MAX_BYTES = 262144
_COLLIE_HUB_SHELL_PATTERNS = (
    re.compile(rb'id=["\']side-full["\']', re.IGNORECASE),
    re.compile(rb'id=["\']nav-collie["\']', re.IGNORECASE),
    re.compile(rb'id=["\']nav-auto["\']', re.IGNORECASE),
    re.compile(rb'id=["\']side-plugins["\']', re.IGNORECASE),
)

DEFAULT_ACTIVE_INTERVAL = 1.5
DEFAULT_IDLE_INTERVAL = 5.0
DEFAULT_IDLE_AFTER_POLLS = 4
DEFAULT_HEARTBEAT_SEC = 15.0
DEFAULT_LOOKBACK_DAYS = 7

INTERNAL_PREFIX = "/_task_radar"
EXPECTED_PROXY_PREFIX = f"/plugins/{PLUGIN_ID}"
STATIC_NO_STORE_CACHE_CONTROL = "no-store, no-cache, must-revalidate"
INJECT_SCRIPT_BASE = "/_task_radar/static/inject.js"
INJECT_SCRIPT_SRC = f"{INJECT_SCRIPT_BASE}?v={PLUGIN_VERSION}"
INJECT_TAG_BYTES = f'\n<script src="{INJECT_SCRIPT_SRC}" defer></script>\n'.encode("utf-8")
_SIDEBAR_ASSET_VERSION_RE = re.compile(
    rb'(\./(?:sidebar\.css|physics_engine\.js|sidebar\.js))(?:\?v=[^"\'\s<>]*)?'
)

LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
SAFE_HTTP_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})
MAX_REQUEST_BODY_BYTES = 16 * 1024 * 1024
REQUEST_HEADER_TIMEOUT = 15.0
REQUEST_BODY_TIMEOUT = 15.0
UPSTREAM_CONNECT_TIMEOUT = 4.0
UPSTREAM_HTTP_TIMEOUT = 30.0

HOP_BY_HOP_HEADERS = frozenset(
    {
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailers",
        "transfer-encoding",
        "upgrade",
    }
)

STRIP_FORWARD_HEADERS = frozenset(
    {
        "x-forwarded-prefix",
        "x-forwarded-for",
        "x-forwarded-host",
        "x-forwarded-proto",
        "forwarded",
    }
)

HEAD_OPEN_RE = re.compile(rb"<head\b[^>]*>", re.IGNORECASE)
BODY_CLOSE_RE = re.compile(rb"</body\s*>", re.IGNORECASE)
NON_IDEMPOTENT_METHODS = frozenset({"POST", "PUT", "DELETE", "PATCH"})

mimetypes.add_type("text/javascript; charset=utf-8", ".js")
mimetypes.add_type("text/css; charset=utf-8", ".css")
mimetypes.add_type("image/svg+xml", ".svg")
mimetypes.add_type("application/json; charset=utf-8", ".json")


def _home_dir() -> Path:
    return Path(os.environ.get("HOME") or str(Path.home())).expanduser()


def _collie_dir(home: Optional[Path] = None) -> Path:
    raw = os.environ.get("COLLIE_HOME") or os.environ.get("COLLIE_DIR")
    if raw:
        return Path(raw).expanduser()
    return (home or _home_dir()) / ".collie"


def _default_data_dir(home: Optional[Path] = None) -> Path:
    return _collie_dir(home) / PLUGIN_ID


def _load_config(data_dir: Path) -> Dict[str, Any]:
    cfg_path = Path(os.environ.get("COLLIE_CONFIG_FILE") or str(data_dir / "config.json"))
    if not cfg_path.is_file():
        return {}
    try:
        loaded = json.loads(cfg_path.read_text(encoding="utf-8"))
        return loaded if isinstance(loaded, dict) else {}
    except Exception:
        return {}


def _resolve_port(cfg: Dict[str, Any], override: Optional[int] = None) -> int:
    if override is not None:
        if 0 <= override <= 65535:
            return int(override)
        raise ValueError(f"invalid port: {override}")
    try:
        p = int(cfg.get("listen_port", DEFAULT_PORT))
        return p if 1024 <= p <= 65535 else DEFAULT_PORT
    except (ValueError, TypeError):
        return DEFAULT_PORT


def _resolve_float(cfg: Dict[str, Any], key: str, default: float, lo: float, hi: float) -> float:
    try:
        val = float(cfg.get(key, default))
        return val if lo <= val <= hi else default
    except (ValueError, TypeError):
        return default


def _parse_allowed_origin_ports(raw: Any) -> Tuple[int, ...]:
    """Parse an explicit optional list of loopback origin ports (default empty -> same-origin only)."""
    if not raw or not isinstance(raw, (list, tuple, set)):
        return ()
    ports: Set[int] = set()
    for item in raw:
        try:
            p = int(item)
            if 1 <= p <= 65535:
                ports.add(p)
        except (ValueError, TypeError):
            continue
    return tuple(sorted(ports))


def _resolve_int(cfg: Dict[str, Any], key: str, default: int, lo: int, hi: int) -> int:
    try:
        val = int(cfg.get(key, default))
        return val if lo <= val <= hi else default
    except (ValueError, TypeError):
        return default


def is_auto_upstream(raw_url: Optional[str]) -> bool:
    """Return True when `upstream_url` explicitly requests automatic loopback chaining."""
    if raw_url is None:
        return False
    s = str(raw_url).strip().lower()
    return s == "" or s == AUTO_UPSTREAM_VALUE


def validate_strict_loopback_http_url(raw_url: Any) -> Optional[Tuple[str, int, str]]:
    """Strictly validate an `http://` loopback-only URL without falling back to any default.

    Returns `(norm_host, port, normalized_url)` ONLY for valid `http://` URLs targeting
    `127.0.0.1`, `localhost`, or `[::1]` with no embedded credentials; returns `None` otherwise.
    """
    if not isinstance(raw_url, str):
        return None
    raw = raw_url.strip()
    if not raw or any(ch.isspace() or ord(ch) < 0x20 for ch in raw):
        return None
    try:
        parsed = urlsplit(raw)
        scheme = (parsed.scheme or "").lower()
        host = (parsed.hostname or "").lower()
        port = parsed.port if parsed.port is not None else 80
    except ValueError:
        return None
    if scheme != "http" or host not in LOOPBACK_HOSTS:
        return None
    if parsed.username is not None or parsed.password is not None:
        return None
    if not (1 <= port <= 65535):
        return None
    norm_host = "127.0.0.1" if host == "localhost" else host
    url_host = f"[{norm_host}]" if ":" in norm_host else norm_host
    return norm_host, port, f"http://{url_host}:{port}"


def parse_loopback_upstream(
    raw_url: Optional[str],
    default_url: str = DEFAULT_UPSTREAM_URL,
) -> Tuple[str, int, str]:
    """Parse and sanitize a loopback-only HTTP upstream URL (strips credentials/query/fragment)."""
    raw = (raw_url or default_url or "").strip()
    validated = validate_strict_loopback_http_url(raw)
    if validated is not None:
        return validated
    parsed_def = urlsplit(default_url)
    def_host = (parsed_def.hostname or "127.0.0.1").lower()
    def_port = parsed_def.port or 7788
    def_url_host = f"[{def_host}]" if ":" in def_host else def_host
    return def_host, def_port, f"http://{def_url_host}:{def_port}"


def _is_within_dir(path: Path, root: Path) -> bool:
    try:
        resolved = path.resolve()
        resolved_root = root.resolve()
        return resolved == resolved_root or str(resolved).startswith(str(resolved_root) + os.sep)
    except OSError:
        return False


def _read_json_file_inside(path: Path, root: Path) -> Optional[Dict[str, Any]]:
    if not _is_within_dir(path, root) or not path.is_file():
        return None
    try:
        raw = path.read_text(encoding="utf-8")
        obj = json.loads(raw)
        return obj if isinstance(obj, dict) else None
    except Exception:
        return None


def _read_collie_addr_port(collie_dir: Path) -> Optional[int]:
    """Read native Collie Hub loopback port from `${COLLIE_DIR}/addr` if present."""
    addr_file = collie_dir / "addr"
    if not _is_within_dir(addr_file, collie_dir) or not addr_file.is_file():
        return None
    try:
        raw = addr_file.read_text(encoding="utf-8", errors="ignore").strip()
    except OSError:
        return None
    if not raw:
        return None
    candidate = raw if "://" in raw else f"http://{raw}"
    parsed = validate_strict_loopback_http_url(candidate)
    return parsed[1] if parsed is not None else None


def _read_collie_plugin_discovery_state(collie_dir: Path) -> Tuple[str, Set[str]]:
    """Read Collie's `default_web_plugin` and disabled plugin IDs strictly read-only.

    Inspects `${COLLIE_DIR}/herd.db` (`kv.settings`, opened with `mode=ro` + `PRAGMA query_only=ON`)
    first, then falls back to optional `${COLLIE_DIR}/plugins-state.json` / `${COLLIE_DIR}/config.json`.
    """
    default_web = ""
    disabled: Set[str] = set()

    db_path = collie_dir / "herd.db"
    if _is_within_dir(db_path, collie_dir) and db_path.is_file():
        conn: Optional[sqlite3.Connection] = None
        try:
            uri = f"file:{quote(str(db_path.resolve()), safe='/')}?mode=ro"
            conn = sqlite3.connect(uri, uri=True, timeout=0.5)
            conn.execute("PRAGMA query_only = ON")
            conn.execute("PRAGMA busy_timeout = 500")
            row = conn.execute("SELECT v FROM kv WHERE k = 'settings'").fetchone()
            if row and row[0]:
                settings = json.loads(row[0])
                if isinstance(settings, dict):
                    dw = str(settings.get("default_web_plugin") or settings.get("default_web") or "").strip()
                    if dw:
                        default_web = dw
                    raw_dis = settings.get("disabled_plugins")
                    if isinstance(raw_dis, list):
                        for item in raw_dis:
                            s = str(item or "").strip()
                            if s:
                                disabled.add(s)
        except Exception:
            pass
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    for state_name in ("plugins-state.json", "config.json"):
        st = _read_json_file_inside(collie_dir / state_name, collie_dir)
        if not st:
            continue
        if not default_web:
            dw = str(st.get("default_web_plugin") or st.get("default_web") or "").strip()
            if dw:
                default_web = dw
        raw_dis = st.get("disabled") or st.get("disabled_plugins")
        if isinstance(raw_dis, list):
            for item in raw_dis:
                s = str(item or "").strip()
                if s:
                    disabled.add(s)
        plugins_map = st.get("plugins") if isinstance(st.get("plugins"), dict) else st
        if isinstance(plugins_map, dict):
            for pid, pinfo in plugins_map.items():
                if not isinstance(pid, str) or not isinstance(pinfo, dict):
                    continue
                if pinfo.get("enabled") is False or pinfo.get("disabled") is True:
                    disabled.add(pid.strip())

    return default_web, disabled


def _extract_loopback_port_url(raw_port: Any) -> Optional[str]:
    if isinstance(raw_port, bool):
        return None
    try:
        p = int(raw_port)
    except (ValueError, TypeError):
        return None
    if 1024 <= p <= 65535:
        return f"http://127.0.0.1:{p}"
    return None


def _resolve_plugin_config_path(
    collie_dir: Path,
    plugin_id: str,
    raw_config_file: Any,
) -> Optional[Path]:
    default_cfg = collie_dir / plugin_id / "config.json"
    if isinstance(raw_config_file, str) and raw_config_file.strip():
        expanded = raw_config_file.strip()
        expanded = expanded.replace("${COLLIE_DIR}", str(collie_dir)).replace("${COLLIE_HOME}", str(collie_dir))
        if expanded.startswith("~/.collie/"):
            expanded = str(collie_dir / expanded[len("~/.collie/") :])
        cand = Path(expanded)
        if cand.is_absolute() and _is_within_dir(cand, collie_dir):
            return cand
    return default_cfg if _is_within_dir(default_cfg, collie_dir) else None


def _collect_plugin_loopback_candidates(
    collie_dir: Path,
    plugin_id: str,
    manifest: Dict[str, Any],
) -> List[Tuple[str, int, str]]:
    """Collect strict loopback HTTP candidate URLs for a service plugin in priority order."""
    raw_candidates: List[str] = []

    # 1. Live runtime metadata (`<collie_dir>/<id>/runtime.json`)
    rt = _read_json_file_inside(collie_dir / plugin_id / "runtime.json", collie_dir)
    if rt:
        if isinstance(rt.get("web_url"), str):
            raw_candidates.append(rt["web_url"])
        for pkey in ("port", "listen_port"):
            u = _extract_loopback_port_url(rt.get(pkey))
            if u:
                raw_candidates.append(u)

    # 2. Plugin config file (`<collie_dir>/<id>/config.json` or manifest `config_file`)
    cfg_path = _resolve_plugin_config_path(collie_dir, plugin_id, manifest.get("config_file"))
    cfg = _read_json_file_inside(cfg_path, collie_dir) if cfg_path is not None else None
    if cfg:
        if isinstance(cfg.get("web_url"), str):
            raw_candidates.append(cfg["web_url"])
        for pkey in ("listen_port", "port"):
            u = _extract_loopback_port_url(cfg.get(pkey))
            if u:
                raw_candidates.append(u)

    # 3. Manifest static `web_url`
    if isinstance(manifest.get("web_url"), str):
        raw_candidates.append(manifest["web_url"])

    # 4. Manifest `config_schema` default `listen_port` / `port`
    schema = manifest.get("config_schema")
    if isinstance(schema, list):
        for entry in schema:
            if not isinstance(entry, dict):
                continue
            if str(entry.get("key") or "").strip() in ("listen_port", "port"):
                u = _extract_loopback_port_url(entry.get("default"))
                if u:
                    raw_candidates.append(u)

    out: List[Tuple[str, int, str]] = []
    seen: Set[Tuple[str, int]] = set()
    for raw in raw_candidates:
        validated = validate_strict_loopback_http_url(raw)
        if validated is None:
            continue
        key = (validated[0], validated[1])
        if key not in seen:
            seen.add(key)
            out.append(validated)
    return out


def _is_collie_hub_ui_html(body: bytes) -> bool:
    """Return True iff HTML carries Collie Hub root shell markers and no task-radar self marker."""
    if not body or INJECT_SCRIPT_BASE.encode("utf-8") in body:
        return False
    return any(pat.search(body) is not None for pat in _COLLIE_HUB_SHELL_PATTERNS)


def probe_collie_ui_proxy(
    host: str,
    port: int,
    *,
    instance_id: str = "",
    timeout: float = AUTO_PROBE_TIMEOUT_SEC,
) -> bool:
    """Safely probe a loopback HTTP candidate to verify it serves the Collie Hub UI shell.

    Uses a bounded read-only `GET /` (timeout <= 0.5s) with `X-Task-Radar-Hop: 1` loop guard.
    Rejects non-loopback hosts, unreachable ports, non-200/non-HTML responses, standalone
    non-Collie dashboard apps, and any response carrying `X-Task-Radar-Self` or self script tags.
    """
    norm_host = (host or "").strip().lower()
    if norm_host not in LOOPBACK_HOSTS or not (1 <= port <= 65535):
        return False
    probe_timeout = max(0.05, min(float(timeout), 0.5))
    deadline = time.monotonic() + probe_timeout
    conn: Optional[http.client.HTTPConnection] = None
    try:
        conn = http.client.HTTPConnection(norm_host, port, timeout=probe_timeout)
        headers: Dict[str, str] = {
            "Host": _format_host_header(norm_host, port),
            "Accept": "text/html",
            "Accept-Encoding": "identity",
            "Connection": "close",
            LOOP_HOP_HEADER: "1",
        }
        if instance_id:
            headers[LOOP_ORIGIN_HEADER] = _sanitize_header_text(instance_id)
        conn.request("GET", "/", headers=headers)
        rem = deadline - time.monotonic()
        if rem <= 0:
            return False
        if conn.sock is not None:
            conn.sock.settimeout(rem)
        resp = conn.getresponse()
        if resp.status != 200:
            return False
        ctype = (resp.getheader("Content-Type") or "").lower()
        if "text/html" not in ctype:
            return False
        if (resp.getheader(SELF_MARKER_HEADER) or "").strip():
            return False
        chunks: List[bytes] = []
        total_read = 0
        while total_read < AUTO_PROBE_MAX_BYTES:
            rem = deadline - time.monotonic()
            if rem <= 0:
                return False
            if conn.sock is not None:
                conn.sock.settimeout(rem)
            chunk = resp.read1(min(16384, AUTO_PROBE_MAX_BYTES - total_read))
            if not chunk:
                break
            chunks.append(chunk)
            total_read += len(chunk)
        raw = b"".join(chunks)
        ce = (resp.getheader("Content-Encoding") or "").lower()
        if "gzip" in ce and raw:
            try:
                decomp = zlib.decompressobj(16 + zlib.MAX_WBITS)
                raw = decomp.decompress(raw, AUTO_PROBE_MAX_BYTES * 2)
            except Exception:
                return False
        return _is_collie_hub_ui_html(raw)
    except Exception:
        return False
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def discover_collie_ui_proxy(
    collie_dir: Path,
    *,
    listen_port: int,
    fallback_port: int,
    instance_id: str = "",
    probe_timeout: float = AUTO_PROBE_TIMEOUT_SEC,
) -> Optional[Tuple[Tuple[str, int, str], str]]:
    """Discover a running peer loopback Collie UI reverse-proxy plugin under `${COLLIE_DIR}/plugins/`.

    Checks Collie's configured `default_web_plugin` first (when != `task-radar`), then other
    enabled `kind == "service"` plugins. Strictly enforces loopback-only URLs, skips
    `listen_port` and `fallback_port` (native Hub), and verifies each candidate with a short
    read-only HTML shell probe so standalone dashboard plugins are never chained.
    """
    plugins_root = collie_dir / "plugins"
    if not _is_within_dir(plugins_root, collie_dir) or not plugins_root.is_dir():
        return None

    excluded_ports: Set[int] = {listen_port, fallback_port}
    addr_port = _read_collie_addr_port(collie_dir)
    if addr_port is not None:
        excluded_ports.add(addr_port)

    default_web, disabled_ids = _read_collie_plugin_discovery_state(collie_dir)

    discovered_entries: List[Tuple[str, Dict[str, Any]]] = []
    try:
        children = sorted(plugins_root.iterdir(), key=lambda p: p.name)
    except OSError:
        return None

    for pdir in children:
        if not pdir.is_dir() or not _is_within_dir(pdir, collie_dir):
            continue
        if pdir.name == PLUGIN_ID:
            continue
        if (pdir / ".disabled").exists() or (pdir / "disabled").exists():
            continue
        manifest = _read_json_file_inside(pdir / "plugin.json", collie_dir)
        if not manifest:
            continue
        plugin_id = str(manifest.get("id") or pdir.name).strip()
        if not plugin_id or plugin_id == PLUGIN_ID or plugin_id in disabled_ids:
            continue
        if str(manifest.get("kind") or "").strip().lower() != "service":
            continue
        if manifest.get("enabled") is False or manifest.get("disabled") is True:
            continue
        meta = _read_json_file_inside(pdir / ".meta.json", collie_dir)
        if meta and (meta.get("enabled") is False or meta.get("disabled") is True):
            continue
        discovered_entries.append((plugin_id, manifest))

    if default_web and default_web != PLUGIN_ID:
        discovered_entries.sort(key=lambda item: (0 if item[0] == default_web else 1, item[0]))

    probed: Set[Tuple[str, int]] = set()
    deadline = time.monotonic() + AUTO_DISCOVERY_BUDGET_SEC
    for plugin_id, manifest in discovered_entries:
        candidates = _collect_plugin_loopback_candidates(collie_dir, plugin_id, manifest)
        for host, port, norm_url in candidates:
            if port in excluded_ports:
                continue
            key = (host, port)
            if key in probed:
                continue
            remaining = deadline - time.monotonic()
            if remaining <= 0.05:
                return None
            probed.add(key)
            if probe_collie_ui_proxy(
                host,
                port,
                instance_id=instance_id,
                timeout=min(probe_timeout, remaining),
            ):
                return (host, port, norm_url), plugin_id
    return None


def _inspect_loop_headers(headers: Any, self_instance_id: str) -> Tuple[bool, int, List[str]]:
    """Inspect inbound `X-Task-Radar-Hop` and `X-Task-Radar-Origin` for proxy loop detection."""
    get_all = getattr(headers, "get_all", None)
    if callable(get_all):
        hop_values = list(get_all(LOOP_HOP_HEADER) or [])
        origin_values = list(get_all(LOOP_ORIGIN_HEADER) or [])
    else:
        raw_hop = headers.get(LOOP_HOP_HEADER)
        raw_orig = headers.get(LOOP_ORIGIN_HEADER)
        hop_values = [raw_hop] if raw_hop is not None else []
        origin_values = [raw_orig] if raw_orig is not None else []

    hop = 0
    for raw in hop_values:
        for tok in str(raw or "").split(","):
            s = tok.strip()
            if not s:
                continue
            if s.isdigit():
                hop = max(hop, min(int(s), 100))
            else:
                hop = max(hop, MAX_PROXY_HOPS)

    origins: List[str] = []
    for raw in origin_values:
        for tok in str(raw or "").split(","):
            s = _sanitize_header_text(tok).strip()
            if s and s not in origins:
                origins.append(s)

    origin_loop = bool(self_instance_id) and (self_instance_id in origins)
    loop_detected = origin_loop or (hop >= MAX_PROXY_HOPS)
    return loop_detected, hop, origins


def _next_origin_header(inbound_origins: List[str], self_instance_id: str) -> str:
    clean: List[str] = []
    for tok in inbound_origins[-3:]:
        s = _sanitize_header_text(tok).strip()
        if s and s not in clean:
            clean.append(s)
    if self_instance_id and self_instance_id not in clean:
        clean.append(self_instance_id)
    return ",".join(clean)


def _format_host_header(host: str, port: int) -> str:
    h = (host or "").strip()
    if ":" in h and not (h.startswith("[") and h.endswith("]")):
        h = f"[{h}]"
    return f"{h}:{port}"


def _parse_loopback_host_header(host_header: str) -> Optional[Tuple[str, Optional[int]]]:
    """Parse Host header strictly, accepting ONLY 127.0.0.1, localhost, or [::1] (optional port)."""
    s = (host_header or "").strip().lower()
    if not s or any(ch.isspace() or ch in "/\\@," for ch in s):
        return None
    if s.startswith("["):
        end = s.find("]")
        if end <= 1:
            return None
        host = s[: end + 1]
        rest = s[end + 1 :]
        if host != "[::1]":
            return None
        if not rest:
            return host, None
        if not rest.startswith(":"):
            return None
        port_str = rest[1:]
        if not port_str.isdigit():
            return None
        port = int(port_str)
        return (host, port) if 1 <= port <= 65535 else None
    if s.count(":") > 1:
        return None
    if ":" in s:
        host, port_str = s.split(":", 1)
        if not port_str.isdigit():
            return None
        port = int(port_str)
        if not (1 <= port <= 65535):
            return None
    else:
        host, port = s, None
    if host not in ("127.0.0.1", "localhost"):
        return None
    return host, port


def _validate_request_security(
    headers: Any,
    method: str,
    *,
    is_websocket: bool = False,
    allowed_origin_ports: Optional[Iterable[int]] = None,
) -> Tuple[bool, str]:
    """Enforce loopback Host on ALL requests, and loopback plain-HTTP Origin +
    non-cross-site Sec-Fetch-Site on unsafe HTTP methods and WebSocket upgrades."""
    get_all = getattr(headers, "get_all", None)
    if callable(get_all):
        host_values = list(get_all("Host") or [])
    else:
        raw_h = headers.get("Host")
        host_values = [raw_h] if raw_h is not None else []

    if len(host_values) != 1:
        return False, "forbidden_host"
    host_hdr = str(host_values[0] or "").strip().lower()
    parsed_host = _parse_loopback_host_header(host_hdr)
    if parsed_host is None:
        return False, "forbidden_host"

    if is_websocket or method.upper() not in SAFE_HTTP_METHODS:
        if callable(get_all):
            sfs_values = list(get_all("Sec-Fetch-Site") or [])
        else:
            raw_sfs = headers.get("Sec-Fetch-Site")
            sfs_values = [raw_sfs] if raw_sfs is not None else []
        for raw_sfs in sfs_values:
            if str(raw_sfs or "").strip().lower() == "cross-site":
                return False, "forbidden_fetch_site"

        if callable(get_all):
            origin_values = list(get_all("Origin") or [])
        else:
            raw_o = headers.get("Origin")
            origin_values = [raw_o] if raw_o is not None else []
        if len(origin_values) > 1:
            return False, "forbidden_origin"
        if len(origin_values) == 1:
            origin = str(origin_values[0] or "").strip()
            if not origin or origin.lower() == "null":
                return False, "forbidden_origin"
            try:
                parsed_origin = urlsplit(origin)
            except ValueError:
                return False, "forbidden_origin"
            if (parsed_origin.scheme or "").lower() != "http":
                return False, "forbidden_origin_scheme"
            if parsed_origin.username or parsed_origin.password:
                return False, "forbidden_origin"
            if parsed_origin.path or parsed_origin.query or parsed_origin.fragment:
                return False, "forbidden_origin"
            origin_netloc = (parsed_origin.netloc or "").strip().lower()
            parsed_origin_host = _parse_loopback_host_header(origin_netloc)
            if parsed_origin_host is None:
                return False, "forbidden_origin_host"
            allowed_set = {int(p) for p in allowed_origin_ports} if allowed_origin_ports is not None else set()
            _, origin_port = parsed_origin_host
            if origin_netloc != host_hdr and (origin_port is None or origin_port not in allowed_set):
                return False, "origin_host_mismatch"

    return True, ""


def _sanitize_header_text(text: str) -> str:
    return text.replace("\r", "").replace("\n", "")


def _rewrite_origin_like(
    value: str,
    rewrite_ports: Union[int, Iterable[int]],
    upstream_origin: str,
) -> str:
    raw = value.strip()
    if not raw:
        return raw
    if isinstance(rewrite_ports, int):
        port_set = {rewrite_ports}
    else:
        port_set = {int(p) for p in rewrite_ports}
    try:
        parsed = urlsplit(raw)
        scheme = (parsed.scheme or "").lower()
        host = (parsed.hostname or "").lower()
        port = parsed.port
    except ValueError:
        return raw
    if (
        scheme != "http"
        or host not in LOOPBACK_HOSTS
        or port not in port_set
        or parsed.username
        or parsed.password
    ):
        return raw
    rebuilt = upstream_origin.rstrip("/")
    if parsed.path:
        rebuilt += parsed.path
    if parsed.query:
        rebuilt += "?" + parsed.query
    if parsed.fragment:
        rebuilt += "#" + parsed.fragment
    return rebuilt


def _build_upstream_headers(
    headers: Any,
    *,
    rewrite_ports: Union[int, Iterable[int]],
    up_host: str,
    up_port: int,
    up_origin: str,
    is_websocket: bool = False,
    force_identity: bool = False,
    hop_count: Optional[int] = None,
    origin_value: Optional[str] = None,
) -> List[Tuple[str, str]]:
    """Build normalized, hop-by-hop-clean upstream request headers shared by HTTP and WebSocket."""
    extra_hop: Set[str] = set()
    get_all = getattr(headers, "get_all", None)
    if callable(get_all):
        conn_vals = list(get_all("Connection") or [])
    else:
        raw_c = headers.get("Connection")
        conn_vals = [raw_c] if raw_c is not None else []
    for cv in conn_vals:
        for token in str(cv or "").split(","):
            tok = token.strip().lower()
            if tok:
                extra_hop.add(tok)

    loop_hdrs_lower = {LOOP_HOP_HEADER.lower(), LOOP_ORIGIN_HEADER.lower()}
    merged: Dict[str, Tuple[str, str]] = {}
    for k, v in headers.items():
        clean_k = _sanitize_header_text(str(k)).strip()
        clean_v = _sanitize_header_text(str(v)).strip()
        if not clean_k:
            continue
        kl = clean_k.lower()
        if kl == "host" or kl in STRIP_FORWARD_HEADERS or kl in loop_hdrs_lower:
            continue
        if is_websocket and kl.startswith("sec-websocket-"):
            pass
        elif kl in HOP_BY_HOP_HEADERS or kl in extra_hop:
            continue
        if force_identity and kl == "accept-encoding":
            continue
        if kl in ("origin", "referer"):
            clean_v = _rewrite_origin_like(clean_v, rewrite_ports, up_origin)
        if kl in merged:
            orig_k, prev_v = merged[kl]
            sep = "; " if kl == "cookie" else ", "
            merged[kl] = (orig_k, prev_v + sep + clean_v)
        else:
            merged[kl] = (clean_k, clean_v)

    out: List[Tuple[str, str]] = [("Host", _format_host_header(up_host, up_port))]
    for kl, (orig_k, val) in merged.items():
        if is_websocket and kl in ("connection", "upgrade"):
            continue
        out.append((orig_k, val))

    if hop_count is not None:
        out.append((LOOP_HOP_HEADER, str(max(1, int(hop_count)))))
    if origin_value:
        out.append((LOOP_ORIGIN_HEADER, _sanitize_header_text(origin_value)))

    if is_websocket:
        out.append(("Connection", "Upgrade"))
        out.append(("Upgrade", "websocket"))
    elif force_identity:
        out.append(("Accept-Encoding", "identity"))
    return out


def _get_response_socket(
    conn: http.client.HTTPConnection,
    resp: http.client.HTTPResponse,
) -> Optional[socket.socket]:
    if conn.sock is not None:
        return conn.sock
    fp = getattr(resp, "fp", None)
    raw = getattr(fp, "raw", None)
    sock = getattr(raw, "_sock", None)
    return sock if isinstance(sock, socket.socket) else None


def _safe_forwarded_prefix(raw: str) -> str:
    val = (raw or "").strip().rstrip("/")
    if val == EXPECTED_PROXY_PREFIX:
        return val
    return ""


def _stamp_sidebar_asset_versions(html_bytes: bytes, version: str = PLUGIN_VERSION) -> bytes:
    """Dynamically bind `?v=<PLUGIN_VERSION>` on sidebar relative asset links for deterministic cache-busting."""
    ver_bytes = f"?v={version}".encode("utf-8")
    return _SIDEBAR_ASSET_VERSION_RE.sub(lambda m: m.group(1) + ver_bytes, html_bytes)


def inject_task_radar_script(html_bytes: bytes, proxy_prefix: str = "") -> bytes:
    """Insert single `<script src="/_task_radar/static/inject.js?v=..." defer></script>` before `</body>`.

    When served via Collie Hub's `/plugins/task-radar/` proxy (`X-Forwarded-Prefix`), places
    `window.__colliePluginProxyPrefix` immediately BEFORE `<head>` so it executes ahead of
    Collie Hub's post-`<head>` fetch-rewriting shim (`if(window.__colliePluginProxyPrefix===P)return;`).
    Otherwise Collie Hub rewrites `/api/*` into `/plugins/task-radar/api/*` (where session
    credentials are stripped -> HTTP 401 -> login prompt).
    """
    out = html_bytes
    if proxy_prefix and b"__colliePluginProxyPrefix" not in out:
        prefix_json = json.dumps(proxy_prefix).replace("</", "<\\/")
        pre_head = f"<script>window.__colliePluginProxyPrefix={prefix_json};</script>".encode("utf-8")
        if HEAD_OPEN_RE.search(out):
            out = HEAD_OPEN_RE.sub(lambda m: pre_head + m.group(0), out, count=1)
        else:
            out = pre_head + out
    if INJECT_SCRIPT_BASE.encode("utf-8") not in out:
        if BODY_CLOSE_RE.search(out):
            out = BODY_CLOSE_RE.sub(lambda m: INJECT_TAG_BYTES + m.group(0), out, count=1)
        else:
            out = out + INJECT_TAG_BYTES
    return out


def is_native_bypass_query(raw_path: str) -> bool:
    """Return True when query string explicitly asks for `?native=1` (zero injection)."""
    parsed = urlsplit(raw_path)
    if not parsed.query:
        return False
    qs = parse_qs(parsed.query, keep_blank_values=True)
    return "1" in qs.get("native", [])


def _log(msg: str, data_dir: Path) -> None:
    try:
        data_dir.mkdir(parents=True, exist_ok=True)
        ts = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime())
        line = f"[{ts}] [task-radar] {msg}\n"
        with (data_dir / "task-radar.log").open("a", encoding="utf-8") as fh:
            fh.write(line)
    except OSError:
        pass


_is_pid_running = runtime_probe.is_pid_running
_read_process_info = runtime_probe.read_process_info
is_task_radar_process = runtime_probe.is_task_radar_process
_is_port_open = runtime_probe.is_port_open


def _probe_health(port: int, timeout: float = 1.0) -> Tuple[bool, Dict[str, Any]]:
    return runtime_probe.probe_health(port, timeout=timeout, require_port_match=False)


class _RequestBodyError(Exception):
    def __init__(self, status: int, code: str) -> None:
        super().__init__(code)
        self.status = status
        self.code = code


def _empty_degraded_snapshot() -> Dict[str, Any]:
    return {
        "generated_at": collector._format_iso_local(time.time()),
        "counts": {
            "requires_action": 0,
            "running": 0,
            "waiting": 0,
            "done": 0,
            "pending": 0,
            "done_unarchived": 0,
            "archived": 0,
            "workers_flying": 0,
            "timers_active": 0,
        },
        "pulse": {
            "running_workers_count": 0,
            "running_tasks_count": 0,
            "router_busy_count": 0,
            "longest_running_sec": 0,
            "blocked_count": 0,
            "next_timer": None,
            "completed_today_count": 0,
        },
        "topics": [],
        "workers": [],
        "traces": [],
        "version": __version__,
        "degraded": True,
    }


class SnapshotCache:
    """Thread-safe short-TTL cache to avoid redundant SQLite reads under concurrent polls."""

    def __init__(self, collie_dir: Path, lookback_days: int = DEFAULT_LOOKBACK_DAYS, ttl_sec: float = 0.5) -> None:
        self.collie_dir = collie_dir
        self.lookback_days = lookback_days
        self.ttl_sec = ttl_sec
        self._lock = threading.Lock()
        self._cached_at = 0.0
        self._cached_snap: Optional[Dict[str, Any]] = None
        self._cached_fp: str = ""

    def get(self, force: bool = False) -> Tuple[Dict[str, Any], str]:
        now_m = time.monotonic()
        with self._lock:
            if not force and self._cached_snap is not None and (now_m - self._cached_at) < self.ttl_sec:
                return self._cached_snap, self._cached_fp
            fallback_snap = self._cached_snap
            fallback_fp = self._cached_fp
        try:
            snap = collector.collect_snapshot(self.collie_dir, lookback_days=self.lookback_days)
            fp = collector.snapshot_fingerprint(snap)
        except (sqlite3.Error, OSError):
            if fallback_snap is not None:
                return fallback_snap, fallback_fp
            degraded = _empty_degraded_snapshot()
            return degraded, collector.snapshot_fingerprint(degraded)
        with self._lock:
            self._cached_at = time.monotonic()
            self._cached_snap = snap
            self._cached_fp = fp
        return snap, fp


class TaskRadarServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        server_address: Tuple[str, int],
        handler_cls: type[BaseHTTPRequestHandler],
        *,
        collie_dir: Path,
        static_dir: Path,
        instance_id: str,
        active_interval: float = DEFAULT_ACTIVE_INTERVAL,
        idle_interval: float = DEFAULT_IDLE_INTERVAL,
        idle_after_polls: int = DEFAULT_IDLE_AFTER_POLLS,
        heartbeat_sec: float = DEFAULT_HEARTBEAT_SEC,
        lookback_days: int = DEFAULT_LOOKBACK_DAYS,
        upstream_url: Optional[str] = None,
        fallback_upstream_url: Optional[str] = None,
        allowed_origin_ports: Optional[Iterable[int]] = None,
        data_dir: Optional[Path] = None,
        max_request_body_bytes: int = MAX_REQUEST_BODY_BYTES,
        request_header_timeout: float = REQUEST_HEADER_TIMEOUT,
        request_body_timeout: float = REQUEST_BODY_TIMEOUT,
    ) -> None:
        self.collie_dir = collie_dir
        self.static_dir = static_dir.resolve()
        self.data_dir = data_dir
        self.instance_id = instance_id
        self.started_at = time.time()
        self.active_interval = active_interval
        self.idle_interval = idle_interval
        self.idle_after_polls = idle_after_polls
        self.heartbeat_sec = heartbeat_sec
        self.stop_event = threading.Event()
        self.cache = SnapshotCache(collie_dir, lookback_days=lookback_days)
        self.max_request_body_bytes = max_request_body_bytes
        self.request_header_timeout = request_header_timeout
        self.request_body_timeout = request_body_timeout
        self._sse_lock = threading.Lock()
        self._sse_clients = 0
        self._sse_seq = 0

        self.proxy_enabled = (upstream_url is not None) or (fallback_upstream_url is not None)
        self._raw_upstream_url = upstream_url
        self._raw_fallback_upstream_url = fallback_upstream_url
        self.explicit_cors_ports: Tuple[int, ...] = _parse_allowed_origin_ports(
            list(allowed_origin_ports) if allowed_origin_ports is not None else []
        )

        super().__init__(server_address, handler_cls)

        targets: List[Tuple[str, int, str]] = []
        seen: Set[Tuple[str, int]] = set()
        self.upstream_mode: str = "standalone"
        self.fallback_target: Optional[Tuple[str, int, str]] = None
        self.auto_discovered_plugin: Optional[str] = None

        if self.proxy_enabled:
            if is_auto_upstream(upstream_url) or (upstream_url is None and fallback_upstream_url is not None):
                self.upstream_mode = "auto"
                fb = parse_loopback_upstream(fallback_upstream_url, DEFAULT_FALLBACK_UPSTREAM_URL)
                self.fallback_target = fb if fb[1] != self.bound_port else None
                discovered = discover_collie_ui_proxy(
                    self.collie_dir,
                    listen_port=self.bound_port,
                    fallback_port=fb[1],
                    instance_id=self.instance_id,
                )
                if discovered is not None:
                    peer_target, peer_plugin_id = discovered
                    if peer_target[1] != self.bound_port:
                        targets.append(peer_target)
                        seen.add((peer_target[0], peer_target[1]))
                        self.auto_discovered_plugin = peer_plugin_id
                if self.fallback_target is not None and (self.fallback_target[0], self.fallback_target[1]) not in seen:
                    targets.append(self.fallback_target)
                    seen.add((self.fallback_target[0], self.fallback_target[1]))
            else:
                self.upstream_mode = "explicit"
                if upstream_url:
                    u = parse_loopback_upstream(upstream_url, DEFAULT_UPSTREAM_URL)
                    if u[1] != self.bound_port and (u[0], u[1]) not in seen:
                        targets.append(u)
                        seen.add((u[0], u[1]))
                if fallback_upstream_url:
                    fb = parse_loopback_upstream(fallback_upstream_url, DEFAULT_FALLBACK_UPSTREAM_URL)
                    self.fallback_target = fb if fb[1] != self.bound_port else None
                    if self.fallback_target is not None and (fb[0], fb[1]) not in seen:
                        targets.append(fb)
                        seen.add((fb[0], fb[1]))

        self.upstream_targets: List[Tuple[str, int, str]] = targets
        self.upstream_url: str = targets[0][2] if targets else ""
        self.fallback_upstream_url: str = self.fallback_target[2] if self.fallback_target is not None else ""
        self.allowed_origin_ports: Set[int] = (
            {self.bound_port} | {t[1] for t in targets} | set(self.explicit_cors_ports)
        )

    @property
    def bound_port(self) -> int:
        return int(self.server_address[1])

    def inc_sse(self) -> None:
        with self._sse_lock:
            self._sse_clients += 1

    def dec_sse(self) -> None:
        with self._sse_lock:
            self._sse_clients = max(0, self._sse_clients - 1)

    def sse_client_count(self) -> int:
        with self._sse_lock:
            return self._sse_clients

    def next_event_id(self) -> int:
        with self._sse_lock:
            self._sse_seq += 1
            return self._sse_seq


class TaskRadarHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server: TaskRadarServer  # type: ignore[assignment]

    def setup(self) -> None:
        self.timeout = getattr(self.server, "request_header_timeout", REQUEST_HEADER_TIMEOUT)
        super().setup()

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        # Quiet by default to keep daemon stdout/stderr clean
        pass

    def _add_explicit_cors(self) -> bool:
        """Emit CORS headers ONLY when `allowed_origin_ports` is explicitly configured."""
        explicit_ports = getattr(self.server, "explicit_cors_ports", ())
        if not explicit_ports:
            return False
        origin = (self.headers.get("Origin") or "").strip()
        if not origin:
            return False
        try:
            parsed = urlsplit(origin)
        except ValueError:
            return False
        if (parsed.scheme or "").lower() != "http":
            return False
        if parsed.username or parsed.password or parsed.path or parsed.query or parsed.fragment:
            return False
        parsed_host = _parse_loopback_host_header((parsed.netloc or "").strip().lower())
        if parsed_host is None:
            return False
        _, origin_port = parsed_host
        if origin_port is None or origin_port not in explicit_ports:
            return False
        self.send_header("Access-Control-Allow-Origin", origin)
        self.send_header("Vary", "Origin")
        return True

    def _build_strict_csp(self) -> str:
        explicit_ports = getattr(self.server, "explicit_cors_ports", ())
        if explicit_ports:
            extra = " ".join(
                f"http://127.0.0.1:{p} http://localhost:{p}"
                for p in explicit_ports
            )
            frame_ancestors = f"'self' {extra}"
        else:
            frame_ancestors = "'self'"
        return (
            "default-src 'self'; "
            "script-src 'self'; "
            "style-src 'self'; "
            "img-src 'self' data:; "
            "connect-src 'self'; "
            "object-src 'none'; "
            "base-uri 'self'; "
            f"frame-ancestors {frame_ancestors}"
        )

    def _send_bytes(
        self,
        status: int,
        body: bytes,
        content_type: str,
        *,
        cache_control: str = "no-store",
        allow_iframe: bool = False,
        extra_headers: Optional[List[Tuple[str, str]]] = None,
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache_control)
        self.send_header("X-Content-Type-Options", "nosniff")
        if allow_iframe:
            self.send_header("Content-Security-Policy", self._build_strict_csp())
        self._add_explicit_cors()
        if extra_headers:
            for k, v in extra_headers:
                self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD" and body:
            self.wfile.write(body)
            self.wfile.flush()

    def _send_json(self, status: int, payload: Dict[str, Any], extra_headers: Optional[List[Tuple[str, str]]] = None) -> None:
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self._send_bytes(
            status,
            body,
            "application/json; charset=utf-8",
            cache_control="no-store",
            extra_headers=extra_headers,
        )

    def _serve_static_file(self, rel_path: str, allow_iframe: bool = False) -> None:
        srv = self.server
        clean = unquote(rel_path).lstrip("/")
        if not clean or "\x00" in clean or ".." in Path(clean).parts:
            self._send_json(400, {"error": "invalid path"})
            return
        try:
            target = (srv.static_dir / clean).resolve()
            static_root = srv.static_dir.resolve()
            if not (target == static_root or str(target).startswith(str(static_root) + os.sep)):
                self._send_json(403, {"error": "forbidden"})
                return
            if not target.is_file():
                self._send_json(404, {"error": "not found"})
                return
            data = target.read_bytes()
        except OSError:
            self._send_json(404, {"error": "not found"})
            return

        if target.name == "sidebar.html":
            data = _stamp_sidebar_asset_versions(data, PLUGIN_VERSION)

        ctype, _ = mimetypes.guess_type(target.name)
        if not ctype:
            ctype = "application/octet-stream"
        elif ctype.startswith("text/") and "charset=" not in ctype:
            ctype = f"{ctype}; charset=utf-8"
        self._send_bytes(
            200,
            data,
            ctype,
            cache_control=STATIC_NO_STORE_CACHE_CONTROL,
            allow_iframe=allow_iframe or target.name == "sidebar.html",
            extra_headers=[("Pragma", "no-cache")],
        )

    def _health_payload(self) -> Dict[str, Any]:
        srv = self.server
        payload: Dict[str, Any] = {
            "ok": True,
            "plugin": PLUGIN_ID,
            "version": __version__,
            "pid": os.getpid(),
            "port": srv.bound_port,
            "bound_port": srv.bound_port,
            "instance_id": srv.instance_id,
            "started_at": srv.started_at,
            "uptime_sec": max(0, int(time.time() - srv.started_at)),
            "read_only": True,
            "proxy_mode": srv.proxy_enabled,
            "upstream_mode": srv.upstream_mode,
            "upstream": srv.upstream_url,
            "fallback_upstream": srv.fallback_upstream_url,
            "sse_clients": srv.sse_client_count(),
        }
        return payload

    def _handle_sse(self) -> None:
        srv = self.server
        try:
            self.connection.settimeout(None)
        except OSError:
            pass
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache, no-transform")
        self.send_header("Connection", "keep-alive")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("X-Content-Type-Options", "nosniff")
        self._add_explicit_cors()
        self.end_headers()

        srv.inc_sse()
        try:
            snap, last_fp = srv.cache.get(force=False)
            ev_id = srv.next_event_id()
            init_frame = (
                f"retry: 3000\n"
                f"id: {ev_id}\n"
                f"event: snapshot\n"
                f"data: {json.dumps(snap, ensure_ascii=False, separators=(',', ':'))}\n\n"
            ).encode("utf-8")
            self.wfile.write(init_frame)
            self.wfile.flush()

            unchanged_polls = 0
            last_push_at = time.monotonic()

            while not srv.stop_event.is_set():
                interval = (
                    srv.idle_interval
                    if unchanged_polls >= srv.idle_after_polls
                    else srv.active_interval
                )
                if srv.stop_event.wait(timeout=interval):
                    break

                snap, fp = srv.cache.get(force=False)
                now_m = time.monotonic()
                if fp != last_fp:
                    last_fp = fp
                    unchanged_polls = 0
                    last_push_at = now_m
                    ev_id = srv.next_event_id()
                    frame = (
                        f"id: {ev_id}\n"
                        f"event: snapshot\n"
                        f"data: {json.dumps(snap, ensure_ascii=False, separators=(',', ':'))}\n\n"
                    ).encode("utf-8")
                    self.wfile.write(frame)
                    self.wfile.flush()
                else:
                    unchanged_polls += 1
                    if (now_m - last_push_at) >= srv.heartbeat_sec:
                        last_push_at = now_m
                        if snap.get("counts", {}).get("workers_flying", 0) > 0:
                            ev_id = srv.next_event_id()
                            frame = (
                                f"id: {ev_id}\n"
                                f"event: snapshot\n"
                                f"data: {json.dumps(snap, ensure_ascii=False, separators=(',', ':'))}\n\n"
                            ).encode("utf-8")
                            self.wfile.write(frame)
                        else:
                            self.wfile.write(b": keepalive\n\n")
                        self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            self.close_connection = True
        finally:
            srv.dec_sse()

    def _maybe_handle_internal(self, method: str) -> bool:
        """Handle local `/_task_radar/*` namespace (exclusive to task-radar, zero upstream collision)."""
        parsed = urlsplit(self.path)
        path = parsed.path or "/"
        if path.startswith(f"{EXPECTED_PROXY_PREFIX}{INTERNAL_PREFIX}/"):
            path = path[len(EXPECTED_PROXY_PREFIX) :]
        if not (path == INTERNAL_PREFIX or path.startswith(INTERNAL_PREFIX + "/")):
            return False

        if method == "OPTIONS":
            self.send_response(204)
            if self._add_explicit_cors():
                self.send_header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
                self.send_header("Access-Control-Allow-Headers", "Accept, Cache-Control, Last-Event-ID")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return True

        if method not in ("GET", "HEAD"):
            self._send_json(405, {"error": "method_not_allowed"})
            return True

        sub = path[len(INTERNAL_PREFIX) :] or "/"
        if sub in ("/health", "/api/health"):
            self._send_json(
                200,
                self._health_payload(),
                extra_headers=[(SELF_MARKER_HEADER, self.server.instance_id)],
            )
            return True

        if sub == "/api/snapshot":
            snap, _ = self.server.cache.get(force=False)
            self._send_json(200, snap)
            return True

        if sub == "/api/stream":
            if method == "HEAD":
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return True
            self._handle_sse()
            return True

        if sub in ("/", "/sidebar.html"):
            self._serve_static_file("sidebar.html", allow_iframe=True)
            return True

        if sub.startswith("/static/"):
            self._serve_static_file(sub[len("/static/") :])
            return True

        # Support relative `./sidebar.css` / `./sidebar.js` / `./physics_engine.js` from `/_task_radar/sidebar.html`
        if sub.startswith("/") and "/" not in sub[1:]:
            self._serve_static_file(sub[1:])
            return True

        self._send_json(404, {"error": "not found"})
        return True

    def _handle_standalone_get(self) -> None:
        """Legacy standalone mode (used when TaskRadarServer is started without upstream_url)."""
        parsed = urlsplit(self.path)
        path = parsed.path or "/"

        if path == "/api/health":
            self._send_json(
                200,
                self._health_payload(),
                extra_headers=[(SELF_MARKER_HEADER, self.server.instance_id)],
            )
            return

        if path == "/api/snapshot":
            snap, _ = self.server.cache.get(force=False)
            self._send_json(200, snap)
            return

        if path == "/api/stream":
            if self.command == "HEAD":
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            self._handle_sse()
            return

        if path in ("/", "/sidebar.html"):
            self._serve_static_file("sidebar.html", allow_iframe=True)
            return

        if path.startswith("/static/"):
            self._serve_static_file(path[len("/static/") :])
            return

        if path.startswith("/") and "/" not in path[1:]:
            self._serve_static_file(path[1:])
            return

        self._send_json(404, {"error": "not found"})

    def _remaining_timeout(self, deadline: float) -> float:
        rem = deadline - time.monotonic()
        if rem <= 0:
            raise _RequestBodyError(408, "request_timeout")
        return rem

    def _readline_with_deadline(self, max_len: int, deadline: float) -> bytes:
        rem = self._remaining_timeout(deadline)
        try:
            self.connection.settimeout(rem)
            line = self.rfile.readline(max_len + 1)
        except (socket.timeout, TimeoutError) as exc:
            raise _RequestBodyError(408, "request_timeout") from exc
        except OSError as exc:
            raise _RequestBodyError(400, "incomplete_request_body") from exc
        if len(line) > max_len:
            raise _RequestBodyError(400, "bad_chunk_header")
        return line

    def _read_exact_with_deadline(self, count: int, deadline: float) -> bytes:
        if count <= 0:
            return b""
        buf: List[bytes] = []
        remaining = count
        while remaining > 0:
            rem = self._remaining_timeout(deadline)
            try:
                self.connection.settimeout(rem)
                chunk = self.rfile.read(min(remaining, 65536))
            except (socket.timeout, TimeoutError) as exc:
                raise _RequestBodyError(408, "request_timeout") from exc
            except OSError as exc:
                raise _RequestBodyError(400, "incomplete_request_body") from exc
            if not chunk:
                raise _RequestBodyError(400, "incomplete_request_body")
            buf.append(chunk)
            remaining -= len(chunk)
        return b"".join(buf)

    def _read_request_body(self) -> bytes:
        max_bytes = int(getattr(self.server, "max_request_body_bytes", MAX_REQUEST_BODY_BYTES))
        body_timeout = float(getattr(self.server, "request_body_timeout", REQUEST_BODY_TIMEOUT))
        header_timeout = float(getattr(self.server, "request_header_timeout", REQUEST_HEADER_TIMEOUT))

        get_all = getattr(self.headers, "get_all", None)
        te_vals = list(get_all("Transfer-Encoding") or []) if callable(get_all) else (
            [self.headers.get("Transfer-Encoding")] if self.headers.get("Transfer-Encoding") is not None else []
        )
        cl_vals = list(get_all("Content-Length") or []) if callable(get_all) else (
            [self.headers.get("Content-Length")] if self.headers.get("Content-Length") is not None else []
        )

        te_tokens: List[str] = []
        for raw_te in te_vals:
            for tok in str(raw_te or "").split(","):
                t = tok.strip().lower()
                if t:
                    te_tokens.append(t)

        if te_tokens and cl_vals:
            raise _RequestBodyError(400, "conflicting_framing")

        deadline = time.monotonic() + body_timeout
        try:
            if te_tokens:
                if te_tokens != ["chunked"]:
                    raise _RequestBodyError(400, "unsupported_transfer_encoding")
                chunks: List[bytes] = []
                total = 0
                while True:
                    line = self._readline_with_deadline(8192, deadline)
                    if not line:
                        raise _RequestBodyError(400, "incomplete_request_body")
                    size_str = line.split(b";", 1)[0].strip()
                    if not size_str:
                        raise _RequestBodyError(400, "bad_chunk_header")
                    try:
                        size = int(size_str, 16)
                    except ValueError as exc:
                        raise _RequestBodyError(400, "bad_chunk_header") from exc
                    if size < 0:
                        raise _RequestBodyError(400, "bad_chunk_header")
                    if size == 0:
                        for _ in range(64):
                            tr = self._readline_with_deadline(8192, deadline)
                            if not tr or tr in (b"\r\n", b"\n"):
                                break
                        else:
                            raise _RequestBodyError(400, "bad_chunk_trailer")
                        break
                    total += size
                    if total > max_bytes:
                        raise _RequestBodyError(413, "payload_too_large")
                    data = self._read_exact_with_deadline(size, deadline)
                    chunks.append(data)
                    crlf = self._read_exact_with_deadline(2, deadline)
                    if crlf != b"\r\n":
                        raise _RequestBodyError(400, "bad_chunk_delimiter")
                return b"".join(chunks)

            if cl_vals:
                parsed_lengths: Set[int] = set()
                for raw_cl in cl_vals:
                    for part in str(raw_cl or "").split(","):
                        s = part.strip()
                        if not s or not s.isdigit():
                            raise _RequestBodyError(400, "bad_content_length")
                        parsed_lengths.add(int(s))
                if len(parsed_lengths) != 1:
                    raise _RequestBodyError(400, "bad_content_length")
                length = next(iter(parsed_lengths))
                if length > max_bytes:
                    raise _RequestBodyError(413, "payload_too_large")
                if length > 0:
                    return self._read_exact_with_deadline(length, deadline)
            return b""
        finally:
            try:
                self.connection.settimeout(header_timeout)
            except OSError:
                pass

    def _is_websocket_upgrade(self) -> bool:
        upgrade_hdr = self.headers.get("Upgrade") or ""
        return any(tok.strip().lower() == "websocket" for tok in upgrade_hdr.split(","))

    def _is_main_html_path(self) -> bool:
        return urlsplit(self.path).path in ("", "/", "/index.html")

    def _resolve_upstream_path(self) -> Tuple[str, bool]:
        """Normalize upstream path for `/manifest.webmanifest` under `/plugins/task-radar/`.

        Returns `(upstream_path, is_manifest_path)`. Strictly scoped to the public
        `/manifest.webmanifest` asset so prefixed requests do not loop into Collie's
        `/plugins/` auth guard, without altering or bypassing any protected route.
        """
        parsed = urlsplit(self.path)
        path = parsed.path or "/"
        if path == f"{EXPECTED_PROXY_PREFIX}/manifest.webmanifest":
            rebuilt = "/manifest.webmanifest"
            if parsed.query:
                rebuilt += "?" + parsed.query
            return rebuilt, True
        return self.path, path == "/manifest.webmanifest"

    def _select_upstream_targets(self) -> Tuple[List[Tuple[str, int, str]], int, str, bool]:
        """Select upstream targets while enforcing `X-Task-Radar-Hop` / `X-Task-Radar-Origin` loop protection.

        When a proxy loop is detected (`X-Task-Radar-Origin` matches our own `instance_id` or
        `X-Task-Radar-Hop >= 2`), immediately bypasses the primary upstream and routes directly
        to `fallback_upstream_url`.
        """
        loop_detected, inbound_hop, inbound_origins = _inspect_loop_headers(
            self.headers, self.server.instance_id
        )
        out_hop = inbound_hop + 1
        out_origin = _next_origin_header(inbound_origins, self.server.instance_id)
        if inbound_hop >= HARD_LOOP_ABORT_HOPS:
            return [], out_hop, out_origin, True
        if loop_detected:
            fb = self.server.fallback_target
            if fb is not None:
                return [fb], out_hop, out_origin, True
            return [], out_hop, out_origin, True
        return list(self.server.upstream_targets), out_hop, out_origin, False

    def _handle_websocket_tunnel(self) -> None:
        if "\r" in self.path or "\n" in self.path:
            self.close_connection = True
            self._send_json(400, {"error": "invalid_path"})
            return

        targets, out_hop, out_origin, loop_detected = self._select_upstream_targets()
        if not targets:
            self.close_connection = True
            if loop_detected:
                self._send_json(508, {"error": "proxy_loop_detected"})
            else:
                self._send_json(502, {"error": "no_upstream_configured"})
            return

        up_sock: Optional[socket.socket] = None
        chosen: Optional[Tuple[str, int, str]] = None
        for idx, target in enumerate(targets):
            up_host, up_port, up_origin = target
            conn_timeout = UPSTREAM_CONNECT_TIMEOUT if idx < len(targets) - 1 else 10.0
            try:
                up_sock = socket.create_connection((up_host, up_port), timeout=conn_timeout)
                chosen = target
                break
            except OSError:
                up_sock = None
                continue

        if up_sock is None or chosen is None:
            self.close_connection = True
            self._send_json(502, {"error": "upstream_unavailable"})
            return

        up_host, up_port, up_origin = chosen
        client_sock = self.connection
        try:
            up_sock.settimeout(None)
            fwd_list = _build_upstream_headers(
                self.headers,
                rewrite_ports=self.server.allowed_origin_ports,
                up_host=up_host,
                up_port=up_port,
                up_origin=up_origin,
                is_websocket=True,
                force_identity=False,
                hop_count=out_hop,
                origin_value=out_origin,
            )
            lines = [f"{self.command} {self.path} HTTP/1.1\r\n"]
            for k, v in fwd_list:
                lines.append(f"{k}: {v}\r\n")
            lines.append("\r\n")
            up_sock.sendall("".join(lines).encode("latin-1", errors="ignore"))

            client_sock.settimeout(None)
            sockets = [client_sock, up_sock]
            while True:
                readable, _, exceptional = select.select(sockets, [], sockets, 30.0)
                if exceptional:
                    break
                if not readable:
                    continue
                for s in readable:
                    data = s.recv(16384)
                    if not data:
                        return
                    dest = up_sock if s is client_sock else client_sock
                    dest.sendall(data)
        except OSError:
            pass
        finally:
            self.close_connection = True
            try:
                up_sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                up_sock.close()
            except OSError:
                pass
            try:
                client_sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    def _open_upstream_http(
        self,
        method: str,
        body: bytes,
        *,
        force_identity: bool,
        upstream_path: Optional[str] = None,
    ) -> Tuple[Optional[http.client.HTTPConnection], Optional[http.client.HTTPResponse], Optional[str], str]:
        """Connect to primary upstream with failover ONLY on pre-write `connect()` error.

        Once `conn.connect()` succeeds, NEVER fails over or replays the request (especially
        non-idempotent mutating methods POST/PUT/DELETE/PATCH) to a fallback upstream.
        """
        targets, out_hop, out_origin, loop_detected = self._select_upstream_targets()
        req_path = upstream_path if upstream_path is not None else self.path
        if not targets:
            return None, None, None, "proxy_loop_detected" if loop_detected else "no_upstream_configured"
        last_err = "no_upstream_configured"

        connected_conn: Optional[http.client.HTTPConnection] = None
        chosen_target: Optional[Tuple[str, int, str]] = None

        # Phase 1: TCP connect with failover strictly before any request bytes are written
        for idx, (up_host, up_port, up_origin) in enumerate(targets):
            conn: Optional[http.client.HTTPConnection] = None
            has_next = idx < len(targets) - 1
            try:
                conn = http.client.HTTPConnection(
                    up_host,
                    up_port,
                    timeout=UPSTREAM_CONNECT_TIMEOUT if has_next else UPSTREAM_HTTP_TIMEOUT,
                )
                conn.connect()
                connected_conn = conn
                chosen_target = (up_host, up_port, up_origin)
                break
            except OSError as exc:
                last_err = f"{up_origin}: {exc.__class__.__name__}"
                if conn is not None:
                    try:
                        conn.close()
                    except Exception:
                        pass
                continue

        if connected_conn is None or chosen_target is None:
            return None, None, None, last_err

        # Phase 2: Send request and read response on the connected upstream (zero replay)
        up_host, up_port, up_origin = chosen_target
        fwd_list = _build_upstream_headers(
            self.headers,
            rewrite_ports=self.server.allowed_origin_ports,
            up_host=up_host,
            up_port=up_port,
            up_origin=up_origin,
            is_websocket=False,
            force_identity=force_identity,
            hop_count=out_hop,
            origin_value=out_origin,
        )
        fwd_headers: Dict[str, str] = dict(fwd_list)
        if body or method.upper() in NON_IDEMPOTENT_METHODS:
            fwd_headers["Content-Length"] = str(len(body))
        else:
            for existing_k in list(fwd_headers.keys()):
                if existing_k.lower() == "content-length":
                    del fwd_headers[existing_k]

        try:
            if connected_conn.sock is not None:
                connected_conn.sock.settimeout(UPSTREAM_HTTP_TIMEOUT)
            connected_conn.request(method, req_path, body=body if body else None, headers=fwd_headers)
            resp = connected_conn.getresponse()
            return connected_conn, resp, up_origin, ""
        except Exception as exc:
            last_err = f"{up_origin}: {exc.__class__.__name__}"
            try:
                connected_conn.close()
            except Exception:
                pass
            return None, None, None, last_err

    def _proxy_request(self, method: str) -> None:
        is_ws = self._is_websocket_upgrade()
        ok, reason = _validate_request_security(
            self.headers,
            method,
            is_websocket=is_ws,
            allowed_origin_ports=self.server.allowed_origin_ports,
        )
        if not ok:
            self.close_connection = True
            self._send_json(403, {"error": reason})
            return

        if self._maybe_handle_internal(method):
            return

        if not self.server.proxy_enabled:
            if method == "OPTIONS":
                self.send_response(204)
                if self._add_explicit_cors():
                    self.send_header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
                    self.send_header("Access-Control-Allow-Headers", "Accept, Cache-Control, Last-Event-ID")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if method in ("GET", "HEAD"):
                self._handle_standalone_get()
                return
            self._send_json(405, {"error": "method_not_allowed"})
            return

        if is_ws:
            self._handle_websocket_tunnel()
            return

        native_bypass = is_native_bypass_query(self.path)
        upstream_path, is_manifest_path = self._resolve_upstream_path()
        proxy_prefix = _safe_forwarded_prefix(self.headers.get("X-Forwarded-Prefix", ""))
        is_html_candidate = method == "GET" and self._is_main_html_path() and not native_bypass
        is_manifest_candidate = method == "GET" and is_manifest_path and bool(proxy_prefix)
        accept_hdr = (self.headers.get("Accept") or "").lower()
        is_sse_request = "text/event-stream" in accept_hdr or urlsplit(upstream_path).path.endswith("/events")

        try:
            body = self._read_request_body()
        except _RequestBodyError as err:
            self.close_connection = True
            self._send_json(err.status, {"error": err.code}, extra_headers=[("Connection", "close")])
            return

        conn, resp, _chosen_origin, err_detail = self._open_upstream_http(
            method,
            body,
            force_identity=(is_html_candidate or is_manifest_candidate or is_sse_request),
            upstream_path=upstream_path,
        )
        if conn is None or resp is None:
            if err_detail == "proxy_loop_detected":
                self._send_json(508, {"error": "proxy_loop_detected"})
            else:
                self._send_json(
                    502,
                    {
                        "error": "upstream_unavailable",
                        "detail": f"Cannot reach Collie upstream ({err_detail})",
                    },
                )
            return

        try:
            resp_ct = (resp.getheader("Content-Type") or "").lower()
            is_sse_resp = "text/event-stream" in resp_ct
            should_inject = (
                is_html_candidate
                and resp.status == 200
                and "text/html" in resp_ct
            )

            resp_hop = set(HOP_BY_HOP_HEADERS)
            for token in (resp.getheader("Connection") or "").split(","):
                tok = token.strip().lower()
                if tok:
                    resp_hop.add(tok)

            if is_manifest_candidate and resp.status == 200:
                raw_manifest = resp.read()
                ce = (resp.getheader("Content-Encoding") or "").lower()
                if "gzip" in ce:
                    try:
                        raw_manifest = gzip.decompress(raw_manifest)
                    except OSError:
                        pass
                try:
                    m_obj = json.loads(raw_manifest.decode("utf-8", errors="replace"))
                    if isinstance(m_obj, dict):
                        m_obj["id"] = f"{proxy_prefix}/"
                        m_obj["start_url"] = f"{proxy_prefix}/#/collie"
                        m_obj["scope"] = f"{proxy_prefix}/"
                        raw_manifest = json.dumps(m_obj, ensure_ascii=False).encode("utf-8")
                except Exception:
                    pass
                self.send_response(resp.status, resp.reason)
                for k, v in resp.getheaders():
                    kl = k.lower()
                    if kl in resp_hop or kl in (
                        "content-length",
                        "content-encoding",
                        "etag",
                        "accept-ranges",
                        "server",
                        "date",
                        "cache-control",
                    ):
                        continue
                    self.send_header(k, v)
                self.send_header("Content-Length", str(len(raw_manifest)))
                self.send_header("Cache-Control", "no-cache")
                self.end_headers()
                self.wfile.write(raw_manifest)
                self.wfile.flush()
                return

            if should_inject:
                raw_body = resp.read()
                ce = (resp.getheader("Content-Encoding") or "").lower()
                if "gzip" in ce:
                    try:
                        raw_body = gzip.decompress(raw_body)
                    except OSError:
                        pass
                injected = inject_task_radar_script(raw_body, proxy_prefix=proxy_prefix)
                self.send_response(resp.status, resp.reason)
                for k, v in resp.getheaders():
                    kl = k.lower()
                    if kl in resp_hop or kl in (
                        "content-length",
                        "content-encoding",
                        "etag",
                        "accept-ranges",
                        "server",
                        "date",
                        "cache-control",
                        "pragma",
                        SELF_MARKER_HEADER.lower(),
                    ):
                        continue
                    self.send_header(k, v)
                self.send_header("Content-Length", str(len(injected)))
                self.send_header("Cache-Control", STATIC_NO_STORE_CACHE_CONTROL)
                self.send_header("Pragma", "no-cache")
                self.send_header(SELF_MARKER_HEADER, self.server.instance_id)
                self.end_headers()
                self.wfile.write(injected)
                self.wfile.flush()
                return

            if is_sse_resp:
                up_sock = _get_response_socket(conn, resp)
                if up_sock is not None:
                    try:
                        up_sock.settimeout(None)
                    except OSError:
                        pass
                client_sock = self.connection
                if client_sock is not None:
                    try:
                        client_sock.settimeout(None)
                    except OSError:
                        pass
                self.send_response(resp.status, resp.reason)
                for k, v in resp.getheaders():
                    kl = k.lower()
                    if kl in resp_hop or kl in ("content-length", "content-encoding", "server", "date"):
                        continue
                    self.send_header(k, v)
                self.send_header("Transfer-Encoding", "chunked")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("X-Accel-Buffering", "no")
                self.end_headers()
                if method == "HEAD":
                    return

                stop_watch = threading.Event()
                client_gone = threading.Event()
                client_extra_bytes = threading.Event()
                wake_r = -1
                wake_w = -1
                watcher: Optional[threading.Thread] = None

                if up_sock is not None and client_sock is not None:
                    try:
                        wake_r, wake_w = os.pipe()
                    except OSError:
                        wake_r, wake_w = -1, -1

                    def _watch_client_disconnect() -> None:
                        watch_fds: List[Any] = [client_sock]
                        if wake_r >= 0:
                            watch_fds.append(wake_r)
                        while not stop_watch.is_set():
                            try:
                                readable, _, exc_list = select.select(
                                    watch_fds, [], [client_sock], 0.5 if wake_r < 0 else None
                                )
                            except (OSError, ValueError):
                                break
                            if stop_watch.is_set() or (wake_r >= 0 and wake_r in readable):
                                break
                            if client_sock in exc_list:
                                client_gone.set()
                                try:
                                    up_sock.shutdown(socket.SHUT_RDWR)
                                except OSError:
                                    pass
                                break
                            if client_sock in readable:
                                try:
                                    data = client_sock.recv(1024)
                                except OSError:
                                    data = b""
                                if not data:
                                    client_gone.set()
                                    try:
                                        up_sock.shutdown(socket.SHUT_RDWR)
                                    except OSError:
                                        pass
                                    break
                                client_extra_bytes.set()

                    watcher = threading.Thread(target=_watch_client_disconnect, daemon=True)
                    watcher.start()

                try:
                    while not client_gone.is_set():
                        chunk = resp.read1(4096)
                        if not chunk:
                            break
                        self.wfile.write(f"{len(chunk):x}\r\n".encode("ascii"))
                        self.wfile.write(chunk)
                        self.wfile.write(b"\r\n")
                        self.wfile.flush()
                    if not client_gone.is_set():
                        self.wfile.write(b"0\r\n\r\n")
                        self.wfile.flush()
                    else:
                        self.close_connection = True
                except (BrokenPipeError, ConnectionResetError, OSError, http.client.HTTPException):
                    self.close_connection = True
                finally:
                    stop_watch.set()
                    if wake_w >= 0:
                        try:
                            os.write(wake_w, b"x")
                        except OSError:
                            pass
                    if watcher is not None:
                        watcher.join(timeout=1.0)
                    for fd in (wake_r, wake_w):
                        if fd >= 0:
                            try:
                                os.close(fd)
                            except OSError:
                                pass
                    if client_gone.is_set() or client_extra_bytes.is_set():
                        self.close_connection = True
                return

            has_no_body = (
                method == "HEAD"
                or resp.status in (204, 304)
                or (100 <= resp.status < 200)
            )
            cl_hdr = resp.getheader("Content-Length")

            self.send_response(resp.status, resp.reason)
            for k, v in resp.getheaders():
                kl = k.lower()
                if kl in resp_hop or kl in ("server", "date", SELF_MARKER_HEADER.lower()):
                    continue
                self.send_header(k, v)
            if self._is_main_html_path() and "text/html" in resp_ct:
                self.send_header(SELF_MARKER_HEADER, self.server.instance_id)

            if has_no_body:
                if cl_hdr is None and resp.status not in (204, 304) and method != "HEAD":
                    self.send_header("Content-Length", "0")
                self.end_headers()
                try:
                    resp.read()
                except Exception:
                    pass
                return

            if cl_hdr is not None:
                self.end_headers()
                try:
                    while True:
                        chunk = resp.read(65536)
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError, OSError):
                    self.close_connection = True
            else:
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                try:
                    while True:
                        chunk = resp.read1(32768)
                        if not chunk:
                            break
                        self.wfile.write(f"{len(chunk):x}\r\n".encode("ascii"))
                        self.wfile.write(chunk)
                        self.wfile.write(b"\r\n")
                        self.wfile.flush()
                    self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError, OSError):
                    self.close_connection = True
        finally:
            try:
                resp.close()
            except Exception:
                pass
            try:
                conn.close()
            except Exception:
                pass

    def do_GET(self) -> None:
        self._proxy_request("GET")

    def do_HEAD(self) -> None:
        self._proxy_request("HEAD")

    def do_POST(self) -> None:
        self._proxy_request("POST")

    def do_PUT(self) -> None:
        self._proxy_request("PUT")

    def do_DELETE(self) -> None:
        self._proxy_request("DELETE")

    def do_PATCH(self) -> None:
        self._proxy_request("PATCH")

    def do_OPTIONS(self) -> None:
        self._proxy_request("OPTIONS")


def _write_private_file(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + f".tmp.{os.getpid()}")
    tmp.write_text(content, encoding="utf-8")
    try:
        tmp.chmod(0o600)
    except OSError:
        pass
    tmp.replace(path)


def _cleanup_runtime_files(data_dir: Path, expected_pid: Optional[int] = None) -> None:
    pid_file = data_dir / "daemon.pid"
    rt_file = data_dir / "runtime.json"
    if expected_pid is not None and pid_file.is_file():
        try:
            cur_pid = int(pid_file.read_text(encoding="utf-8").strip())
            if cur_pid != expected_pid:
                return
        except Exception:
            pass
    for fp in (pid_file, rt_file):
        try:
            if fp.exists():
                fp.unlink()
        except OSError:
            pass


def serve_foreground(
    *,
    port: int,
    data_dir: Path,
    collie_dir: Path,
    static_dir: Optional[Path] = None,
    active_interval: Optional[float] = None,
    idle_interval: Optional[float] = None,
    lookback_days: Optional[int] = None,
    upstream_url: Optional[str] = None,
    fallback_upstream_url: Optional[str] = None,
    allowed_origin_ports: Optional[Iterable[int]] = None,
) -> int:
    cfg = _load_config(data_dir)
    act_iv = active_interval if active_interval is not None else _resolve_float(
        cfg, "sse_active_interval_sec", DEFAULT_ACTIVE_INTERVAL, 0.2, 30.0
    )
    idle_iv = idle_interval if idle_interval is not None else _resolve_float(
        cfg, "sse_idle_interval_sec", DEFAULT_IDLE_INTERVAL, 0.5, 60.0
    )
    lb_days = lookback_days if lookback_days is not None else _resolve_int(
        cfg, "lookback_days", DEFAULT_LOOKBACK_DAYS, 1, 90
    )
    if upstream_url is not None:
        raw_up = str(upstream_url).strip()
    elif "upstream_url" in cfg:
        raw_up = str(cfg.get("upstream_url") if cfg.get("upstream_url") is not None else "").strip()
    else:
        raw_up = AUTO_UPSTREAM_VALUE

    if is_auto_upstream(raw_up):
        up_arg = AUTO_UPSTREAM_VALUE
    else:
        _, _, up_arg = parse_loopback_upstream(raw_up, DEFAULT_UPSTREAM_URL)

    _, _, fb_url = parse_loopback_upstream(
        fallback_upstream_url
        if fallback_upstream_url is not None
        else str(cfg.get("fallback_upstream_url") or DEFAULT_FALLBACK_UPSTREAM_URL),
        DEFAULT_FALLBACK_UPSTREAM_URL,
    )
    cors_ports = (
        _parse_allowed_origin_ports(list(allowed_origin_ports))
        if allowed_origin_ports is not None
        else _parse_allowed_origin_ports(cfg.get("allowed_origin_ports"))
    )
    st_dir = static_dir or (_SCRIPT_DIR / "static")
    instance_id = uuid.uuid4().hex[:16]

    data_dir.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(data_dir, 0o700)
    except OSError:
        pass

    server = TaskRadarServer(
        (DEFAULT_HOST, port),
        TaskRadarHandler,
        collie_dir=collie_dir,
        static_dir=st_dir,
        data_dir=data_dir,
        instance_id=instance_id,
        active_interval=act_iv,
        idle_interval=idle_iv,
        lookback_days=lb_days,
        upstream_url=up_arg,
        fallback_upstream_url=fb_url,
        allowed_origin_ports=cors_ports,
    )

    my_pid = os.getpid()
    _write_private_file(data_dir / "daemon.pid", f"{my_pid}\n")
    _write_private_file(
        data_dir / "runtime.json",
        json.dumps(
            {
                "plugin": PLUGIN_ID,
                "version": __version__,
                "pid": my_pid,
                "port": server.bound_port,
                "instance_id": instance_id,
                "upstream_mode": server.upstream_mode,
                "upstream_url": server.upstream_url,
                "fallback_upstream_url": server.fallback_upstream_url,
                "started_at": server.started_at,
                "data_dir": str(data_dir.resolve()),
            },
            ensure_ascii=False,
        )
        + "\n",
    )
    _log(
        f"serving proxy on http://{DEFAULT_HOST}:{server.bound_port}/ -> "
        f"{server.upstream_url} [mode={server.upstream_mode}] "
        f"(fallback {server.fallback_upstream_url}, pid={my_pid})",
        data_dir,
    )

    shutdown_started = threading.Event()

    def _request_shutdown(signum: int, _frame: Any) -> None:
        if shutdown_started.is_set():
            return
        shutdown_started.set()
        server.stop_event.set()
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _request_shutdown)
    signal.signal(signal.SIGINT, _request_shutdown)

    try:
        server.serve_forever(poll_interval=0.25)
    finally:
        server.stop_event.set()
        try:
            server.server_close()
        except Exception:
            pass
        _cleanup_runtime_files(data_dir, expected_pid=my_pid)
        _log(f"shutdown complete (pid={my_pid})", data_dir)
    return 0


def start_service(home: Optional[Path] = None, port_override: Optional[int] = None) -> int:
    cdir = _collie_dir(home)
    data_dir = cdir / PLUGIN_ID
    data_dir.mkdir(parents=True, exist_ok=True)
    cfg = _load_config(data_dir)
    port = _resolve_port(cfg, port_override)

    pid_file = data_dir / "daemon.pid"
    if pid_file.is_file():
        try:
            old_pid = int(pid_file.read_text(encoding="utf-8").strip())
        except Exception:
            old_pid = 0
        if old_pid > 0 and is_task_radar_process(old_pid, expected_data_dir=data_dir):
            ok, hdata = _probe_health(port)
            if ok and int(hdata.get("pid") or 0) == old_pid:
                print(f"task-radar is already running (PID={old_pid}, http://{DEFAULT_HOST}:{port}/)")
                return 0
            stop_service(home)
        else:
            _cleanup_runtime_files(data_dir)

    if _is_port_open(port):
        print(f"Error: 127.0.0.1:{port} is already occupied by another process", file=sys.stderr)
        return 1

    log_path = data_dir / "task-radar.log"
    cmd = [
        sys.executable,
        "-I",
        str(Path(__file__).resolve()),
        "--serve",
        "--port",
        str(port),
        "--data-dir",
        str(data_dir.resolve()),
        "--collie-dir",
        str(cdir.resolve()),
    ]
    env = dict(os.environ)
    env["COLLIE_DIR"] = str(cdir.resolve())
    env.pop("COLLIE_PLUGIN_ID", None)
    with log_path.open("a", encoding="utf-8") as log_fh:
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=log_fh,
            stderr=log_fh,
            start_new_session=True,
            close_fds=True,
            env=env,
        )

    deadline = time.monotonic() + 6.0
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            print(f"Error: task-radar exited prematurely on startup (code={proc.returncode})", file=sys.stderr)
            return 1
        ok, hdata = _probe_health(port, timeout=0.5)
        if ok and int(hdata.get("pid") or 0) == proc.pid:
            mode_tag = f" [{hdata.get('upstream_mode')}]" if hdata.get("upstream_mode") else ""
            _log(f"start_service ok (pid={proc.pid}, port={port})", data_dir)
            print(
                f"Started task-radar proxy service (PID={proc.pid}, "
                f"http://{DEFAULT_HOST}:{port}/ -> {hdata.get('upstream') or DEFAULT_UPSTREAM_URL}{mode_tag})"
            )
            return 0
        time.sleep(0.12)

    try:
        os.kill(proc.pid, signal.SIGTERM)
    except OSError:
        pass
    print(f"Error: task-radar health probe timed out (http://{DEFAULT_HOST}:{port}/_task_radar/health)", file=sys.stderr)
    return 1


def stop_service(home: Optional[Path] = None) -> int:
    cdir = _collie_dir(home)
    data_dir = cdir / PLUGIN_ID
    pid_file = data_dir / "daemon.pid"

    pid = 0
    if pid_file.is_file():
        try:
            pid = int(pid_file.read_text(encoding="utf-8").strip())
        except Exception:
            pid = 0

    if pid <= 0 or not _is_pid_running(pid):
        _cleanup_runtime_files(data_dir)
        print("task-radar is not running (cleaned up stale runtime files)")
        return 0

    if not is_task_radar_process(pid, expected_data_dir=data_dir):
        _cleanup_runtime_files(data_dir)
        print(f"task-radar PID={pid} ownership check failed; ignored and cleaned stale PID file")
        return 0

    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        pass

    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        if not _is_pid_running(pid):
            break
        time.sleep(0.1)

    if _is_pid_running(pid):
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
        time.sleep(0.15)

    _cleanup_runtime_files(data_dir)
    _log(f"stop_service completed (pid={pid})", data_dir)
    print(f"Stopped task-radar service (PID={pid})")
    return 0


def restart_service(home: Optional[Path] = None, port_override: Optional[int] = None) -> int:
    rc = stop_service(home)
    if rc != 0:
        return rc
    return start_service(home, port_override=port_override)


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Collie task-radar transparent reverse proxy + telemetry service")
    parser.add_argument("--start-service", action="store_true", help="Start background proxy and telemetry service")
    parser.add_argument("--stop-service", action="store_true", help="Stop background proxy and telemetry service")
    parser.add_argument("--restart-service", action="store_true", help="Restart background proxy and telemetry service")
    parser.add_argument("--serve", action="store_true", help="Run proxy and telemetry service in foreground")
    parser.add_argument("--port", type=int, default=None, help="Loopback listen port on 127.0.0.1")
    parser.add_argument("--data-dir", type=str, default=None, help="Runtime data directory (daemon.pid / runtime.json / log)")
    parser.add_argument("--collie-dir", type=str, default=None, help="Read-only Collie data directory (default ~/.collie)")
    parser.add_argument("--upstream", type=str, default=None, help="Primary loopback upstream URL or 'auto' (default 'auto')")
    parser.add_argument("--fallback-upstream", type=str, default=None, help="Fallback loopback upstream URL (default http://127.0.0.1:7788)")
    args = parser.parse_args(argv)

    home = _home_dir()
    if args.start_service:
        return start_service(home, port_override=args.port)
    if args.stop_service:
        return stop_service(home)
    if args.restart_service:
        return restart_service(home, port_override=args.port)
    if args.serve:
        cdir = Path(args.collie_dir).expanduser() if args.collie_dir else _collie_dir(home)
        ddir = Path(args.data_dir).expanduser() if args.data_dir else (cdir / PLUGIN_ID)
        cfg = _load_config(ddir)
        port = _resolve_port(cfg, args.port)
        return serve_foreground(
            port=port,
            data_dir=ddir,
            collie_dir=cdir,
            upstream_url=args.upstream,
            fallback_upstream_url=args.fallback_upstream,
        )

    parser.print_help()
    return 2


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
"""Thin read-only HTTP/SSE bridge for Antigravity native swarm_board.

Architecture:
1. Launches the unmodified local Antigravity `swarm_board/main.mjs` child process
   via Node.js + `sidecar_sdk/register_loader.js` on a private loopback port,
   with SWARM_OVERVIEW / SWARM_GRAPH_TAB / SWARM_RAW_TAB enabled and
   ANTIGRAVITY_AGENTAPI_EXE=/bin/false (100% read-only, zero RPC calls).
2. Serves a minimal Collie-native top Swarm/Agent switcher shell at `/`,
   discovery API at `/api/swarms`, real-time SSE at `/api/events`,
   health probe at `/api/health`, and topic action at `/topic-swarm`.
3. Proxies original `swarm_board` HTML at `/board/` and ALL original static
   assets & data APIs (`/styles.css`, `/hive.css`, `/app.js`, `/gif.js`,
   `/hive.js`, `/preload.js`, `/narrator_bootstrap.js`, `/api/swarm`,
   `/api/swarm/raw`, `/api/swarm/messages`, `/api/frame`) with full proxy-prefix
   compatibility under Collie Hub `/plugins/agy-swarm-viewer/`.
4. Enforces strict read-only boundary: rejects non-GET/HEAD methods (405) and
   blocks `/_sidecar/*` (403).
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import http.client
import json
import os
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, unquote, urlsplit

from deps import (
    check_dependencies,
    find_agy_bin as _find_agy_bin,
    find_node_bin as _find_node_bin,
    find_sidecar_sdk_loader as _find_sidecar_sdk_loader,
    find_swarm_board_dir as _find_swarm_board_dir,
)
from discovery import (
    build_topic_swarm_response,
    build_worker_swarm_response,
    default_app_data_dirs,
    default_herd_db_path,
    discover_swarms,
    resolve_topic_name_from_herd,
    resolve_topic_swarm,
)
from hub_client import CollieHubClient, HubAPIError, validate_web_base_url
from member_detail import build_member_detail
from projection import (
    DEFAULT_MAX_PROJECTED_TOPICS,
    default_projection_root,
    ensure_safe_projection_root,
    is_projection_id,
)
from prompts import list_templates
from swarm_store import (
    EXTERNAL_SENDER,
    ManagedSwarmStore,
    default_managed_root,
    derive_ui_token,
    discover_available_agent_kinds,
    is_external_sender,
    is_managed_id,
    validate_member_name,
    validate_slug,
    verify_member_token,
)
from wake_engine import WakeEngine

VERSION = "0.3.1"
PLUGIN_DIR = Path(__file__).resolve().parent
STATIC_DIR = PLUGIN_DIR / "static"
PLUGIN_PROXY_PREFIX = "/plugins/agy-swarm-viewer"
MAX_JSON_BODY_BYTES = 256 * 1024

HOP_BY_HOP = frozenset({
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailers",
    "transfer-encoding",
    "upgrade",
})

UPSTREAM_EXACT_ROUTES = {
    "/styles.css": "/styles.css",
    "/hive.css": "/hive.css",
    "/app.js": "/app.js",
    "/gif.js": "/gif.js",
    "/hive.js": "/hive.js",
    "/preload.js": "/preload.js",
    "/narrator_bootstrap.js": "/narrator_bootstrap.js",
    "/api/swarm": "/api/swarm",
    "/api/swarm/raw": "/api/swarm/raw",
    "/api/swarm/messages": "/api/swarm/messages",
    "/api/frame": "/api/frame",
    "/board": "/",
    "/board/": "/",
}

SHELL_STATIC = {
    "/shell.css": ("shell.css", "text/css; charset=utf-8"),
    "/shell.js": ("shell.js", "application/javascript; charset=utf-8"),
    "/i18n.js": ("i18n.js", "application/javascript; charset=utf-8"),
}

HIVE_FRAME_NEEDLE = "src:`/api/frame?"
HIVE_FRAME_REPLACEMENT = 'src:`${window.__colliePluginProxyPrefix||""}/api/frame?'
HIVE_CLOSED_NEEDLE = (
    "const closed = !team.some(m=>!m.killed && m.status==='working') && !attention.some(a=>a.sys) &&\n"
    "      !!lastP && lastP.a==='coordinator' && /^(@[A-Za-z0-9_-]+[\\s,:–—-]*)*(?:\\*\\*|\\*|`|_)?\\[done\\]/i.test(lastP.x);"
)
HIVE_CLOSED_REPLACEMENT = (
    "const closed = !team.some(m=>!m.killed && m.status==='working') && !attention.some(a=>a.sys) &&\n"
    "      ((snap.managed_all_stopped === true) || (!!lastP && lastP.a==='coordinator' && /^(@[A-Za-z0-9_-]+[\\s,:–—-]*)*(?:\\*\\*|\\*|`|_)?\\[done\\]/i.test(lastP.x)));"
)
HIVE_MEMBER_KILLED_NEEDLE = "killed:!!m.killed,"
HIVE_MEMBER_KILLED_REPLACEMENT = "killed:!!m.killed, hubStopped:!!m.stopped,"
HIVE_FALLBACK_STATE_NEEDLE = (
    "const fallbackState = (x, lp) => x.killed ? (x.trouble || !lp ? 'stopped' : 'done') : (x.trouble || x.status==='waiting_on') ? 'blocked' :"
)
HIVE_FALLBACK_STATE_REPLACEMENT = (
    "const fallbackState = (x, lp) => (x.killed || x.hubStopped) ? (x.trouble || !lp ? 'stopped' : 'done') : (x.trouble || x.status==='waiting_on') ? 'blocked' :"
)
PRELOAD_BOOT_NEEDLE = "if (!isRemoteHost && conversationId) resolveProjectId();"
PRELOAD_BOOT_REPLACEMENT = "/* agy-swarm-viewer read-only bridge: skip eager metadata POST */"
BOARD_BODY_CLOSE_NEEDLE = "</body>"
BOARD_I18N_SCRIPT_TAG = '<script src="/i18n.js"></script>\n</body>'


def find_agy_bin() -> str:
    found = _find_agy_bin()
    if found:
        return found
    raise FileNotFoundError("Antigravity CLI `agy` binary not found in PATH or ~/.local/bin/agy")


def find_node_bin() -> str:
    found = _find_node_bin()
    if found:
        return found
    raise FileNotFoundError("node binary not found")


def find_swarm_board_dir() -> Path:
    found = _find_swarm_board_dir()
    if found is not None:
        return found
    raise FileNotFoundError("Antigravity builtin swarm_board (main.mjs + index.html) not found")


def find_sidecar_sdk_loader() -> Path:
    found = _find_sidecar_sdk_loader()
    if found is not None:
        return found
    raise FileNotFoundError("Antigravity sidecar_sdk/register_loader.js not found")


def pick_free_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class UpstreamSwarmBoard:
    """Manages the unmodified read-only Node.js `swarm_board/main.mjs` child process."""

    def __init__(
        self,
        *,
        swarm_board_dir: Path,
        sidecar_loader: Path,
        node_bin: str,
        enable_overview: bool = True,
        enable_graph_tab: bool = True,
        enable_raw_tab: bool = True,
        app_data_dir_override: Optional[str] = None,
    ) -> None:
        self.swarm_board_dir = swarm_board_dir
        self.sidecar_loader = sidecar_loader
        self.node_bin = node_bin
        self.enable_overview = enable_overview
        self.enable_graph_tab = enable_graph_tab
        self.enable_raw_tab = enable_raw_tab
        self.app_data_dir_override = app_data_dir_override
        self._lock = threading.Lock()
        self._proc: Optional[subprocess.Popen[str]] = None
        self._port: int = 0
        self._sidecar_token: str = ""
        self._stopping = False

    @property
    def port(self) -> int:
        return self._port

    @property
    def sidecar_token(self) -> str:
        return self._sidecar_token

    @property
    def pid(self) -> int:
        p = self._proc
        return p.pid if p is not None and p.poll() is None else 0

    def is_alive(self) -> bool:
        p = self._proc
        return p is not None and p.poll() is None and self._port > 0

    def start(self, wait_timeout: float = 8.0) -> int:
        with self._lock:
            if self.is_alive():
                return self._port
            self._stopping = False
            port = pick_free_loopback_port()
            sidecar_token = secrets.token_hex(32)
            auth_guard_path = PLUGIN_DIR / "sidecar_auth_guard.mjs"
            if not auth_guard_path.is_file():
                raise FileNotFoundError(f"missing sidecar auth guard: {auth_guard_path}")
            env = dict(os.environ)
            env.pop("ANTIGRAVITY_EXECUTABLE_DATA_DIR", None)
            env.pop("ANTIGRAVITY_CONVERSATION_ID", None)
            env.pop("ANTIGRAVITY_PROJECT_ID", None)
            env.pop("AGY_SWARM_API_TOKEN", None)
            env.pop("AGY_SWARM_HUB_TOKEN", None)
            env.pop("COLLIE_SWARM_TOKEN", None)
            env.pop("COLLIE_SWARM_MEMBER_TOKEN", None)
            env["ANTIGRAVITY_SIDECAR_UI_TOKEN"] = sidecar_token
            env["AGY_SWARM_SIDECAR_TOKEN"] = sidecar_token
            if self.app_data_dir_override:
                env["ANTIGRAVITY_SIDECAR_APP_DATA_DIR"] = self.app_data_dir_override
            env["ANTIGRAVITY_LS_ADDRESS"] = "127.0.0.1:1"
            env["ANTIGRAVITY_CSRF_TOKEN"] = "readonly"
            env["ANTIGRAVITY_SIDECAR_WEB_PORT"] = str(port)
            env["ANTIGRAVITY_AGENTAPI_EXE"] = "/bin/false"
            env["SWARM_OVERVIEW"] = "1" if self.enable_overview else "0"
            env["SWARM_GRAPH_TAB"] = "1" if self.enable_graph_tab else "0"
            env["SWARM_RAW_TAB"] = "1" if self.enable_raw_tab else "0"

            cmd = [
                self.node_bin,
                "--import",
                str(auth_guard_path),
                "--import",
                str(self.sidecar_loader),
                str(self.swarm_board_dir / "main.mjs"),
            ]
            self._proc = subprocess.Popen(
                cmd,
                cwd=str(self.swarm_board_dir),
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=sys.stderr,
                stderr=sys.stderr,
                text=True,
            )
            self._port = port
            self._sidecar_token = sidecar_token

        deadline = time.monotonic() + wait_timeout
        while time.monotonic() < deadline:
            if not self.is_alive():
                raise RuntimeError("upstream swarm_board exited prematurely")
            if self._probe_ready(port):
                return port
            time.sleep(0.08)
        raise RuntimeError(f"upstream swarm_board failed to listen on 127.0.0.1:{port}")

    def _probe_ready(self, port: int) -> bool:
        try:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=0.6)
            try:
                conn.request("GET", "/styles.css", headers={"X-Bridge-Sidecar-Token": self._sidecar_token})
                resp = conn.getresponse()
                resp.read()
                return resp.status == 200
            finally:
                conn.close()
        except OSError:
            return False

    def ensure_running(self) -> int:
        if self.is_alive():
            return self._port
        if self._stopping:
            raise RuntimeError("bridge is shutting down")
        return self.start(wait_timeout=5.0)

    def check_health(self) -> bool:
        if not self.is_alive():
            return False
        return self._probe_ready(self._port)

    def stop(self) -> None:
        with self._lock:
            self._stopping = True
            proc = self._proc
            self._proc = None
            self._port = 0
        if proc is None:
            return
        if proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=3.0)
            except subprocess.TimeoutExpired:
                try:
                    proc.kill()
                    proc.wait(timeout=2.0)
                except OSError:
                    pass
            except OSError:
                pass


class BridgeServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        server_address: Tuple[str, int],
        *,
        upstream: UpstreamSwarmBoard,
        instance_id: str,
        projection_upstream: Optional[UpstreamSwarmBoard] = None,
        projection_root: Optional[Path] = None,
        managed_upstream: Optional[UpstreamSwarmBoard] = None,
        managed_store: Optional[ManagedSwarmStore] = None,
        hub_client: Optional[CollieHubClient] = None,
        wake_engine: Optional[WakeEngine] = None,
        api_token: str = "",
        default_agent_kind: str = "claude",
        default_agent_model: str = "",
        public_url: str = "",
        enable_collie_projection: bool = True,
        max_projected_topics: int = DEFAULT_MAX_PROJECTED_TOPICS,
        app_data_dirs: Optional[List[Path]] = None,
        herd_db_path: Optional[Path] = None,
        feature_flags: Optional[Dict[str, bool]] = None,
    ) -> None:
        super().__init__(server_address, BridgeHandler)
        self.upstream = upstream
        self.projection_upstream = projection_upstream
        self.projection_root = projection_root or default_projection_root()
        self.managed_upstream = managed_upstream
        self.managed_store = managed_store
        self.hub_client = hub_client or CollieHubClient()
        self.api_token = (api_token or "").strip() or secrets.token_hex(24)
        self.default_agent_kind = default_agent_kind or "claude"
        self.default_agent_model = default_agent_model or ""
        self.public_url = validate_web_base_url(
            public_url or os.environ.get("AGY_SWARM_PUBLIC_URL", "")
        )
        self.last_browser_web_origin: str = ""
        self.close_drain_timeout: float = 8.0
        self.trusted_proxy_pids: Optional[set[int]] = None
        self.enable_collie_projection = enable_collie_projection
        self.max_projected_topics = max_projected_topics
        self.instance_id = instance_id
        self.started_at = time.time()
        self.app_data_dirs = app_data_dirs
        self.herd_db_path = herd_db_path
        self.feature_flags = feature_flags or {
            "overview": True,
            "graph_tab": True,
            "raw_tab": True,
            "collie_projection": enable_collie_projection,
            "managed_swarms": managed_store is not None,
        }
        self.shutdown_event = threading.Event()
        self._disc_lock = threading.Lock()
        self._disc_cv = threading.Condition(self._disc_lock)
        self._disc_refreshing = False
        self._disc_cache: Optional[Dict[str, Any]] = None
        self._disc_cache_at: float = 0.0
        self._disc_version: int = 0
        if wake_engine is not None:
            self.wake_engine: Optional[WakeEngine] = wake_engine
        elif managed_store is not None:
            self.wake_engine = WakeEngine(
                store=managed_store,
                hub=self.hub_client,
                swarm_url_provider=lambda: f"http://127.0.0.1:{self.server_address[1]}",
                api_token=self.api_token,
                on_change=self.invalidate_discovery,
            )
        else:
            self.wake_engine = None

    def invalidate_discovery(self) -> None:
        with self._disc_lock:
            self._disc_cache = None
            self._disc_cache_at = 0.0
            self._disc_version += 1
            self._disc_cv.notify_all()

    def trusted_hub_pids(self) -> set[int]:
        """Return live PIDs allowed to assert Collie Hub reverse-proxy headers (`X-Forwarded-Prefix`)."""
        pids: set[int] = set()
        if self.trusted_proxy_pids is not None:
            for p in self.trusted_proxy_pids:
                if isinstance(p, int) and p > 0:
                    pids.add(p)
            return pids
        cdir = self.hub_client.collie_dir if self.hub_client is not None else None
        if cdir is None:
            cdir = Path(os.environ.get("COLLIE_DIR") or os.environ.get("COLLIE_HOME") or (Path.home() / ".collie")).expanduser()

        def _is_alive(pid: int) -> bool:
            if pid <= 0:
                return False
            try:
                os.kill(pid, 0)
                return True
            except ProcessLookupError:
                return False
            except PermissionError:
                return False
            except OSError:
                return False

        lock_file = Path(cdir) / "hub.lock"
        if lock_file.is_file():
            try:
                txt = lock_file.read_text(encoding="utf-8", errors="replace")
                m = re.search(r"\bpid=(\d+)\b", txt)
                if m:
                    pid = int(m.group(1))
                    if _is_alive(pid):
                        pids.add(pid)
            except (OSError, ValueError):
                pass
        if not pids:
            pid_file = Path(cdir) / "hub.pid"
            if pid_file.is_file():
                try:
                    pid = int(pid_file.read_text(encoding="utf-8", errors="replace").strip())
                    if _is_alive(pid):
                        pids.add(pid)
                except (OSError, ValueError):
                    pass
        return pids

    def get_discovery(self, force: bool = False, include_topics: Optional[List[str]] = None) -> Dict[str, Any]:
        if self.wake_engine is not None:
            self.wake_engine.trigger_sync_active_swarms_async()
        extra = [str(t).strip() for t in (include_topics or []) if str(t).strip()]
        if extra:
            data = discover_swarms(
                app_data_dirs=self.app_data_dirs,
                herd_db_path=self.herd_db_path,
                projection_root=self.projection_root,
                enable_collie_projection=self.enable_collie_projection,
                max_projected_topics=self.max_projected_topics,
                include_topics=extra,
                managed_store=self.managed_store,
            )
            data["features"] = dict(self.feature_flags)
            return data

        # Single-flight coalescing: concurrent callers & SSE streams share one scan.
        with self._disc_cv:
            now = time.monotonic()
            if not force and self._disc_cache is not None and (now - self._disc_cache_at) < 1.0:
                return self._disc_cache
            while self._disc_refreshing:
                self._disc_cv.wait(timeout=2.0)
                if self._disc_cache is not None and (time.monotonic() - self._disc_cache_at) < 1.0:
                    return self._disc_cache
            self._disc_refreshing = True
            start_ver = self._disc_version

        try:
            data = discover_swarms(
                app_data_dirs=self.app_data_dirs,
                herd_db_path=self.herd_db_path,
                projection_root=self.projection_root,
                enable_collie_projection=self.enable_collie_projection,
                max_projected_topics=self.max_projected_topics,
                include_topics=None,
                managed_store=self.managed_store,
            )
            data["features"] = dict(self.feature_flags)
        finally:
            with self._disc_cv:
                self._disc_refreshing = False
                if "data" in locals():
                    # Only cache if no invalidation raced mid-scan; still return fresh data
                    if self._disc_version == start_ver:
                        self._disc_cache = data
                        self._disc_cache_at = time.monotonic()
                self._disc_cv.notify_all()
        return data


class BridgeHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server: BridgeServer

    def setup(self) -> None:
        super().setup()
        # Connection-scoped loopback peer identity cache (TCP peer cannot change on a socket;
        # avoids per-request `lsof` subprocesses on macOS keep-alive connections).
        self._loopback_peer_cache: Optional[Tuple[bool, bool, bool]] = None
        self._loopback_peer_hub_pids: Optional[frozenset[int]] = None

    def log_message(self, fmt: str, *args: Any) -> None:
        sys.stderr.write(f"[agy-swarm-viewer] {self.address_string()} - {fmt % args}\n")

    def _send_bytes(
        self,
        status: int,
        content_type: str,
        body: bytes,
        *,
        extra_headers: Optional[Dict[str, str]] = None,
        head_only: bool = False,
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        if not head_only and body:
            self.wfile.write(body)

    def _send_json(self, status: int, obj: Any, *, head_only: bool = False) -> None:
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self._send_bytes(
            status,
            "application/json; charset=utf-8",
            raw,
            extra_headers={"Cache-Control": "no-store"},
            head_only=head_only,
        )

    def _reject_write(self) -> None:
        self.close_connection = True
        self._send_bytes(
            405,
            "application/json; charset=utf-8",
            json.dumps({"error": "method not allowed on read-only route"}).encode("utf-8"),
            extra_headers={"Allow": "GET, HEAD", "Cache-Control": "no-store", "Connection": "close"},
        )

    def _read_json_body(self) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
        raw_len = (self.headers.get("Content-Length") or "0").strip()
        try:
            length = int(raw_len)
        except ValueError:
            return (None, "invalid Content-Length")
        if length < 0 or length > MAX_JSON_BODY_BYTES:
            return (None, f"request body too large (max {MAX_JSON_BODY_BYTES} bytes)")
        if length == 0:
            return ({}, None)
        raw = self.rfile.read(length)
        try:
            obj = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            return (None, "invalid JSON body")
        if not isinstance(obj, dict):
            return (None, "JSON body must be an object")
        return (obj, None)

    def _single_query_param(self, qs: Dict[str, List[str]], key: str, default: str = "") -> str:
        vals = qs.get(key)
        if not vals:
            return default
        if len(vals) > 1:
            raise ValueError(f"duplicate query parameter {key!r}")
        return (vals[0] or "").strip()

    def _socket_inode_owned_by_pids(self, inode: str, pids: set[int]) -> bool:
        if not inode or not pids:
            return False
        target = f"socket:[{inode}]"
        for pid in pids:
            fd_dir = Path(f"/proc/{pid}/fd")
            try:
                for entry in fd_dir.iterdir():
                    try:
                        if os.readlink(entry) == target:
                            return True
                    except OSError:
                        continue
            except OSError:
                continue
        return False

    def _inspect_loopback_peer_darwin(
        self, client_port: int, server_port: int, my_uid: int, hub_pids: set[int]
    ) -> Tuple[bool, bool, bool]:
        """Fail-closed macOS loopback peer UID & PID inspection via `lsof`."""
        try:
            proc = subprocess.run(
                ["lsof", "-nP", f"-iTCP:{client_port}", "-sTCP:ESTABLISHED", "-F", "upn"],
                capture_output=True,
                text=True,
                timeout=2.0,
            )
        except (OSError, subprocess.SubprocessError):
            return (False, False, False)
        if proc.returncode != 0:
            return (False, False, False)
        cur_pid: Optional[int] = None
        cur_uid: Optional[int] = None
        for line in proc.stdout.splitlines():
            if not line:
                continue
            tag, val = line[0], line[1:]
            if tag == "p":
                try:
                    cur_pid = int(val)
                except ValueError:
                    cur_pid = None
                cur_uid = None
            elif tag == "u":
                try:
                    cur_uid = int(val)
                except ValueError:
                    cur_uid = None
            elif tag == "n":
                if f":{client_port}->" in val and val.endswith(f":{server_port}"):
                    if cur_uid is None or cur_pid is None:
                        return (False, False, False)
                    if cur_uid != my_uid:
                        return (False, False, True)
                    return (True, cur_pid in hub_pids, False)
        return (False, False, False)

    def _inspect_loopback_peer(self) -> Tuple[bool, bool, bool]:
        """Fail-closed loopback peer inspection returning `(same_uid_verified, peer_is_hub, known_different_uid)`.

        Security properties:
        - Non-loopback client IPs always fail closed `(False, False, False)`.
        - On Linux, reads `/proc/net/tcp` (or `/proc/net/tcp6`) to verify peer UID == `os.getuid()`
          and checks whether the peer socket inode belongs to a live Collie Hub PID (`hub.lock`/`hub.pid`).
          Unreadable procfs or missing socket rows ALWAYS fail closed `(False, False, False)`.
        - On macOS (`darwin`), uses `lsof` to verify peer UID and Hub PID; any failure fails closed.
        - On all other platforms, fails closed `(False, False, False)` so callers must use explicit tokens.
        """
        hub_pids = frozenset(self.server.trusted_hub_pids())
        cached = getattr(self, "_loopback_peer_cache", None)
        cached_hub_pids = getattr(self, "_loopback_peer_hub_pids", None)
        if cached is not None and cached_hub_pids == hub_pids:
            return cached

        def _ret(res: Tuple[bool, bool, bool]) -> Tuple[bool, bool, bool]:
            # Cache only confirmed peer identities (same-UID or confirmed different-UID).
            # Inspection failures `(False, False, False)` stay uncached so transient failures
            # fail closed for this request while allowing subsequent requests to re-verify.
            if res[0] or res[2]:
                self._loopback_peer_cache = res
                self._loopback_peer_hub_pids = hub_pids
            return res

        try:
            client_ip, client_port = self.client_address[0], int(self.client_address[1])
            server_port = int(self.server.server_address[1])
        except Exception:
            return _ret((False, False, False))
        if client_ip not in ("127.0.0.1", "::1", "::ffff:127.0.0.1"):
            return _ret((False, False, False))
        try:
            my_uid = os.getuid()
        except AttributeError:
            return _ret((False, False, False))

        if sys.platform.startswith("linux"):
            is_v6 = ":" in client_ip and client_ip != "::ffff:127.0.0.1"
            table_path = "/proc/net/tcp6" if is_v6 else "/proc/net/tcp"
            try:
                lines = Path(table_path).read_text(encoding="utf-8", errors="replace").splitlines()[1:]
            except OSError:
                return _ret((False, False, False))
            v6_loopback = {"00000000000000000000000001000000", "0000000000000000FFFF00000100007F"}
            for ln in lines:
                cols = ln.split()
                if len(cols) < 10:
                    continue
                try:
                    lip, lp_hex = cols[1].split(":")
                    _rip, rp_hex = cols[2].split(":")
                    if int(lp_hex, 16) == client_port and int(rp_hex, 16) == server_port:
                        if is_v6:
                            if lip.upper() not in v6_loopback:
                                continue
                        else:
                            if lip.upper() != "0100007F":
                                continue
                        peer_uid = int(cols[7])
                        if peer_uid != my_uid:
                            return _ret((False, False, True))
                        inode = cols[9].strip()
                        is_hub = self._socket_inode_owned_by_pids(inode, hub_pids)
                        return _ret((True, is_hub, False))
                except ValueError:
                    continue
            return _ret((False, False, False))

        if sys.platform == "darwin":
            return _ret(self._inspect_loopback_peer_darwin(client_port, server_port, my_uid, hub_pids))

        return _ret((False, False, False))

    def _is_same_uid_loopback_peer(self) -> bool:
        """Fail-closed check returning True ONLY when peer is verified as same-UID loopback."""
        same_uid, _is_hub, _diff_uid = self._inspect_loopback_peer()
        return same_uid

    def _is_loopback_origin(self, origin: str) -> bool:
        try:
            p = urlsplit(origin.strip())
            host = (p.hostname or "").lower()
            if p.scheme not in ("http", "https") or host not in ("127.0.0.1", "localhost", "::1"):
                return False
            # If port is specified, require exact match to our own listening port when via Hub proxy rewrite
            port = p.port
            if port is not None and port != int(self.server.server_address[1]):
                return False
            return True
        except ValueError:
            return False

    def _has_valid_hub_proxy_headers(self) -> bool:
        """Return True ONLY when the TCP peer is verified to be the live Collie Hub process
        (same UID + Hub PID socket ownership) AND carries valid Collie Hub proxy headers.

        Never trusts client-supplied `X-Forwarded-Prefix` from arbitrary local processes.
        """
        same_uid, peer_is_hub, _diff_uid = self._inspect_loopback_peer()
        if not (same_uid and peer_is_hub):
            return False
        xfp_vals = self.headers.get_all("X-Forwarded-Prefix") or []
        if len(xfp_vals) != 1 or xfp_vals[0].strip().rstrip("/") != PLUGIN_PROXY_PREFIX:
            return False
        origin = (self.headers.get("Origin") or "").strip()
        if origin and not self._is_loopback_origin(origin):
            return False
        return True

    def _has_admin_token(self) -> bool:
        expected = self.server.api_token
        if not expected:
            return False
        provided = (self.headers.get("X-Swarm-Token") or "").strip()
        if not provided:
            auth = (self.headers.get("Authorization") or "").strip()
            if auth.lower().startswith("bearer "):
                provided = auth[7:].strip()
        return bool(provided and hmac.compare_digest(provided, expected))

    def _has_ui_token(self) -> bool:
        ui_expected = derive_ui_token(self.server.api_token)
        ui_provided = (self.headers.get("X-Swarm-UI-Token") or "").strip()
        return bool(ui_provided and ui_expected and hmac.compare_digest(ui_provided, ui_expected))

    def _verify_live_member_token(self, raw_member_tok: str) -> Optional[Tuple[str, str, str]]:
        """Verify HMAC signature AND live member existence (`not killed` + matching `member_uid`)."""
        if not raw_member_tok:
            return None
        verified = verify_member_token(self.server.api_token, raw_member_tok)
        if verified is None:
            return None
        store = self.server.managed_store
        if store is None:
            return None
        slug, member, member_uid = verified
        if not store.verify_live_member(slug, member, member_uid):
            return None
        return verified

    def _has_valid_member_token(self) -> bool:
        raw_member_tok = (self.headers.get("X-Swarm-Member-Token") or "").strip()
        return self._verify_live_member_token(raw_member_tok) is not None

    def _authorize_loopback_read(self) -> bool:
        """Fail-closed loopback read gate:
        - Confirmed different OS user -> ALWAYS rejected (403).
        - Verified same-UID loopback peer -> allowed.
        - Peer inspection unavailable (unreadable procfs, missing lsof, or unsupported OS) ->
          fail-closed unless caller presents explicit cryptographic token (admin or live member).
        """
        same_uid, _is_hub, known_different_uid = self._inspect_loopback_peer()
        if known_different_uid:
            return False
        if same_uid:
            return True
        return self._has_admin_token() or self._has_valid_member_token()

    def _authorize_managed_write(self) -> Optional[Tuple[str, Optional[str], Optional[str], Optional[str]]]:
        """Enforce authenticated, identity-bound write access for `/api/managed/*`.

        Returns `(auth_role, bound_slug, bound_member, bound_member_uid)` or `None` (having sent 401/403):
        1. Confirmed cross-user loopback peer -> always rejected `403`.
        2. `admin`: valid explicit instance `X-Swarm-Token` / `Authorization: Bearer <api_token>`.
        3. `member`: valid explicit HMAC-scoped `X-Swarm-Member-Token` bound to a live
           (non-killed) `(slug, member, member_uid)`.
        4. `ui`: valid `X-Swarm-UI-Token` + unforgeable Collie Hub proxy peer verification
           (same-UID + Hub PID socket ownership + `X-Forwarded-Prefix`).

        Fail-closed when peer inspection is unavailable (only explicit cryptographic tokens pass).
        """
        _same_uid, _peer_is_hub, known_different_uid = self._inspect_loopback_peer()
        if known_different_uid:
            self.close_connection = True
            self._send_bytes(
                403,
                "application/json; charset=utf-8",
                json.dumps({"ok": False, "error": "cross-user loopback access rejected"}, ensure_ascii=False).encode("utf-8"),
                extra_headers={"Cache-Control": "no-store", "Connection": "close"},
            )
            return None

        if self._has_admin_token():
            return ("admin", None, None, None)

        raw_member_tok = (self.headers.get("X-Swarm-Member-Token") or "").strip()
        if raw_member_tok:
            verified = self._verify_live_member_token(raw_member_tok)
            if verified is not None:
                return ("member", verified[0], verified[1], verified[2])
            self.close_connection = True
            self._send_bytes(
                401,
                "application/json; charset=utf-8",
                json.dumps({"ok": False, "error": "invalid or revoked X-Swarm-Member-Token"}, ensure_ascii=False).encode("utf-8"),
                extra_headers={"Cache-Control": "no-store", "Connection": "close"},
            )
            return None

        if self._has_ui_token() and self._has_valid_hub_proxy_headers():
            return ("ui", None, None, None)

        self.close_connection = True
        self._send_bytes(
            401,
            "application/json; charset=utf-8",
            json.dumps(
                {
                    "ok": False,
                    "error": "authentication required for managed write API (provide X-Swarm-Token, X-Swarm-Member-Token, or verified Hub UI session)",
                },
                ensure_ascii=False,
            ).encode("utf-8"),
            extra_headers={"Cache-Control": "no-store", "Connection": "close"},
        )
        return None

    def do_POST(self) -> None:
        path = urlsplit(self.path).path or "/"
        if path.startswith("/api/managed/"):
            self._handle_managed_write("POST", path)
            return
        self._reject_write()

    def do_PUT(self) -> None:
        self._reject_write()

    def do_DELETE(self) -> None:
        path = urlsplit(self.path).path or "/"
        if path.startswith("/api/managed/"):
            self._handle_managed_write("DELETE", path)
            return
        self._reject_write()

    def do_PATCH(self) -> None:
        self._reject_write()

    def do_HEAD(self) -> None:
        self._handle_read(head_only=True)

    def do_GET(self) -> None:
        self._handle_read(head_only=False)

    def _handle_read(self, *, head_only: bool) -> None:
        parsed = urlsplit(self.path)
        path = parsed.path or "/"
        query = parsed.query

        if path.startswith("/_sidecar/"):
            self._send_json(403, {"error": "sidecar write endpoints are disabled in read-only bridge"}, head_only=head_only)
            return

        if path in ("/api/health", "/health"):
            self._serve_health(head_only=head_only)
            return

        if not self._authorize_loopback_read():
            self._send_json(403, {"error": "loopback peer verification failed; explicit authentication required"}, head_only=head_only)
            return

        if path == "/" or path == "/index.html":
            self._serve_shell_html(head_only=head_only)
            return

        if path in SHELL_STATIC:
            fname, ctype = SHELL_STATIC[path]
            self._serve_local_static(fname, ctype, head_only=head_only)
            return

        if path == "/api/swarms":
            if (self._has_ui_token() and self._has_valid_hub_proxy_headers()) or self._has_admin_token():
                web_orig = validate_web_base_url(self.headers.get("X-Collie-Web-Origin") or "")
                if web_orig:
                    self.server.last_browser_web_origin = web_orig
            qs = parse_qs(query, keep_blank_values=False)
            try:
                topic_id = self._single_query_param(qs, "topic_id")
                topic_param = self._single_query_param(qs, "topic")
                refresh_val = self._single_query_param(qs, "refresh")
            except ValueError as exc:
                self._send_json(400, {"error": str(exc)}, head_only=head_only)
                return
            db_path = self.server.herd_db_path or default_herd_db_path()
            include_topics: List[str] = []
            if topic_id or topic_param:
                resolved = resolve_topic_name_from_herd(db_path, topic_id) or topic_param
                if resolved:
                    include_topics.append(resolved)
            data = self.server.get_discovery(
                force=(refresh_val == "1"),
                include_topics=include_topics or None,
            )
            if topic_id or topic_param:
                out = dict(data)
                out["topic_match"] = resolve_topic_swarm(
                    data.get("swarms", []),
                    db_path=db_path,
                    topic_id=topic_id,
                    topic=topic_param,
                )
                self._send_json(200, out, head_only=head_only)
                return
            self._send_json(200, data, head_only=head_only)
            return

        if path.startswith("/api/managed/"):
            self._handle_managed_read(path, query, head_only=head_only)
            return

        if path == "/api/member-detail":
            qs = parse_qs(query, keep_blank_values=False)
            try:
                swarm_id = self._single_query_param(qs, "swarm")
                conv_param = self._single_query_param(qs, "conv")
                cid_param = self._single_query_param(qs, "conversationId")
                if conv_param and cid_param and conv_param != cid_param:
                    raise ValueError("conflicting conv and conversationId parameters")
                conv_id = conv_param or cid_param
                member_name = self._single_query_param(qs, "member")
            except ValueError as exc:
                self._send_json(400, {"ok": False, "error": str(exc)}, head_only=head_only)
                return
            if swarm_id and is_projection_id(swarm_id):
                leaf = swarm_id.split("/")[-1]
                expected = self.server.projection_root / "brain" / "v1" / "collie" / "topic" / leaf / ".system_generated" / "swarm" / "members.json"
                if not expected.is_file():
                    self.server.get_discovery()
            status, payload = build_member_detail(
                swarm_id=swarm_id,
                conv_id=conv_id,
                member_name=member_name,
                app_data_dirs=self.server.app_data_dirs,
                herd_db_path=self.server.herd_db_path,
                projection_root=self.server.projection_root,
                managed_root=self.server.managed_store.root if self.server.managed_store is not None else None,
            )
            self._send_json(status, payload, head_only=head_only)
            return

        if path == "/api/events":
            if head_only:
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-cache, no-transform")
                self.send_header("X-Accel-Buffering", "no")
                self.end_headers()
                return
            self._serve_sse()
            return

        if path == "/worker-swarm":
            qs = parse_qs(query, keep_blank_values=False)
            try:
                payload = build_worker_swarm_response(
                    worker=self._single_query_param(qs, "worker"),
                    session=self._single_query_param(qs, "session"),
                    kind=self._single_query_param(qs, "kind"),
                    topic=self._single_query_param(qs, "topic"),
                    machine=self._single_query_param(qs, "machine"),
                    view=self._single_query_param(qs, "view", "probe") or "probe",
                    lang=self._single_query_param(qs, "lang", "zh") or "zh",
                    app_data_dirs=self.server.app_data_dirs,
                    herd_db_path=self.server.herd_db_path,
                )
            except ValueError as exc:
                self._send_json(400, {"error": str(exc)}, head_only=head_only)
                return
            self._send_json(200, payload, head_only=head_only)
            return

        if path == "/topic-swarm":
            qs = parse_qs(query, keep_blank_values=False)
            try:
                view = self._single_query_param(qs, "view", "summary") or "summary"
                lang = self._single_query_param(qs, "lang", "zh") or "zh"
            except ValueError as exc:
                self._send_json(400, {"error": str(exc)}, head_only=head_only)
                return
            topic_ids = [t.strip() for t in qs.get("topic_id", []) if t.strip()][:64]
            payload = build_topic_swarm_response(
                topic_ids=topic_ids,
                view=view,
                lang=lang,
                app_data_dirs=self.server.app_data_dirs,
                herd_db_path=self.server.herd_db_path,
                projection_root=self.server.projection_root,
                enable_collie_projection=self.server.enable_collie_projection,
                managed_store=self.server.managed_store,
            )
            self._send_json(200, payload, head_only=head_only)
            return

        if path in UPSTREAM_EXACT_ROUTES:
            if query:
                qs = parse_qs(query, keep_blank_values=False)
                try:
                    self._single_query_param(qs, "conversationId")
                except ValueError as exc:
                    self._send_json(400, {"error": str(exc)}, head_only=head_only)
                    return
            upstream_path = UPSTREAM_EXACT_ROUTES[path]
            if query:
                upstream_path = f"{upstream_path}?{query}"
            self._proxy_upstream(path, upstream_path, query=query, head_only=head_only)
            return

        self._send_json(404, {"error": "not found", "path": path}, head_only=head_only)

    def _serve_shell_html(self, *, head_only: bool) -> None:
        fpath = STATIC_DIR / "shell.html"
        try:
            body = fpath.read_bytes()
        except OSError:
            self._send_json(500, {"error": "shell.html missing"}, head_only=head_only)
            return
        # Inject per-instance UI session token ONLY when served through verified Hub proxy
        # (or explicit admin token), never on direct unauthenticated loopback requests.
        if self._has_valid_hub_proxy_headers() or self._has_admin_token():
            ui_tok = derive_ui_token(self.server.api_token)
            if ui_tok:
                text = body.decode("utf-8", errors="replace")
                tag = f'<meta name="swarm-ui-token" content="{ui_tok}">\n</head>'
                if "</head>" in text:
                    text = text.replace("</head>", tag, 1)
                    body = text.encode("utf-8")
        self._send_bytes(
            200,
            "text/html; charset=utf-8",
            body,
            extra_headers={"Cache-Control": "no-store"},
            head_only=head_only,
        )

    def _serve_local_static(self, fname: str, ctype: str, *, head_only: bool) -> None:
        fpath = STATIC_DIR / fname
        try:
            body = fpath.read_bytes()
        except OSError:
            self._send_json(404, {"error": "static asset missing"}, head_only=head_only)
            return
        self._send_bytes(
            200,
            ctype,
            body,
            extra_headers={"Cache-Control": "no-cache"},
            head_only=head_only,
        )

    def _handle_managed_read(self, path: str, query: str, *, head_only: bool) -> None:
        store = self.server.managed_store
        if store is None:
            self._send_json(503, {"ok": False, "error": "managed swarm store not initialized"}, head_only=head_only)
            return

        if path == "/api/managed/templates":
            self._send_json(
                200,
                {
                    "ok": True,
                    "templates": list_templates(),
                    "available_kinds": discover_available_agent_kinds(self.server.hub_client.collie_dir),
                    "available_machines": self.server.hub_client.list_machines(),
                    "default_kind": self.server.default_agent_kind,
                    "default_model": self.server.default_agent_model,
                    "default_cwd": os.getcwd(),
                    "hub_configured": self.server.hub_client.is_configured(),
                },
                head_only=head_only,
            )
            return

        if path == "/api/managed/swarm-ctl":
            ctl_path = PLUGIN_DIR / "swarm_ctl.py"
            try:
                body = ctl_path.read_bytes()
            except OSError:
                self._send_json(404, {"ok": False, "error": "swarm_ctl.py missing"}, head_only=head_only)
                return
            digest = hashlib.sha256(body).hexdigest()
            self._send_bytes(
                200,
                "text/x-python; charset=utf-8",
                body,
                extra_headers={
                    "Cache-Control": "no-store",
                    "Content-Disposition": 'inline; filename="swarm_ctl.py"',
                    "X-Swarm-Ctl-SHA256": digest,
                },
                head_only=head_only,
            )
            return

        if path == "/api/managed/swarms":
            if self.server.wake_engine is not None:
                self.server.wake_engine.trigger_sync_active_swarms_async()
            self._send_json(200, {"ok": True, "swarms": store.list_swarms()}, head_only=head_only)
            return

        prefix = "/api/managed/swarms/"
        if not path.startswith(prefix):
            self._send_json(404, {"ok": False, "error": "not found"}, head_only=head_only)
            return

        rest = path[len(prefix) :].strip("/")
        parts = [unquote(p) for p in rest.split("/") if p]
        if not parts:
            self._send_json(404, {"ok": False, "error": "missing swarm slug"}, head_only=head_only)
            return

        try:
            slug = validate_slug(parts[0])
        except ValueError as exc:
            self._send_json(400, {"ok": False, "error": str(exc)}, head_only=head_only)
            return

        if len(parts) == 1 or (len(parts) == 2 and parts[1] == "status"):
            if self.server.wake_engine is not None:
                self.server.wake_engine.trigger_sync_swarm_states_async(slug)
            snap = store.get_swarm(slug)
            if snap is None:
                self._send_json(404, {"ok": False, "error": f"swarm {slug!r} not found"}, head_only=head_only)
                return
            self._send_json(200, {"ok": True, **snap}, head_only=head_only)
            return

        if len(parts) == 2 and parts[1] == "board":
            qs = parse_qs(query, keep_blank_values=False)
            try:
                after_raw = self._single_query_param(qs, "after_seq", "0") or "0"
                limit_raw = self._single_query_param(qs, "limit", "100") or "100"
                after_seq = max(0, int(after_raw))
                limit = max(1, min(500, int(limit_raw)))
            except ValueError as exc:
                self._send_json(400, {"ok": False, "error": str(exc)}, head_only=head_only)
                return
            try:
                msgs, head_seq = store.read_board(slug, after_seq=after_seq, limit=limit)
            except KeyError as exc:
                self._send_json(404, {"ok": False, "error": str(exc)}, head_only=head_only)
                return
            self._send_json(200, {"ok": True, "slug": slug, "messages": msgs, "head_seq": head_seq}, head_only=head_only)
            return

        self._send_json(404, {"ok": False, "error": "unknown managed route"}, head_only=head_only)

    def _resolve_anchor_base_url(
        self,
        *,
        meta: Optional[Dict[str, Any]] = None,
        req_web_base_url: str = "",
    ) -> str:
        """Resolve an absolute HTTP(S) Hub base URL so Collie renders clickable links.

        Collie frontend Markdown (`19-markdown-visuals.js`) and `cleanSourceURL`
        (`store.go`) both require absolute `http(s)://` URLs; relative paths like
        `/plugins/...` are rendered as literal text and stripped from `source_url`.
        """
        for cand in (
            req_web_base_url,
            str((meta or {}).get("web_base_url") or ""),
            self.server.public_url,
            self.server.last_browser_web_origin,
        ):
            clean = validate_web_base_url(cand)
            if clean:
                return clean
        if self.server.hub_client is not None:
            hub_base = self.server.hub_client.get_public_base_url()
            if hub_base:
                return hub_base
        return ""

    def _post_swarm_anchor_card(
        self,
        *,
        event: str,
        meta: Dict[str, Any],
        members: Dict[str, Any],
        summary_doc: Optional[Dict[str, Any]] = None,
        close_summary: str = "",
        req_web_base_url: str = "",
    ) -> Dict[str, Any]:
        """Best-effort 0-Router-wake anchor card in Collie main chat (`POST /api/super/reply`).

        Never raises or blocks Swarm creation / archival if Hub is unreachable or returns an error.
        """
        hub = self.server.hub_client
        if hub is None or not hub.is_configured():
            return {"ok": False, "skipped": True, "reason": "hub_not_configured"}

        slug = str(meta.get("slug") or "")
        title = str(meta.get("title") or slug)
        topic = str(meta.get("topic") or title).strip()
        goal = str(meta.get("goal") or title).strip()
        if len(goal) > 220:
            goal = goal[:219].rstrip() + "…"
        rel_path = f"{PLUGIN_PROXY_PREFIX}/?swarm={slug}"
        base_url = self._resolve_anchor_base_url(meta=meta, req_web_base_url=req_web_base_url)
        swarm_link = f"{base_url}{rel_path}" if base_url else rel_path
        member_names = []
        for n, mobj in members.items():
            if not isinstance(mobj, dict):
                continue
            mach = str(mobj.get("machine") or "").strip()
            if mach and mach.lower() not in ("hub", "local"):
                member_names.append(f"`@{n}` (`{mach}`)")
            else:
                member_names.append(f"`@{n}`")
        member_line = "、".join(member_names) if member_names else "`@coordinator`"

        if event == "created":
            tpl = str(meta.get("template") or "")
            kind = str(meta.get("default_kind") or "claude")
            text = (
                f"**[托管蜂群已启动] {title}**\n\n"
                f"- **目标**：{goal}\n"
                f"- **成员 Agent**：{member_line}（模板 `{tpl}` · `{kind}`）\n"
                f"- **直达协作台**：[打开 Swarm 协作台]({swarm_link})"
            )
            card_summary = f"托管蜂群已启动：{title}"[:80]
        else:
            note = str(close_summary or "").strip() or "蜂群已结束并归档。"
            if len(note) > 280:
                note = note[:279].rstrip() + "…"
            sdoc = summary_doc or {}
            ac = int(sdoc.get("agent_count") or len(members))
            mc = int(sdoc.get("message_count") or 0)
            seq = int(sdoc.get("head_seq") or mc)
            text = (
                f"**[托管蜂群已结案归档] {title}**\n\n"
                f"- **结案摘要**：{note}\n"
                f"- **成员 Agent**：{member_line}（共 {ac} Agents · {mc} 条共享板记录 · #{seq}）\n"
                f"- **直达复盘**：[查看归档蜂群]({swarm_link})"
            )
            card_summary = f"托管蜂群已结案：{title}"[:80]

        try:
            resp = hub.post_anchor_reply(
                text=text,
                topic=topic,
                source_label="Swarm 协作台",
                source_url=swarm_link if swarm_link.startswith(("http://", "https://")) else "",
                summary=card_summary,
            )
            entry_id = str(resp.get("entry") or "").strip()
            if entry_id and self.server.managed_store is not None:
                field = "anchor_entry_id" if event == "created" else "close_anchor_entry_id"
                self.server.managed_store.update_meta(slug, {field: entry_id})
            return {"ok": True, "entry": entry_id, "topic": str(resp.get("topic") or topic), "url": swarm_link}
        except HubAPIError as exc:
            sys.stderr.write(f"[agy-swarm-viewer] anchor reply ({event}/{slug}) failed (non-fatal): {exc}\n")
            return {"ok": False, "error": str(exc), "status": exc.status, "url": swarm_link}
        except Exception as exc:
            sys.stderr.write(f"[agy-swarm-viewer] anchor reply ({event}/{slug}) error (non-fatal): {exc}\n")
            return {"ok": False, "error": str(exc), "url": swarm_link}

    def _notify_router_swarm_closed(
        self,
        *,
        meta: Dict[str, Any],
        members: Dict[str, Any],
        summary_doc: Optional[Dict[str, Any]] = None,
        close_summary: str = "",
        latest_done_post: Optional[Dict[str, Any]] = None,
        closed_by: str = "",
        req_web_base_url: str = "",
    ) -> Dict[str, Any]:
        """Best-effort terminal wake event to Collie Router via `POST /hooks/agy-swarm-viewer`.

        Never raises or blocks Swarm archival if Hub is unreachable or returns an error.
        """
        hub = self.server.hub_client
        if hub is None or not hub.is_configured():
            return {"ok": False, "dispatched": False, "skipped": True, "reason": "hub_not_configured"}

        slug = str(meta.get("slug") or "").strip()
        title = re.sub(r"[\r\n]+", " ", str(meta.get("title") or slug)).strip() or slug
        topic = re.sub(r"[\r\n]+", " ", str(meta.get("topic") or "")).strip()
        effective_topic = topic or title

        # Priority: explicit close_summary > latest prior [done] board post > default fallback
        raw_summary = str(close_summary or "").strip()
        summary_source = "close_summary"
        if not raw_summary and isinstance(latest_done_post, dict):
            done_txt = str(latest_done_post.get("text") or "").strip()
            done_clean = re.sub(r"^\[done\]\s*", "", done_txt, flags=re.IGNORECASE).strip()
            raw_summary = done_clean or done_txt
            if raw_summary:
                summary_source = "board_done_post"
        if not raw_summary:
            raw_summary = "蜂群已结束并归档。"
            summary_source = "default"

        max_summary_chars = 600
        if len(raw_summary) > max_summary_chars:
            clipped_summary = raw_summary[: max_summary_chars - 1].rstrip() + "…"
        else:
            clipped_summary = raw_summary

        rel_path = f"{PLUGIN_PROXY_PREFIX}/?swarm={slug}"
        base_url = self._resolve_anchor_base_url(meta=meta, req_web_base_url=req_web_base_url)
        swarm_link = f"{base_url}{rel_path}" if base_url else ""

        sdoc = summary_doc or {}
        ac = int(sdoc.get("agent_count") or len(members))
        mc = int(sdoc.get("message_count") or 0)
        head_seq = int(sdoc.get("head_seq") or mc)

        read_cmd = f"python3 ~/.collie/plugins/agy-swarm-viewer/swarm_ctl.py --swarm {slug} read"

        lines: List[str] = [
            f"[Swarm 协作台 · 托管蜂群已结案归档] {title} (`{slug}`)",
            "- event: swarm_closed",
            f"- slug: `{slug}`",
            f"- title: {title}",
            f"- topic: {effective_topic}",
        ]
        if closed_by:
            lines.append(f"- closed_by: @{closed_by}")
        lines.append(f"- stats: {ac} Agents · {mc} 条共享板记录 · head=#{head_seq}")
        lines.append(f"- summary: {clipped_summary}")
        if swarm_link:
            lines.append(f"- url: {swarm_link}")
        lines.extend(
            [
                f"- read_board_cmd: `{read_cmd}`",
                "",
                "【蜂群终结唤醒指令】",
                f"1. 托管蜂群 `{slug}`（话题「{effective_topic}」）已完成协作并归档停机，请基于上述结案摘要或执行 `{read_cmd}` 读取完整共享板记录，在原话题「{effective_topic}」向用户汇报最终结论并推进后续动作。",
            ]
        )

        archived_at = float(meta.get("archived_at") or 0.0)
        archive_stamp = int(round(archived_at * 1000)) if archived_at > 0 else head_seq
        idem_key = f"agy-swarm-viewer:closed:{slug}:{archive_stamp}"

        hook_meta: Dict[str, Any] = {
            "event": "swarm_closed",
            "slug": slug,
            "title": title,
            "topic": effective_topic,
            "summary": clipped_summary,
            "summary_source": summary_source,
            "read_board_cmd": read_cmd,
            "agent_count": ac,
            "message_count": mc,
            "head_seq": head_seq,
        }
        if closed_by:
            hook_meta["closed_by"] = closed_by
        if swarm_link:
            hook_meta["url"] = swarm_link

        try:
            resp = hub.post_router_wake_hook(
                text="\n".join(lines),
                source="agy-swarm-viewer",
                sender="agy-swarm-viewer",
                thread="chat:main",
                topic=effective_topic,
                idempotency_key=idem_key,
                meta=hook_meta,
            )
            ignored = resp.get("action") == "ignored" or bool(resp.get("ignored"))
            duplicate = bool(resp.get("duplicate"))
            trigger_id = str(resp.get("trigger") or "").strip()
            dispatched = (not ignored) and (not duplicate)
            if trigger_id and self.server.managed_store is not None:
                self.server.managed_store.update_meta(slug, {"close_wake_trigger_id": trigger_id})
            out: Dict[str, Any] = {
                "ok": not ignored,
                "dispatched": dispatched,
                "status": int(resp.get("status") or 202),
                "hook_path": str(resp.get("hook_path") or "/hooks/agy-swarm-viewer"),
                "idempotency_key": idem_key,
                "topic": effective_topic,
                "summary_source": summary_source,
            }
            if trigger_id:
                out["trigger"] = trigger_id
            if resp.get("action"):
                out["action"] = str(resp["action"])
            if duplicate:
                out["duplicate"] = True
            if ignored:
                out["ignored"] = True
                out["reason"] = str(
                    resp.get("ignored")
                    if isinstance(resp.get("ignored"), str)
                    else resp.get("reason") or "ignored_by_hub"
                )
            if swarm_link:
                out["url"] = swarm_link
            return out
        except HubAPIError as exc:
            sys.stderr.write(f"[agy-swarm-viewer] router wake hook (closed/{slug}) failed (non-fatal): {exc}\n")
            return {
                "ok": False,
                "dispatched": False,
                "status": exc.status,
                "hook_path": "/hooks/agy-swarm-viewer",
                "idempotency_key": idem_key,
                "topic": effective_topic,
                "error": str(exc),
            }
        except Exception as exc:
            sys.stderr.write(f"[agy-swarm-viewer] router wake hook (closed/{slug}) error (non-fatal): {exc}\n")
            return {
                "ok": False,
                "dispatched": False,
                "hook_path": "/hooks/agy-swarm-viewer",
                "idempotency_key": idem_key,
                "topic": effective_topic,
                "error": str(exc),
            }

    def _handle_managed_write(self, method: str, path: str) -> None:
        auth_ctx = self._authorize_managed_write()
        if auth_ctx is None:
            return
        auth_role, bound_slug, bound_member, bound_uid = auth_ctx
        store = self.server.managed_store
        wake = self.server.wake_engine
        if store is None or wake is None:
            self._send_json(503, {"ok": False, "error": "managed swarm control plane unavailable"})
            return

        def _ensure_member_still_live(target_slug: str) -> bool:
            if auth_role != "member":
                return True
            if not bound_member or not bound_uid or not store.verify_live_member(target_slug, bound_member, bound_uid):
                self._send_json(
                    403,
                    {"ok": False, "error": "member credential has been revoked or member was killed"},
                )
                return False
            return True

        body: Dict[str, Any] = {}
        if method == "POST":
            parsed_body, err = self._read_json_body()
            if err is not None:
                self._send_json(400, {"ok": False, "error": err})
                return
            body = parsed_body or {}

        # POST /api/managed/swarms
        if method == "POST" and path == "/api/managed/swarms":
            if auth_role == "member":
                self._send_json(403, {"ok": False, "error": "member credential cannot create new swarms"})
                return
            try:
                created = store.create_swarm(
                    title=str(body.get("title") or ""),
                    goal=str(body.get("goal") or ""),
                    template=str(body.get("template") or ""),
                    cwd=str(body.get("cwd") or ""),
                    default_kind=str(body.get("default_kind") or self.server.default_agent_kind),
                    default_model=str(body.get("default_model") or self.server.default_agent_model),
                    default_effort=str(body.get("default_effort") or ""),
                    default_machine=str(body.get("default_machine") or ""),
                    workspace_mode=str(body.get("workspace_mode") or "inherit"),
                    topic=str(body.get("topic") or ""),
                    slug=str(body.get("slug") or ""),
                    custom_members=body.get("members") if isinstance(body.get("members"), list) else None,
                )
            except ValueError as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
                return

            slug = created["meta"]["slug"]
            req_web_base = validate_web_base_url(str(body.get("web_base_url") or ""))
            if req_web_base:
                self.server.last_browser_web_origin = req_web_base
                store.update_meta(slug, {"web_base_url": req_web_base})
                created["meta"]["web_base_url"] = req_web_base
            auto_start = bool(body.get("auto_start", True))
            sync_mode = bool(body.get("sync", False))
            post_anchor = bool(body.get("post_anchor", True))
            anchor_res: Dict[str, Any] = {"ok": False, "skipped": True}
            if post_anchor:
                anchor_res = self._post_swarm_anchor_card(
                    event="created",
                    meta=created["meta"],
                    members=created["members"],
                    summary_doc=created.get("summary"),
                    req_web_base_url=req_web_base,
                )
            startup: Dict[str, Any] = {}
            if auto_start:
                for mname, mobj in created["members"].items():
                    if isinstance(mobj, dict) and mobj.get("auto_start"):
                        startup[mname] = wake.schedule_wake(
                            slug,
                            mname,
                            sender=EXTERNAL_SENDER,
                            reason="mention",
                            manual=True,
                            trusted_external=True,
                            sync=sync_mode,
                        )
            self.server.invalidate_discovery()
            latest = store.get_swarm(slug) or created
            self._send_json(
                201,
                {
                    "ok": True,
                    "slug": slug,
                    "id": created["meta"]["id"],
                    "meta": latest["meta"],
                    "members": latest["members"],
                    "summary": latest["summary"],
                    "first_message": created["first_message"],
                    "startup": startup,
                    "anchor": anchor_res,
                },
            )
            return

        prefix = "/api/managed/swarms/"
        if not path.startswith(prefix):
            self._send_json(404, {"ok": False, "error": "not found"})
            return

        rest = path[len(prefix) :].strip("/")
        parts = [unquote(p) for p in rest.split("/") if p]
        if len(parts) < 2:
            self._send_json(404, {"ok": False, "error": "unknown managed route"})
            return

        try:
            slug = validate_slug(parts[0])
        except ValueError as exc:
            self._send_json(400, {"ok": False, "error": str(exc)})
            return

        if auth_role == "member" and bound_slug != slug:
            self._send_json(403, {"ok": False, "error": "member credential is bound to a different swarm"})
            return

        # POST /api/managed/swarms/<slug>/board
        if method == "POST" and len(parts) == 2 and parts[1] == "board":
            req_agent = str(body.get("agent") or "").strip().lower()
            if auth_role == "member":
                if req_agent and req_agent != bound_member:
                    self._send_json(
                        403,
                        {"ok": False, "error": f"member credential bound to @{bound_member} cannot post as @{req_agent}"},
                    )
                    return
                sender = str(bound_member)
                trusted_external = False
            elif auth_role == "ui":
                if req_agent and not is_external_sender(req_agent):
                    self._send_json(
                        403,
                        {"ok": False, "error": "browser UI session can only post as collie-router"},
                    )
                    return
                sender = EXTERNAL_SENDER
                trusted_external = True
            else:
                sender = req_agent or EXTERNAL_SENDER
                trusted_external = is_external_sender(sender)

            text = str(body.get("text") or "").strip()
            trigger_wake = bool(body.get("trigger_wake", True))
            sync_mode = bool(body.get("sync", False))
            try:
                res = store.append_message(
                    slug,
                    agent=sender,
                    text=text,
                    expected_member_uid=(bound_uid or "") if auth_role == "member" else "",
                )
            except KeyError as exc:
                self._send_json(404, {"ok": False, "error": str(exc)})
                return
            except PermissionError as exc:
                self._send_json(403, {"ok": False, "error": str(exc)})
                return
            except RuntimeError as exc:
                self._send_json(409, {"ok": False, "error": str(exc)})
                return
            except ValueError as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
                return

            wake_res: Dict[str, Any] = {"targets": [], "scheduled": [], "skipped": []}
            if trigger_wake:
                wake_res = wake.dispatch_for_post(
                    slug,
                    sender=sender,
                    text=text,
                    seq=int(res["message"]["seq"]),
                    trusted_external=trusted_external,
                    sync=sync_mode,
                )
            self.server.invalidate_discovery()
            self._send_json(201, {"ok": True, "slug": slug, "message": res["message"], "wake": wake_res})
            return

        # Non-board management actions: member credentials are restricted to live coordinator of this swarm only
        if auth_role == "member":
            if bound_member != "coordinator":
                self._send_json(
                    403,
                    {"ok": False, "error": f"agent @{bound_member} is not authorized for swarm lifecycle actions"},
                )
                return
            if not _ensure_member_still_live(slug):
                return

        # POST /api/managed/swarms/<slug>/members
        if method == "POST" and len(parts) == 2 and parts[1] == "members":
            auto_start = bool(body.get("auto_start", True))
            sync_mode = bool(body.get("sync", False))
            if not _ensure_member_still_live(slug):
                return
            try:
                added = store.add_member(
                    slug,
                    name=str(body.get("name") or ""),
                    role=str(body.get("role") or "worker"),
                    brief=str(body.get("brief") or ""),
                    kind=str(body.get("kind") or ""),
                    model=str(body.get("model") or ""),
                    effort=str(body.get("effort") or ""),
                    machine=str(body.get("machine") or ""),
                    cwd=str(body.get("cwd") or ""),
                    auto_start=auto_start,
                )
            except KeyError as exc:
                self._send_json(404, {"ok": False, "error": str(exc)})
                return
            except RuntimeError as exc:
                self._send_json(409, {"ok": False, "error": str(exc)})
                return
            except ValueError as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
                return

            mname = added["name"]
            startup: Optional[Dict[str, Any]] = None
            if auto_start:
                if auth_role == "member":
                    startup = wake.schedule_wake(
                        slug,
                        mname,
                        sender=str(bound_member),
                        reason="member_add",
                        manual=False,
                        trusted_external=False,
                        sync=sync_mode,
                    )
                else:
                    startup = wake.schedule_wake(
                        slug,
                        mname,
                        sender=EXTERNAL_SENDER,
                        reason="manual",
                        manual=True,
                        trusted_external=True,
                        sync=sync_mode,
                    )
            self.server.invalidate_discovery()
            self._send_json(201, {"ok": True, "slug": slug, "name": mname, "member": added["member"], "startup": startup})
            return

        # POST /api/managed/swarms/<slug>/members/<name>/wake
        if method == "POST" and len(parts) == 4 and parts[1] == "members" and parts[3] == "wake":
            if auth_role == "member":
                self._send_json(
                    403,
                    {"ok": False, "error": "member credentials cannot call /wake directly; post an @mention on /board instead"},
                )
                return
            try:
                mname = validate_member_name(parts[2], allow_coordinator=True)
            except ValueError as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
                return
            snap = store.get_swarm(slug)
            if snap is None:
                self._send_json(404, {"ok": False, "error": f"swarm {slug!r} not found"})
                return
            if snap["meta"].get("status") in ("closing", "archived"):
                self._send_json(409, {"ok": False, "error": f"swarm is {snap['meta'].get('status')}"})
                return
            mobj = snap["members"].get(mname)
            if not isinstance(mobj, dict):
                self._send_json(404, {"ok": False, "error": f"agent {mname!r} not found"})
                return
            if mobj.get("killed"):
                self._send_json(409, {"ok": False, "error": f"agent {mname!r} is killed"})
                return
            note = str(body.get("text") or "").strip()
            if note:
                try:
                    store.append_message(slug, agent=EXTERNAL_SENDER, text=f"@{mname} {note}")
                except (KeyError, RuntimeError, ValueError):
                    pass
            res = wake.schedule_wake(
                slug,
                mname,
                sender=EXTERNAL_SENDER,
                reason="manual",
                manual=True,
                sync=bool(body.get("sync", False)),
            )
            self.server.invalidate_discovery()
            self._send_json(200, {"ok": True, "slug": slug, "member": mname, "wake": res})
            return

        # POST /api/managed/swarms/<slug>/members/<name>/stop  OR  DELETE /api/managed/swarms/<slug>/members/<name>
        is_stop_post = method == "POST" and len(parts) == 4 and parts[1] == "members" and parts[3] == "stop"
        is_member_del = method == "DELETE" and len(parts) == 3 and parts[1] == "members"
        if is_stop_post or is_member_del:
            try:
                mname = validate_member_name(parts[2], allow_coordinator=True)
            except ValueError as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
                return
            snap = store.get_swarm(slug)
            if snap is None:
                self._send_json(404, {"ok": False, "error": f"swarm {slug!r} not found"})
                return
            mobj = snap["members"].get(mname)
            if not isinstance(mobj, dict):
                self._send_json(404, {"ok": False, "error": f"agent {mname!r} not found"})
                return
            kill_flag = True if is_member_del else bool(body.get("kill", False))
            force_flag = bool(body.get("force", False))
            drain_timeout = float(getattr(self.server, "close_drain_timeout", 8.0))
            wake.begin_member_stop(slug, mname)
            try:
                # Drain any in-flight spawn/wake for this member BEFORE calling Hub `stop_agent`.
                # Prevents premature `stop 404 -> 200` while spawn has not yet registered on Hub!
                drained = wake.wait_member_idle(slug, mname, timeout=drain_timeout)
                if not drained:
                    self.server.invalidate_discovery()
                    latest_snap = store.get_swarm(slug) or snap
                    latest_m = latest_snap["members"].get(mname) or mobj
                    self._send_json(
                        502,
                        {
                            "ok": False,
                            "partial_failure": True,
                            "retryable": True,
                            "drain_timed_out": True,
                            "in_flight": True,
                            "error": f"in-flight wake/spawn for @{mname} did not finish before stop drain timeout; retry after spawn settles",
                            "slug": slug,
                            "member": mname,
                            "killed": bool(latest_m.get("killed")),
                            "state": str(latest_m.get("state") or "working"),
                            "member_info": latest_m,
                            "hub": None,
                            "hub_warning": "drain timeout",
                        },
                    )
                    return

                comp_err = wake.consume_member_compensation_error(slug, mname)
                snap = store.get_swarm(slug) or snap
                mobj = snap["members"].get(mname) or mobj
                if comp_err:
                    updated = store.update_member(slug, mname, {"last_error": f"compensation stop failed: {comp_err}"[:320]})
                    self.server.invalidate_discovery()
                    self._send_json(
                        502,
                        {
                            "ok": False,
                            "partial_failure": True,
                            "retryable": True,
                            "error": f"compensation stop failed for agent @{mname} on Collie Hub: {comp_err}",
                            "slug": slug,
                            "member": mname,
                            "killed": bool(mobj.get("killed")),
                            "state": str(mobj.get("state") or "failed"),
                            "member_info": updated,
                            "hub": None,
                            "hub_warning": comp_err,
                        },
                    )
                    return

                if not _ensure_member_still_live(slug):
                    return
                hub_res: Optional[Dict[str, Any]] = None
                hub_err = ""
                if (mobj.get("spawned") or mobj.get("spawn_attempted")) and mobj.get("collie_worker"):
                    try:
                        hub_res = self.server.hub_client.stop_agent(str(mobj["collie_worker"]), force=force_flag)
                    except Exception as exc:
                        hub_err = str(exc)
                if hub_err:
                    updated = store.update_member(slug, mname, {"last_error": hub_err[:320]})
                    self.server.invalidate_discovery()
                    self._send_json(
                        502,
                        {
                            "ok": False,
                            "partial_failure": True,
                            "retryable": True,
                            "error": f"failed to stop agent @{mname} on Collie Hub: {hub_err}",
                            "slug": slug,
                            "member": mname,
                            "killed": bool(mobj.get("killed")),
                            "state": str(mobj.get("state") or "working"),
                            "member_info": updated,
                            "hub": hub_res,
                            "hub_warning": hub_err,
                        },
                    )
                    return
                # Keep `killed` as a terminal state: a normal `stop` (`kill=False`) must never resurrect a killed member.
                effective_killed = bool(mobj.get("killed")) or bool(kill_flag)
                updates: Dict[str, Any] = {
                    "wake_mode": "mentions",
                    "state": "killed" if effective_killed else "stopped",
                    "killed": effective_killed,
                    "spawn_attempted": False,
                    "last_error": "",
                }
                updated = store.update_member(slug, mname, updates)
                self.server.invalidate_discovery()
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "slug": slug,
                        "member": mname,
                        "killed": effective_killed,
                        "state": updates["state"],
                        "member_info": updated,
                        "hub": hub_res,
                        "hub_warning": "",
                    },
                )
                return
            finally:
                wake.end_member_stop(slug, mname)

        # POST /api/managed/swarms/<slug>/close
        if method == "POST" and len(parts) == 2 and parts[1] == "close":
            snap = store.get_swarm(slug)
            if snap is None:
                self._send_json(404, {"ok": False, "error": f"swarm {slug!r} not found"})
                return
            stop_agents = bool(body.get("stop_agents", True))
            force_archive = bool(body.get("force_archive", False))
            drain_timed_out = False
            in_flight_agents: List[str] = []
            if snap["meta"].get("status") != "archived":
                # Transition to `closing` first to block new posts/wakes, then drain any in-flight spawns.
                store.begin_closing_swarm(slug)
                drain_timeout = float(getattr(self.server, "close_drain_timeout", 8.0))
                drained = wake.wait_swarm_idle(slug, timeout=drain_timeout)
                if not drained:
                    drain_timed_out = True
                    in_flight_agents = wake.list_in_flight_members(slug)
                snap = store.get_swarm(slug) or snap

            stopped_workers: List[str] = []
            stop_errors: Dict[str, str] = {}
            comp_errors = wake.consume_compensation_errors(slug)
            if drain_timed_out:
                if in_flight_agents:
                    for mname in in_flight_agents:
                        stop_errors[mname] = "in-flight agent wake/spawn did not finish before close drain timeout"
                else:
                    stop_errors["_drain"] = "in-flight agent wake/spawn did not finish before close drain timeout"
            for mname, cerr in comp_errors.items():
                stop_errors[mname] = f"compensation stop failed: {cerr}"

            if stop_agents:
                for mname, mobj in snap["members"].items():
                    if (
                        isinstance(mobj, dict)
                        and (mobj.get("spawned") or mobj.get("spawn_attempted"))
                        and not mobj.get("killed")
                        and mobj.get("collie_worker")
                    ):
                        if mname in in_flight_agents or mname in comp_errors:
                            # Still in-flight or just failed compensation stop; surface 502 for explicit retry
                            continue
                        try:
                            self.server.hub_client.stop_agent(str(mobj["collie_worker"]), force=bool(body.get("force", False)))
                            stopped_workers.append(mname)
                            stop_errors.pop(mname, None)
                            store.update_member(
                                slug,
                                mname,
                                {"state": "stopped", "wake_mode": "mentions", "spawn_attempted": False, "last_error": ""},
                            )
                        except Exception as exc:
                            stop_errors[mname] = str(exc)
                            store.update_member(slug, mname, {"last_error": str(exc)[:320]})
            if stop_errors and not force_archive:
                self.server.invalidate_discovery()
                latest_closing = store.get_swarm(slug) or snap
                self._send_json(
                    502,
                    {
                        "ok": False,
                        "partial_failure": True,
                        "retryable": True,
                        "drain_timed_out": drain_timed_out,
                        "in_flight_agents": in_flight_agents,
                        "error": (
                            f"close drain timed out with {len(in_flight_agents) or 1} in-flight agent(s); swarm kept in closing state for retry"
                            if drain_timed_out
                            else f"failed to stop {len(stop_errors)} agent(s); swarm kept in closing state for retry"
                        ),
                        "slug": slug,
                        "meta": latest_closing["meta"],
                        "summary": latest_closing["summary"],
                        "stopped_agents": stopped_workers,
                        "stop_errors": stop_errors,
                    },
                )
                return

            close_summary = str(body.get("summary") or "")
            req_web_base = validate_web_base_url(str(body.get("web_base_url") or ""))
            if req_web_base:
                self.server.last_browser_web_origin = req_web_base
            if not _ensure_member_still_live(slug):
                return
            close_by = str(bound_member) if auth_role == "member" else str(body.get("by") or EXTERNAL_SENDER).strip().lower()
            closed = store.close_swarm(
                slug,
                summary=close_summary,
                by=close_by,
            )
            post_anchor = bool(body.get("post_anchor", True))
            anchor_res: Dict[str, Any] = {"ok": False, "skipped": True}
            if post_anchor and not closed["already_archived"]:
                anchor_res = self._post_swarm_anchor_card(
                    event="closed",
                    meta=closed["meta"],
                    members=closed["members"],
                    summary_doc=closed.get("summary"),
                    close_summary=close_summary,
                    req_web_base_url=req_web_base,
                )
            raw_notify_router = body.get("notify_router", True)
            notify_router = True if raw_notify_router is None else bool(raw_notify_router)
            if closed["already_archived"]:
                router_wake_res: Dict[str, Any] = {
                    "ok": False,
                    "dispatched": False,
                    "skipped": True,
                    "reason": "already_archived",
                }
            elif not notify_router:
                router_wake_res = {
                    "ok": False,
                    "dispatched": False,
                    "skipped": True,
                    "reason": "notify_router_false",
                }
            else:
                router_wake_res = self._notify_router_swarm_closed(
                    meta=closed["meta"],
                    members=closed["members"],
                    summary_doc=closed.get("summary"),
                    close_summary=close_summary,
                    latest_done_post=closed.get("latest_done_post"),
                    closed_by=close_by,
                    req_web_base_url=req_web_base,
                )
            self.server.invalidate_discovery()
            latest = store.get_swarm(slug) or closed
            self._send_json(
                200,
                {
                    "ok": True,
                    "slug": slug,
                    "already_archived": closed["already_archived"],
                    "meta": latest["meta"],
                    "summary": latest["summary"],
                    "stopped_agents": stopped_workers,
                    "stop_errors": stop_errors,
                    "anchor": anchor_res,
                    "router_wake": router_wake_res,
                },
            )
            return

        # POST /api/managed/swarms/<slug>/sync
        if method == "POST" and len(parts) == 2 and parts[1] == "sync":
            try:
                res = wake.sync_swarm_states(slug)
            except KeyError as exc:
                self._send_json(404, {"ok": False, "error": str(exc)})
                return
            self.server.invalidate_discovery()
            self._send_json(200, {"ok": True, "slug": slug, **res})
            return

        self._send_json(404, {"ok": False, "error": "unknown managed route"})

    def _serve_health(self, *, head_only: bool) -> None:
        if not self._authorize_loopback_read():
            self._send_json(403, {"ok": False, "error": "loopback peer verification failed; explicit authentication required"}, head_only=head_only)
            return
        deps = check_dependencies()
        deps_ok = bool(deps["ok"])
        upstream_ok = self.server.upstream.check_health()
        proj_up = self.server.projection_upstream
        proj_ok = proj_up.check_health() if proj_up is not None else True
        managed_up = self.server.managed_upstream
        managed_ok = managed_up.check_health() if managed_up is not None else True
        disc = self.server.get_discovery()
        all_ok = deps_ok and upstream_ok and proj_ok and managed_ok
        detailed = self._has_admin_token() or (self._has_ui_token() and self._has_valid_hub_proxy_headers())
        payload: Dict[str, Any] = {
            "ok": all_ok,
            "service": "agy-swarm-viewer",
            "version": VERSION,
            "pid": os.getpid(),
            "instance_id": self.server.instance_id,
            "listen_port": self.server.server_address[1],
            "dependencies_ok": deps_ok,
            "dependencies": {k: {"ok": bool(v.get("ok"))} for k, v in deps["checks"].items()},
            "missing_dependencies": deps["missing"],
            "upstream_ok": upstream_ok,
            "managed_enabled": self.server.managed_store is not None,
            "managed_upstream_ok": managed_ok,
            "hub_configured": self.server.hub_client.is_configured(),
            "projection_enabled": bool(self.server.enable_collie_projection),
            "projection_upstream_ok": proj_ok,
            "swarm_count": len(disc.get("swarms", [])),
            "managed_swarm_count": int(disc.get("managed_count") or 0),
            "native_swarm_count": int(disc.get("native_count") or 0),
            "projected_topic_count": int(disc.get("projection_count") or 0),
            "herd_db_connected": bool(disc.get("herd_db_connected")),
            "started_at": round(self.server.started_at, 3),
            "uptime_sec": int(max(0, time.time() - self.server.started_at)),
        }
        if detailed:
            payload.update({
                "dependencies": deps["checks"],
                "upstream_pid": self.server.upstream.pid,
                "upstream_port": self.server.upstream.port,
                "managed_upstream_pid": managed_up.pid if managed_up is not None else 0,
                "managed_upstream_port": managed_up.port if managed_up is not None else 0,
                "managed_root": str(self.server.managed_store.root) if self.server.managed_store is not None else "",
                "projection_upstream_pid": proj_up.pid if proj_up is not None else 0,
                "projection_upstream_port": proj_up.port if proj_up is not None else 0,
                "projection_root": str(self.server.projection_root),
            })
        if not deps_ok:
            payload["summary_zh"] = deps["summary_zh"]
            payload["error"] = deps["error"]
        self._send_json(200 if all_ok else 503, payload, head_only=head_only)

    def _serve_sse(self) -> None:
        self.close_connection = True
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache, no-transform")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Connection", "close")
        self.end_headers()

        def write_chunk(text: str) -> bool:
            try:
                self.wfile.write(text.encode("utf-8"))
                self.wfile.flush()
                return True
            except (BrokenPipeError, ConnectionResetError, OSError):
                return False

        if not write_chunk("retry: 3000\n\n"):
            return

        last_digest = ""
        last_ping = time.monotonic()

        while not self.server.shutdown_event.is_set():
            # Share cached/coalesced discovery across concurrent SSE clients instead of force-scanning per tab.
            data = self.server.get_discovery(force=False)
            digest = str(data.get("digest") or "")
            if digest != last_digest:
                last_digest = digest
                payload = json.dumps(data, ensure_ascii=False)
                if not write_chunk(f"event: swarms\ndata: {payload}\n\n"):
                    return
                last_ping = time.monotonic()
            elif time.monotonic() - last_ping >= 15.0:
                if not write_chunk(": ping\n\n"):
                    return
                last_ping = time.monotonic()
            if self.server.shutdown_event.wait(timeout=1.5):
                return

    def _proxy_upstream(self, route_path: str, upstream_target: str, *, query: str = "", head_only: bool) -> None:
        target_upstream = self.server.upstream
        managed_slug = ""
        if query:
            conv_id = (parse_qs(query, keep_blank_values=False).get("conversationId", [""])[0] or "").strip()
            if is_managed_id(conv_id) and self.server.managed_upstream is not None:
                target_upstream = self.server.managed_upstream
                try:
                    managed_slug = validate_slug(conv_id)
                except ValueError:
                    managed_slug = ""
                if managed_slug and route_path == "/api/swarm" and self.server.wake_engine is not None:
                    self.server.wake_engine.trigger_sync_swarm_states_async(managed_slug)
            elif is_projection_id(conv_id) and self.server.projection_upstream is not None:
                # Refresh projection cache (0.8s TTL) so projected board/members stay live
                self.server.get_discovery()
                target_upstream = self.server.projection_upstream

        try:
            port = target_upstream.ensure_running()
        except Exception as exc:
            self._send_json(503, {"error": f"upstream swarm_board unavailable: {exc}"}, head_only=head_only)
            return

        req_headers = {
            "Accept-Encoding": "identity",
            "X-Bridge-Sidecar-Token": target_upstream.sidecar_token,
        }
        for hdr in ("If-None-Match", "Accept"):
            val = self.headers.get(hdr)
            if val:
                req_headers[hdr] = val

        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=12.0)
        try:
            conn.request("GET", upstream_target, headers=req_headers)
            resp = conn.getresponse()
            raw_body = resp.read()
            status = resp.status
            headers = {k.lower(): v for k, v in resp.getheaders() if k.lower() not in HOP_BY_HOP}
        except OSError as exc:
            self._send_json(502, {"error": f"upstream proxy error: {exc}"}, head_only=head_only)
            return
        finally:
            conn.close()

        ctype = headers.get("content-type", "application/octet-stream")
        if route_path in ("/board", "/board/") and "text/html" in ctype.lower():
            ctype = "text/html; charset=utf-8"

        # Prefix-safe in-memory transforms (zero edits to original swarm_board files on disk).
        if status == 200 and route_path in ("/board", "/board/") and "text/html" in ctype.lower():
            text = raw_body.decode("utf-8", errors="replace")
            if 'src="/i18n.js"' not in text:
                if BOARD_BODY_CLOSE_NEEDLE in text:
                    text = text.replace(BOARD_BODY_CLOSE_NEEDLE, BOARD_I18N_SCRIPT_TAG, 1)
                else:
                    text = text + '\n<script src="/i18n.js"></script>\n'
                raw_body = text.encode("utf-8")
        elif status == 200 and route_path == "/hive.js":
            text = raw_body.decode("utf-8", errors="replace")
            if HIVE_FRAME_NEEDLE in text:
                text = text.replace(HIVE_FRAME_NEEDLE, HIVE_FRAME_REPLACEMENT)
            if HIVE_CLOSED_NEEDLE in text:
                text = text.replace(HIVE_CLOSED_NEEDLE, HIVE_CLOSED_REPLACEMENT, 1)
            if HIVE_MEMBER_KILLED_NEEDLE in text:
                text = text.replace(HIVE_MEMBER_KILLED_NEEDLE, HIVE_MEMBER_KILLED_REPLACEMENT, 1)
            if HIVE_FALLBACK_STATE_NEEDLE in text:
                text = text.replace(HIVE_FALLBACK_STATE_NEEDLE, HIVE_FALLBACK_STATE_REPLACEMENT, 1)
            raw_body = text.encode("utf-8")
        elif (
            status == 200
            and route_path == "/api/swarm"
            and managed_slug
            and self.server.managed_store is not None
            and "json" in ctype.lower()
        ):
            try:
                payload_obj = json.loads(raw_body.decode("utf-8", errors="replace"))
            except ValueError:
                payload_obj = None
            if isinstance(payload_obj, dict) and isinstance(payload_obj.get("members"), list):
                snap = self.server.managed_store.get_swarm(managed_slug)
                if snap:
                    m_map = snap.get("members") or {}
                    summary = snap.get("summary") or {}
                    all_stopped = bool(summary.get("all_stopped")) or snap["meta"].get("status") == "archived"
                    payload_obj["managed_all_stopped"] = all_stopped
                    payload_obj["managed_status"] = str(snap["meta"].get("status") or "active")
                    for m_entry in payload_obj["members"]:
                        if not isinstance(m_entry, dict):
                            continue
                        m_info = m_map.get(str(m_entry.get("name") or ""))
                        if not isinstance(m_info, dict):
                            continue
                        hub_st = str(m_info.get("state") or "").strip().lower()
                        is_stopped = bool(m_info.get("killed")) or hub_st in ("stopped", "hibernated", "failed")
                        m_entry["hub_state"] = hub_st
                        m_entry["stopped"] = is_stopped
                        if is_stopped and not m_entry.get("killed"):
                            m_entry["status"] = "stopped"
                            m_entry["unread"] = 0
                    raw_body = json.dumps(payload_obj, ensure_ascii=False).encode("utf-8")
        elif status == 200 and route_path == "/preload.js":
            text = raw_body.decode("utf-8", errors="replace")
            if PRELOAD_BOOT_NEEDLE in text:
                text = text.replace(PRELOAD_BOOT_NEEDLE, PRELOAD_BOOT_REPLACEMENT)
                raw_body = text.encode("utf-8")

        extra: Dict[str, str] = {}
        if "cache-control" in headers:
            extra["Cache-Control"] = headers["cache-control"]
        elif route_path in ("/board", "/board/") or route_path.startswith("/api/"):
            extra["Cache-Control"] = "no-store"
        else:
            extra["Cache-Control"] = "no-cache"

        self._send_bytes(status, ctype, raw_body, extra_headers=extra, head_only=head_only)


def run_server(
    *,
    port: int,
    instance_id: str,
    api_token: str = "",
    default_agent_kind: str = "claude",
    default_agent_model: str = "",
    hub_url: str = "",
    public_url: str = "",
    enable_overview: bool = True,
    enable_graph_tab: bool = True,
    enable_raw_tab: bool = True,
    enable_collie_projection: bool = True,
    max_projected_topics: int = DEFAULT_MAX_PROJECTED_TOPICS,
    runtime_file: Optional[Path] = None,
) -> int:
    deps = check_dependencies()
    if not deps["ok"]:
        sys.stderr.write(f"[agy-swarm-viewer] preflight failed: {deps['summary_zh']} ({deps['error']})\n")
        sys.stderr.flush()
        raise FileNotFoundError(deps["error"])
    node_bin = find_node_bin()
    swarm_board_dir = find_swarm_board_dir()
    sidecar_loader = find_sidecar_sdk_loader()
    app_data_override = os.environ.get("ANTIGRAVITY_SIDECAR_APP_DATA_DIR", "").strip() or None
    proj_root = default_projection_root()
    managed_store = ManagedSwarmStore(default_managed_root())
    resolved_token = (api_token or os.environ.get("AGY_SWARM_API_TOKEN", "")).strip() or secrets.token_hex(24)

    upstream: Optional[UpstreamSwarmBoard] = None
    managed_upstream: Optional[UpstreamSwarmBoard] = None
    projection_upstream: Optional[UpstreamSwarmBoard] = None
    httpd: Optional[BridgeServer] = None

    def _cleanup_sidecars() -> None:
        if httpd is not None:
            try:
                httpd.shutdown_event.set()
                if httpd.wake_engine is not None:
                    httpd.wake_engine.shutdown(wait_timeout=2.0)
                httpd.server_close()
            except Exception:
                pass
        for up in (projection_upstream, managed_upstream, upstream):
            if up is not None:
                try:
                    up.stop()
                except Exception:
                    pass

    try:
        upstream = UpstreamSwarmBoard(
            swarm_board_dir=swarm_board_dir,
            sidecar_loader=sidecar_loader,
            node_bin=node_bin,
            enable_overview=enable_overview,
            enable_graph_tab=enable_graph_tab,
            enable_raw_tab=enable_raw_tab,
            app_data_dir_override=app_data_override,
        )
        upstream_port = upstream.start(wait_timeout=8.0)

        managed_upstream = UpstreamSwarmBoard(
            swarm_board_dir=swarm_board_dir,
            sidecar_loader=sidecar_loader,
            node_bin=node_bin,
            enable_overview=enable_overview,
            enable_graph_tab=enable_graph_tab,
            enable_raw_tab=enable_raw_tab,
            app_data_dir_override=str(managed_store.root),
        )
        managed_port = managed_upstream.start(wait_timeout=8.0)

        projection_port = 0
        effective_projection = bool(enable_collie_projection)
        if effective_projection:
            # Fail-closed verify/create projection root (non-symlink, current UID, 0700) BEFORE launching sidecar.
            try:
                safe_proj_root = ensure_safe_projection_root(proj_root)
                brain_dir = safe_proj_root / "brain"
                if brain_dir.is_symlink():
                    raise PermissionError(f"projection brain dir must not be a symlink: {brain_dir}")
                brain_dir.mkdir(mode=0o700, exist_ok=True)
                os.chmod(brain_dir, 0o700)
                proj_root = safe_proj_root
            except (PermissionError, OSError) as exc:
                sys.stderr.write(f"[agy-swarm-viewer] projection disabled (fail-closed root check failed): {exc}\n")
                effective_projection = False
        if effective_projection:
            projection_upstream = UpstreamSwarmBoard(
                swarm_board_dir=swarm_board_dir,
                sidecar_loader=sidecar_loader,
                node_bin=node_bin,
                enable_overview=enable_overview,
                enable_graph_tab=enable_graph_tab,
                enable_raw_tab=enable_raw_tab,
                app_data_dir_override=str(proj_root),
            )
            projection_port = projection_upstream.start(wait_timeout=8.0)

        hub_client = CollieHubClient(hub_url=hub_url)
        httpd = BridgeServer(
            ("127.0.0.1", port),
            upstream=upstream,
            projection_upstream=projection_upstream,
            projection_root=proj_root,
            managed_upstream=managed_upstream,
            managed_store=managed_store,
            hub_client=hub_client,
            api_token=resolved_token,
            default_agent_kind=default_agent_kind,
            default_agent_model=default_agent_model,
            public_url=public_url,
            enable_collie_projection=effective_projection,
            max_projected_topics=max_projected_topics,
            instance_id=instance_id,
            app_data_dirs=default_app_data_dirs(),
            herd_db_path=default_herd_db_path(),
            feature_flags={
                "overview": enable_overview,
                "graph_tab": enable_graph_tab,
                "raw_tab": enable_raw_tab,
                "collie_projection": effective_projection,
                "managed_swarms": True,
            },
        )
        # Prime discovery & projections once before serving
        httpd.get_discovery(force=True)
        actual_port = httpd.server_address[1]

        if runtime_file is not None:
            runtime_file.parent.mkdir(parents=True, exist_ok=True)
            tmp = runtime_file.with_suffix(".tmp")
            meta = {
                "service": "agy-swarm-viewer",
                "version": VERSION,
                "pid": os.getpid(),
                "upstream_pid": upstream.pid,
                "managed_upstream_pid": managed_upstream.pid,
                "projection_upstream_pid": projection_upstream.pid if projection_upstream is not None else 0,
                "port": actual_port,
                "upstream_port": upstream_port,
                "managed_upstream_port": managed_port,
                "projection_upstream_port": projection_port,
                "managed_root": str(managed_store.root),
                "projection_root": str(proj_root),
                "instance_id": instance_id,
                "api_token": resolved_token,
                "started_at": round(httpd.started_at, 3),
            }
            tmp.write_text(json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            os.chmod(tmp, 0o600)
            tmp.replace(runtime_file)
    except BaseException:
        _cleanup_sidecars()
        raise

    sys.stderr.write(
        f"[agy-swarm-viewer] listening on http://127.0.0.1:{actual_port}/ "
        f"(managed swarm_board=127.0.0.1:{managed_port}/pid={managed_upstream.pid}, "
        f"native swarm_board=127.0.0.1:{upstream_port}/pid={upstream.pid}, "
        f"projection swarm_board=127.0.0.1:{projection_port}/pid={projection_upstream.pid if projection_upstream else 0})\n"
    )
    sys.stderr.flush()

    def _handle_signal(signum: int, _frame: Any) -> None:
        sys.stderr.write(f"[agy-swarm-viewer] received signal {signum}, shutting down...\n")
        if httpd is not None:
            httpd.shutdown_event.set()
            threading.Thread(target=httpd.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    try:
        httpd.serve_forever(poll_interval=0.4)
    finally:
        _cleanup_sidecars()
        if runtime_file is not None:
            try:
                if runtime_file.is_file():
                    cur = json.loads(runtime_file.read_text(encoding="utf-8"))
                    if cur.get("instance_id") == instance_id:
                        runtime_file.unlink(missing_ok=True)
            except (OSError, ValueError):
                pass
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Team Agent / Swarm Collie service bridge")
    parser.add_argument("--port", type=int, default=17814)
    parser.add_argument("--instance-id", default="manual")
    parser.add_argument("--runtime-file", default="")
    parser.add_argument("--default-agent-kind", default="claude")
    parser.add_argument("--default-agent-model", default="")
    parser.add_argument("--hub-url", default="")
    parser.add_argument("--public-url", default="")
    parser.add_argument("--no-overview", action="store_true")
    parser.add_argument("--no-graph-tab", action="store_true")
    parser.add_argument("--no-raw-tab", action="store_true")
    parser.add_argument("--no-collie-projection", action="store_true")
    parser.add_argument("--max-projected-topics", type=int, default=DEFAULT_MAX_PROJECTED_TOPICS)
    args = parser.parse_args()

    rt = Path(args.runtime_file).expanduser() if args.runtime_file else None
    try:
        return run_server(
            port=args.port,
            instance_id=args.instance_id,
            default_agent_kind=args.default_agent_kind,
            default_agent_model=args.default_agent_model,
            hub_url=args.hub_url,
            public_url=args.public_url,
            enable_overview=not args.no_overview,
            enable_graph_tab=not args.no_graph_tab,
            enable_raw_tab=not args.no_raw_tab,
            enable_collie_projection=not args.no_collie_projection,
            max_projected_topics=max(1, min(100, args.max_projected_topics)),
            runtime_file=rt,
        )
    except FileNotFoundError as exc:
        sys.stderr.write(f"[agy-swarm-viewer] startup aborted: {exc}\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
"""Collie Hub API client compatible with Collie v0.5.1 and v0.5.2 (PR #61).

Key resilience behaviors:
- Resolves Hub address and Bearer token from explicit overrides, env vars
  (`AGY_SWARM_HUB_URL`, `AGY_SWARM_HUB_TOKEN`), or `${COLLIE_DIR}/{addr,token}`.
- Never sends requests to non-loopback hosts unless explicitly configured.
- `send_or_resume_agent` performs bounded short-backoff retries on `409 Conflict`
  and transient `502`/`503`/`504`/socket errors (handling v0.5.1 hibernation/state
  races cleanly while natively benefiting from v0.5.2/PR #61 atomic absorption).
- When `POST /api/super/send` returns `404` (hibernated offline Agent on v0.5.1),
  transparently falls back to `POST /api/super/spawn` with `resume` + `or_send=True`
  so hibernated Agents wake seamlessly with zero idle Token burn.
"""

from __future__ import annotations

import http.client
import json
import os
import re
import time
from pathlib import Path
from typing import Any, Callable, Dict, Optional, Sequence, Tuple
from urllib.parse import quote, urlsplit

DEFAULT_RETRY_DELAYS: Tuple[float, ...] = (0.25, 0.5, 1.0, 1.5)
RETRYABLE_STATUSES = frozenset({409, 429, 502, 503, 504})
HOOK_SOURCE_RE = re.compile(r"^[a-z][a-z0-9_-]{0,63}$")


class HubAPIError(RuntimeError):
    def __init__(self, status: int, message: str, payload: Optional[Dict[str, Any]] = None) -> None:
        super().__init__(message)
        self.status = status
        self.payload = payload or {}


def normalize_hub_url(raw: str) -> str:
    s = str(raw or "").strip()
    if not s:
        return ""
    if "://" not in s:
        if s.startswith(":"):
            s = f"http://127.0.0.1{s}"
        else:
            s = f"http://{s}"
    parsed = urlsplit(s)
    host = parsed.hostname or "127.0.0.1"
    if host in ("0.0.0.0", "::", "*"):
        host = "127.0.0.1"
    port = parsed.port
    scheme = parsed.scheme or "http"
    if port:
        return f"{scheme}://{host}:{port}"
    return f"{scheme}://{host}"


def _sanitize_redirect_location(raw: str) -> str:
    """Strip userinfo, query, and fragment from a redirect Location before logging/returning."""
    s = str(raw or "").strip()
    if not s:
        return ""
    try:
        ru = urlsplit(s)
        host = ru.hostname or ""
        port = ru.port
    except ValueError:
        return "<redacted>"
    host_fmt = f"[{host}]" if (host and ":" in host) else host
    netloc = f"{host_fmt}:{port}" if (host_fmt and port) else host_fmt
    path = ru.path or ""
    if ru.scheme and netloc:
        return f"{ru.scheme}://{netloc}{path}"
    return path or "<redacted>"


def validate_web_base_url(raw: str) -> str:
    """Validate and normalize an HTTP(S) web base URL (origin + optional path prefix).

    Rejects non-http(s) schemes, embedded credentials, whitespace/control chars,
    backslashes, query/fragment components, and oversized values.
    """
    s = str(raw or "").strip()
    if not s or len(s) > 256:
        return ""
    if any(ord(ch) <= 0x20 or ord(ch) == 0x7F or ch in "\\'\"" for ch in s):
        return ""
    parsed = urlsplit(s)
    scheme = (parsed.scheme or "").lower()
    if scheme not in ("http", "https"):
        return ""
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        return ""
    host = parsed.hostname or ""
    if not host or host in ("0.0.0.0", "::", "*"):
        return ""
    try:
        port = parsed.port
    except ValueError:
        return ""
    host_fmt = f"[{host}]" if ":" in host else host
    netloc = f"{host_fmt}:{port}" if port else host_fmt
    path = (parsed.path or "").rstrip("/")
    return f"{scheme}://{netloc}{path}"


def discover_hub_target(
    *,
    collie_dir: Optional[Path] = None,
    hub_url_override: str = "",
    hub_token_override: str = "",
) -> Tuple[str, str]:
    """Return (base_url, bearer_token) for the local Collie Hub."""
    env_url = os.environ.get("AGY_SWARM_HUB_URL", "").strip()
    env_tok = os.environ.get("AGY_SWARM_HUB_TOKEN", "").strip()

    cdir = collie_dir or Path(
        os.environ.get("COLLIE_HOME") or os.environ.get("COLLIE_DIR") or str(Path.home() / ".collie")
    ).expanduser()

    base = normalize_hub_url(hub_url_override or env_url)
    if not base:
        addr_file = cdir / "addr"
        if addr_file.is_file():
            try:
                base = normalize_hub_url(addr_file.read_text(encoding="utf-8").strip())
            except OSError:
                base = ""

    token = (hub_token_override or env_tok).strip()
    if not token:
        tok_file = cdir / "token"
        if tok_file.is_file():
            try:
                token = tok_file.read_text(encoding="utf-8").strip()
            except OSError:
                token = ""

    return (base, token)


class CollieHubClient:
    """Thin stdlib HTTP client for Collie Hub `/api/super/*` worker endpoints."""

    def __init__(
        self,
        *,
        collie_dir: Optional[Path] = None,
        hub_url: str = "",
        hub_token: str = "",
        timeout: float = 15.0,
        retry_delays: Sequence[float] = DEFAULT_RETRY_DELAYS,
        sleep_fn: Callable[[float], None] = time.sleep,
    ) -> None:
        self.collie_dir = collie_dir
        self.hub_url_override = hub_url
        self.hub_token_override = hub_token
        self.timeout = timeout
        self.retry_delays = tuple(float(d) for d in retry_delays)
        self._sleep = sleep_fn
        self._public_url_cache: str = ""
        self._public_url_cached_at: float = 0.0
        self._machines_cache: Optional[list[Dict[str, Any]]] = None
        self._machines_cached_at: float = 0.0

    def list_machines(self, *, ttl: float = 10.0, force: bool = False) -> list[Dict[str, Any]]:
        """Query online/registered Collie machines from `GET /api/state` (read-only).

        Always includes a local `hub` entry and degrades cleanly if Hub is unreachable.
        """
        now = time.monotonic()
        if not force and self._machines_cache is not None and (now - self._machines_cached_at) < ttl:
            return [dict(m) for m in self._machines_cache]

        fallback: list[Dict[str, Any]] = [
            {
                "id": "hub",
                "name": "hub",
                "os": "",
                "home": "",
                "local": True,
                "online": True,
                "agents": [],
                "plugin_agents": [],
            }
        ]
        if not self.is_configured():
            return fallback

        machines: list[Dict[str, Any]] = []
        try:
            status, data = self._request_once("GET", "/api/state", None, timeout=2.5)
            raw_list = data.get("machines") if (status == 200 and isinstance(data, dict)) else None
            if isinstance(raw_list, list):
                for item in raw_list:
                    if not isinstance(item, dict):
                        continue
                    is_local = bool(item.get("local"))
                    raw_id = str(item.get("id") or "").strip()
                    name = str(item.get("name") or raw_id or "hub").strip()
                    mid = "hub" if (is_local or not raw_id) else raw_id
                    machines.append({
                        "id": mid,
                        "name": name,
                        "os": str(item.get("os") or "").strip(),
                        "home": str(item.get("home") or "").strip(),
                        "local": is_local,
                        "online": bool(item.get("online", True)),
                        "agents": [str(a) for a in (item.get("agents") or []) if a],
                        "plugin_agents": [str(a) for a in (item.get("plugin_agents") or []) if a],
                    })
        except HubAPIError:
            machines = []

        if not machines:
            return fallback
        # Put local hub first, then online remotes sorted by name, then offline remotes.
        machines.sort(key=lambda m: (0 if m["local"] else 1, 0 if m["online"] else 1, m["name"].lower()))
        self._machines_cache = machines
        self._machines_cached_at = now
        return [dict(m) for m in machines]

    def get_public_base_url(self, *, ttl: float = 60.0) -> str:
        """Resolve a clickable HTTP(S) Hub base URL for user-facing links.

        Queries Collie Hub `GET /api/super/integrations` (`hook_base_url`,
        which uses Collie's own `-url` / `COLLIE_URL` / LAN IP priority),
        falling back to the local Hub target (e.g. `http://127.0.0.1:7788`).
        """
        now = time.monotonic()
        if self._public_url_cache and (now - self._public_url_cached_at) < ttl:
            return self._public_url_cache
        resolved = ""
        try:
            status, data = self._request_once("GET", "/api/super/integrations", None, timeout=2.5)
            if status == 200 and isinstance(data, dict):
                resolved = validate_web_base_url(str(data.get("hook_base_url") or ""))
        except HubAPIError:
            resolved = ""
        if not resolved:
            base, _ = self.target()
            resolved = validate_web_base_url(base)
        if resolved:
            self._public_url_cache = resolved
            self._public_url_cached_at = now
        return resolved

    def target(self) -> Tuple[str, str]:
        return discover_hub_target(
            collie_dir=self.collie_dir,
            hub_url_override=self.hub_url_override,
            hub_token_override=self.hub_token_override,
        )

    def is_configured(self) -> bool:
        base, tok = self.target()
        return bool(base and tok)

    def _request_once(
        self,
        method: str,
        path: str,
        body: Optional[Dict[str, Any]] = None,
        timeout: Optional[float] = None,
        extra_headers: Optional[Dict[str, str]] = None,
    ) -> Tuple[int, Dict[str, Any]]:
        base, token = self.target()
        if not base:
            raise HubAPIError(503, "Collie Hub address not configured (missing ~/.collie/addr or AGY_SWARM_HUB_URL)")
        parsed = urlsplit(base)
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        conn_cls = http.client.HTTPSConnection if parsed.scheme == "https" else http.client.HTTPConnection
        conn = conn_cls(host, port, timeout=timeout or self.timeout)
        headers: Dict[str, str] = {"Accept": "application/json"}
        if extra_headers:
            for hk, hv in extra_headers.items():
                if not hk or hv is None:
                    continue
                k_clean = str(hk).strip()
                if k_clean.lower() in ("authorization", "content-type", "host", "content-length"):
                    continue
                v_clean = re.sub(r"[\r\n]+", " ", str(hv)).strip()
                if v_clean:
                    headers[k_clean] = v_clean
        if token:
            headers["Authorization"] = f"Bearer {token}"
        raw_body: Optional[bytes] = None
        if body is not None:
            raw_body = json.dumps(body, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json"
        try:
            conn.request(method, path, body=raw_body, headers=headers)
            resp = conn.getresponse()
            raw = resp.read()
            status = resp.status
            location = resp.getheader("Location") or ""
        except (OSError, http.client.HTTPException) as exc:
            raise HubAPIError(503, f"Collie Hub connection/protocol error: {exc}") from exc
        finally:
            conn.close()

        if 300 <= status < 400:
            safe_loc = _sanitize_redirect_location(location)
            raise HubAPIError(
                status,
                f"refusing HTTP {status} redirect on authenticated Collie Hub request"
                + (f" (Location: {safe_loc})" if safe_loc else ""),
            )

        data: Dict[str, Any] = {}
        if raw:
            try:
                parsed_json = json.loads(raw.decode("utf-8", errors="replace"))
                if isinstance(parsed_json, dict):
                    data = parsed_json
                elif 200 <= status < 300:
                    raise HubAPIError(502, f"Collie Hub returned non-object JSON payload (HTTP {status})")
            except ValueError as exc:
                if 200 <= status < 300:
                    raise HubAPIError(502, f"Collie Hub returned truncated/invalid JSON (HTTP {status}): {exc}") from exc
                data = {"raw": raw.decode("utf-8", errors="replace")[:500]}
        return (status, data)

    def _request_with_retry(
        self,
        method: str,
        path: str,
        body: Optional[Dict[str, Any]] = None,
        *,
        retry_statuses: Sequence[int] = tuple(RETRYABLE_STATUSES),
        timeout: Optional[float] = None,
    ) -> Tuple[int, Dict[str, Any], int]:
        """Execute request with short backoff retry on 409/transient statuses.

        Returns (status, json_payload, attempts_used).
        """
        retry_set = set(retry_statuses)
        attempts = 0
        last_status = 0
        last_data: Dict[str, Any] = {}
        delays = list(self.retry_delays)

        while True:
            attempts += 1
            try:
                status, data = self._request_once(method, path, body, timeout=timeout)
                last_status, last_data = status, data
                if status not in retry_set or attempts > len(delays):
                    return (status, data, attempts)
            except HubAPIError as exc:
                last_status = exc.status
                last_data = {"error": str(exc)}
                if exc.status not in retry_set or attempts > len(delays):
                    raise
            delay = delays[attempts - 1]
            if delay > 0:
                self._sleep(delay)

    def spawn_agent(
        self,
        *,
        name: str,
        task: str,
        kind: str = "claude",
        cwd: str = "",
        machine: str = "",
        label: str = "",
        topic: str = "",
        model: str = "",
        effort: str = "",
        resume: str = "",
        or_send: bool = False,
        oneshot: bool = False,
        no_turn_end_wake: Optional[bool] = None,
        by: str = "swarm-plugin",
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "task": task,
            "by": by,
        }
        if resume:
            payload["resume"] = resume
            if or_send:
                payload["or_send"] = True
        else:
            payload["name"] = name
            payload["kind"] = kind or "claude"
            if cwd:
                payload["cwd"] = cwd
            clean_machine = str(machine or "").strip()
            if clean_machine:
                # Preserve explicit `hub` (Collie `machineByName("hub") == ""` pins local Hub
                # even when Hub settings.WorkerMachine defaults to a remote node).
                payload["machine"] = "hub" if clean_machine.lower() in ("hub", "local") else clean_machine
        if label:
            payload["label"] = label
        if topic:
            payload["topic"] = topic
        if model:
            payload["model"] = model
        if effort:
            payload["effort"] = effort
        if oneshot:
            payload["oneshot"] = True
        if no_turn_end_wake is not None:
            payload["no_turn_end_wake"] = bool(no_turn_end_wake)

        status, data, attempts = self._request_with_retry("POST", "/api/super/spawn", payload)
        # Backwards compatibility: if an older strict Hub rejects unknown `no_turn_end_wake` with 400,
        # transparently retry once without the flag so managed swarms degrade gracefully.
        downgraded_flag = False
        if status == 400 and "no_turn_end_wake" in payload:
            err_low = str(data.get("error") or "").lower()
            if "no_turn_end_wake" in err_low or "unknown field" in err_low:
                fallback_payload = {k: v for k, v in payload.items() if k != "no_turn_end_wake"}
                status, data, extra_attempts = self._request_with_retry("POST", "/api/super/spawn", fallback_payload)
                attempts += extra_attempts
                downgraded_flag = True
        if status not in (200, 201, 202):
            err = str(data.get("error") or f"spawn failed with HTTP {status}")
            raise HubAPIError(status, err, data)
        data = dict(data)
        data["_attempts"] = attempts
        if downgraded_flag:
            data["_no_turn_end_wake_unsupported"] = True
        return data

    def send_or_resume_agent(
        self,
        *,
        worker_name: str,
        text: str,
        if_busy: str = "queue",
        interrupt: bool = False,
        no_turn_end_wake: Optional[bool] = None,
        fallback_spawn: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """Deliver a wake message to an online or hibernated Agent.

        1. Calls `POST /api/super/send` with short-backoff retry on 409/transient.
        2. On `404` (Agent hibernated offline on Collie v0.5.1), falls back to
           `POST /api/super/spawn` with `resume=worker_name, or_send=True`
           (also with 409 backoff retry).
        3. If resume fails because no session exists and `fallback_spawn` is given,
           spawns a fresh Agent session cleanly.
        """
        send_body: Dict[str, Any] = {
            "to": worker_name,
            "text": text,
            "if_busy": if_busy,
        }
        if interrupt:
            send_body["interrupt"] = True

        status, data, attempts = self._request_with_retry("POST", "/api/super/send", send_body)
        if status in (200, 202):
            out = dict(data)
            out["_delivery"] = "send"
            out["_attempts"] = attempts
            return out

        if status == 404:
            # Agent is offline / hibernated on v0.5.1 -> attempt lossless session resume
            try:
                resumed = self.spawn_agent(
                    name=worker_name,
                    task=text,
                    resume=worker_name,
                    or_send=True,
                    no_turn_end_wake=no_turn_end_wake,
                )
                resumed["_delivery"] = "resume"
                resumed["_send_attempts"] = attempts
                return resumed
            except HubAPIError as resume_exc:
                if fallback_spawn is not None and resume_exc.status in (400, 404):
                    spawn_kwargs = dict(fallback_spawn)
                    if no_turn_end_wake is not None and "no_turn_end_wake" not in spawn_kwargs:
                        spawn_kwargs["no_turn_end_wake"] = no_turn_end_wake
                    respawned = self.spawn_agent(**spawn_kwargs)
                    respawned["_delivery"] = "respawn"
                    respawned["_send_attempts"] = attempts
                    return respawned
                raise

        err = str(data.get("error") or f"send failed with HTTP {status}")
        raise HubAPIError(status, err, data)

    def stop_agent(self, worker_name: str, *, force: bool = False) -> Dict[str, Any]:
        payload: Dict[str, Any] = {"worker": worker_name}
        if force:
            payload["force"] = True
        status, data, attempts = self._request_with_retry("POST", "/api/super/stop", payload, retry_statuses=(502, 503, 504))
        if status == 404:
            return {"ok": True, "already_stopped": True, "worker": worker_name}
        if status not in (200, 202):
            err = str(data.get("error") or f"stop failed with HTTP {status}")
            raise HubAPIError(status, err, data)
        out = dict(data)
        out["_attempts"] = attempts
        return out

    def get_worker(self, worker_name: str, *, timeout: float = 5.0) -> Optional[Dict[str, Any]]:
        status, data = self._request_once("GET", f"/api/super/worker/{quote(worker_name, safe='')}", None, timeout=timeout)
        if status == 404:
            return None
        if status != 200:
            err = str(data.get("error") or f"get_worker failed with HTTP {status}")
            raise HubAPIError(status, err, data)
        wk = data.get("worker")
        return wk if isinstance(wk, dict) else data

    def post_anchor_reply(
        self,
        *,
        text: str,
        topic: str = "",
        thread: str = "chat:main",
        source_label: str = "Swarm 协作台",
        source_url: str = "",
        summary: str = "",
        timeout: float = 5.0,
    ) -> Dict[str, Any]:
        """Post a human-visible anchor card to Collie main chat via `POST /api/super/reply`.

        Omits `pane` so upstream Collie skips router-pane validation and writes the
        entry directly without creating a Trigger (0 Router wake).
        """
        payload: Dict[str, Any] = {
            "text": text,
            "thread": thread or "chat:main",
        }
        if topic:
            payload["topic"] = topic
        if source_label:
            payload["source_label"] = source_label
        if source_url:
            payload["source_url"] = source_url
        if summary:
            payload["summary"] = summary

        status, data = self._request_once("POST", "/api/super/reply", payload, timeout=timeout)
        if status not in (200, 201):
            err = str(data.get("error") or f"post_anchor_reply failed with HTTP {status}")
            raise HubAPIError(status, err, data)
        return data

    def post_router_wake_hook(
        self,
        *,
        text: str,
        source: str = "agy-swarm-viewer",
        sender: str = "agy-swarm-viewer",
        thread: str = "chat:main",
        topic: str = "",
        idempotency_key: str = "",
        meta: Optional[Dict[str, Any]] = None,
        timeout: float = 5.0,
    ) -> Dict[str, Any]:
        """Trigger a real Collie Router wake turn via `POST /hooks/<source>`.

        Uses Collie Hub's official webhook ingestion endpoint (`POST /hooks/{source}`),
        authenticated with the Hub owner Bearer token (`isOwnerInteraction`). Collie Hub
        deduplicates by `X-Idempotency-Key` / `id` and schedules a Router turn via
        `Super.Ingest("webhook:<source>", ...)`.
        """
        src = str(source or "agy-swarm-viewer").strip().lower()
        if not HOOK_SOURCE_RE.fullmatch(src):
            raise HubAPIError(400, f"invalid hook source: {source!r}")
        clean_text = str(text or "").strip()
        if not clean_text:
            raise HubAPIError(400, "router wake hook text cannot be empty")
        clean_thread = re.sub(r"[\r\n]+", " ", str(thread or "chat:main")).strip() or "chat:main"
        clean_topic = re.sub(r"[\r\n]+", " ", str(topic or "")).strip()
        clean_idem = re.sub(r"[\r\n]+", " ", str(idempotency_key or "")).strip()[:128]
        clean_sender = re.sub(r"[\r\n]+", " ", str(sender or src)).strip() or src

        payload: Dict[str, Any] = {
            "thread": clean_thread,
            "from": clean_sender,
            "text": clean_text,
        }
        if clean_idem:
            payload["id"] = clean_idem
        if clean_topic:
            payload["topic"] = clean_topic
        if isinstance(meta, dict) and meta:
            payload["meta"] = meta

        extra_headers: Dict[str, str] = {
            "X-Collie-Thread": clean_thread,
        }
        if clean_idem:
            extra_headers["X-Idempotency-Key"] = clean_idem
        if clean_topic:
            try:
                clean_topic.encode("ascii")
                extra_headers["X-Collie-Topic"] = clean_topic
            except UnicodeEncodeError:
                extra_headers["X-Collie-Topic"] = quote(clean_topic, safe="-_.~")

        hook_path = f"/hooks/{src}"
        status, data = self._request_once(
            "POST",
            hook_path,
            payload,
            timeout=timeout,
            extra_headers=extra_headers,
        )
        if status not in (200, 201, 202):
            err = str(data.get("error") or f"post_router_wake_hook failed with HTTP {status}")
            raise HubAPIError(status, err, data)
        out = dict(data)
        out.setdefault("ok", True)
        out["status"] = status
        out["hook_path"] = hook_path
        if clean_idem:
            out.setdefault("idempotency_key", clean_idem)
        return out

#!/usr/bin/env python3
"""Lightweight zero-dependency Agent CLI (`collie-swarm-ctl`) for Managed Team Swarms.

Environment variables:
  COLLIE_SWARM_URL          Base URL of the local plugin service (default: from runtime.json or http://127.0.0.1:17814)
  COLLIE_SWARM_ID           Managed Swarm slug or full conversationId (`v1/collie/managed/<slug>`)
  COLLIE_SWARM_MEMBER       Current Agent name (e.g. `coordinator`, `builder`, `verifier`)
  COLLIE_SWARM_TOKEN        Optional direct API token (auto-discovered from runtime.json if unset)
  COLLIE_SWARM_RUNTIME_FILE Optional explicit path to runtime.json

Subcommands:
  post   [text | -]         Post a message to the shared board (triggers @mention wakes)
  read   [--after N]        Read board messages
  add    <name> --brief ... Add (and optionally spawn) a new Agent in the Swarm
  status                    Show Swarm status and Agent roster
  kill   <name>             Stop/terminate an Agent in the Swarm
  close  [--summary ...]    Close and archive the Swarm
"""

from __future__ import annotations

import argparse
import http.client
import json
import os
import sys
from pathlib import Path
from typing import Any, Dict, Optional, Tuple
from urllib.parse import quote, urlsplit


PLUGIN_PROXY_PREFIX = "/plugins/agy-swarm-viewer"


def _collie_dir() -> Path:
    cdir = os.environ.get("COLLIE_HOME") or os.environ.get("COLLIE_DIR") or str(Path.home() / ".collie")
    return Path(cdir).expanduser()


def _default_runtime_path() -> Path:
    explicit = os.environ.get("COLLIE_SWARM_RUNTIME_FILE", "").strip()
    if explicit:
        return Path(explicit).expanduser()
    return _collie_dir() / "agy-swarm-viewer" / "runtime.json"


def _default_node_path() -> Path:
    explicit = os.environ.get("COLLIE_NODE_FILE", "").strip()
    if explicit:
        return Path(explicit).expanduser()
    return _collie_dir() / "node.json"


def _remote_token_cache_path() -> Path:
    return _collie_dir() / "agy-swarm-viewer" / "remote_ui_token.json"


def _load_json_file(path: Path) -> Dict[str, Any]:
    if not path.is_file():
        return {}
    try:
        obj = json.loads(path.read_text(encoding="utf-8"))
        return obj if isinstance(obj, dict) else {}
    except (OSError, ValueError):
        return {}


def _load_runtime_meta() -> Dict[str, Any]:
    return _load_json_file(_default_runtime_path())


def _load_node_meta() -> Dict[str, Any]:
    return _load_json_file(_default_node_path())


def _normalize_base_url(raw: str) -> str:
    s = str(raw or "").strip()
    if not s:
        return ""
    if "://" not in s:
        if s.startswith(":"):
            s = f"http://127.0.0.1{s}"
        else:
            host_part = s.split("/", 1)[0].split(":", 1)[0].lower()
            scheme = "http" if host_part in ("127.0.0.1", "localhost", "[::1]") else "https"
            s = f"{scheme}://{s}"
    return s.rstrip("/")


def _is_loopback_host(host: str) -> bool:
    return (host or "").strip().lower() in ("127.0.0.1", "localhost", "::1")


def _is_secure_credential_transport(raw_url: str) -> bool:
    """Allow credentials only over HTTPS or loopback HTTP (unless explicitly opted in)."""
    if os.environ.get("COLLIE_SWARM_ALLOW_INSECURE_HTTP") == "1":
        return True
    parsed = urlsplit(_normalize_base_url(raw_url))
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower()
    return scheme == "https" or (scheme == "http" and _is_loopback_host(host))


def _load_cached_remote_ui_token(hub_base: str) -> str:
    data = _load_json_file(_remote_token_cache_path())
    if str(data.get("hub") or "").rstrip("/") == hub_base.rstrip("/"):
        return str(data.get("ui_token") or "").strip()
    return ""


def _save_cached_remote_ui_token(hub_base: str, ui_token: str) -> None:
    if not hub_base or not ui_token:
        return
    p = _remote_token_cache_path()
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(p.parent, 0o700)
        except OSError:
            pass
        tmp = p.with_suffix(".tmp")
        tmp.write_text(
            json.dumps({"hub": hub_base.rstrip("/"), "ui_token": ui_token}, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        os.chmod(tmp, 0o600)
        os.replace(tmp, p)
    except OSError:
        pass


def exchange_node_ui_token(
    hub_base: str,
    machine_token: str,
    existing_ui_token: str = "",
    *,
    timeout: float = 10.0,
) -> str:
    """Exchange a paired Collie node's machine token for a reusable node-local-ui browser token."""
    hub_clean = _normalize_base_url(hub_base)
    if not hub_clean or not machine_token:
        return ""
    if not _is_secure_credential_transport(hub_clean):
        return ""
    payload: Dict[str, Any] = {}
    if existing_ui_token:
        payload["ui_token"] = existing_ui_token
    st, data = _raw_api_call(
        "POST",
        "/api/node/local-session",
        base_url=hub_clean,
        token=machine_token,
        body=payload,
        timeout=timeout,
        proxy_mode=True,
    )
    if st == 200:
        tok = str(data.get("token") or "").strip()
        if tok:
            _save_cached_remote_ui_token(hub_clean, tok)
            return tok
    return ""


def _origin_and_path(raw_url: str) -> Tuple[str, str, int, str]:
    parsed = urlsplit(_normalize_base_url(raw_url))
    scheme = (parsed.scheme or "http").lower()
    host = (parsed.hostname or "").lower()
    port = parsed.port or (443 if scheme == "https" else 80)
    path = (parsed.path or "").rstrip("/")
    return (scheme, host, port, path)


def _matches_local_runtime(url: str, rt: Dict[str, Any]) -> bool:
    if not rt or not rt.get("port"):
        return False
    scheme, host, port, path = _origin_and_path(url)
    return scheme == "http" and host in ("127.0.0.1", "localhost", "::1") and port == int(rt["port"]) and path == ""


def _matches_node_proxy(url: str, node: Dict[str, Any]) -> bool:
    hub_raw = str(node.get("hub") or "").strip()
    if not hub_raw:
        return False
    h_scheme, h_host, h_port, h_path = _origin_and_path(hub_raw)
    u_scheme, u_host, u_port, u_path = _origin_and_path(url)
    expected_path = f"{h_path}{PLUGIN_PROXY_PREFIX}"
    return (u_scheme, u_host, u_port, u_path) == (h_scheme, h_host, h_port, expected_path)


def _load_member_token() -> str:
    direct = os.environ.get("COLLIE_SWARM_MEMBER_TOKEN", "").strip()
    if direct:
        return direct
    tfile = os.environ.get("COLLIE_SWARM_MEMBER_TOKEN_FILE", "").strip()
    if tfile:
        try:
            return Path(tfile).expanduser().read_text(encoding="utf-8").strip()
        except OSError:
            return ""
    return ""


def resolve_connection(url_arg: str = "", token_arg: str = "") -> Tuple[str, str]:
    """Resolve `(base_url, bearer_or_api_token)` with strict target origin+path binding.

    Auto-discovered credentials are ONLY attached when `base_url` strictly matches:
    - Local plugin `runtime.json` (`http://127.0.0.1:<port>` with empty path), OR
    - Bound remote Collie node proxy (`<node.hub>/plugins/agy-swarm-viewer`).
    Unbound explicit `--url` targets never receive auto-discovered credentials.
    """
    rt = _load_runtime_meta()
    node = _load_node_meta()

    raw_url = (url_arg or os.environ.get("COLLIE_SWARM_URL", "")).strip()
    if raw_url.lower() in ("auto", "node"):
        raw_url = ""
    raw_tok = (token_arg or os.environ.get("COLLIE_SWARM_TOKEN", "")).strip()

    if raw_url:
        url = _normalize_base_url(raw_url)
        if raw_tok:
            return (url, raw_tok)
        if _matches_node_proxy(url, node):
            if not _is_secure_credential_transport(url):
                return (url, "")
            hub_base = _normalize_base_url(str(node.get("hub") or ""))
            tok = (
                str(node.get("ui_token") or "").strip()
                or _load_cached_remote_ui_token(hub_base)
            )
            if not tok and hub_base and str(node.get("token") or "").strip():
                tok = exchange_node_ui_token(hub_base, str(node.get("token") or "").strip())
            return (url, tok)
        if _matches_local_runtime(url, rt):
            # When a scoped member token is present on local Hub, avoid unnecessarily attaching admin api_token
            if _load_member_token():
                return (url, "")
            return (url, str(rt.get("api_token") or "").strip())
        # Explicit URL does not match any bound local runtime or node Hub -> never leak auto credentials
        return (url, "")

    # Local Hub plugin service available via runtime.json
    if rt and (rt.get("port") or rt.get("api_token")):
        port = int(rt.get("port") or 17814)
        url = f"http://127.0.0.1:{port}"
        if raw_tok:
            return (url, raw_tok)
        if _load_member_token():
            return (url, "")
        return (url, str(rt.get("api_token") or "").strip())

    # Remote Collie node: reach Hub reverse proxy via ~/.collie/node.json
    hub_base = _normalize_base_url(str(node.get("hub") or ""))
    if hub_base:
        url = f"{hub_base}{PLUGIN_PROXY_PREFIX}"
        if not _is_secure_credential_transport(url):
            return (url, "")
        token = raw_tok or str(node.get("ui_token") or "").strip() or _load_cached_remote_ui_token(hub_base)
        if not token and str(node.get("token") or "").strip():
            token = exchange_node_ui_token(hub_base, str(node.get("token") or "").strip())
        return (url, token)

    return ("http://127.0.0.1:17814", raw_tok)


def extract_slug(raw: str) -> str:
    s = str(raw or "").strip()
    prefix = "v1/collie/managed/"
    if s.startswith(prefix):
        s = s[len(prefix) :]
    return s.strip("/")


def _join_url_path(base_path: str, rel_path: str) -> str:
    bp = (base_path or "").rstrip("/")
    rp = rel_path if rel_path.startswith("/") else f"/{rel_path}"
    if not bp:
        return rp
    if rp == bp or rp.startswith(bp + "/"):
        return rp
    return f"{bp}{rp}"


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


def _raw_api_call(
    method: str,
    path: str,
    *,
    base_url: str,
    token: str = "",
    member_token: str = "",
    body: Optional[Dict[str, Any]] = None,
    timeout: float = 20.0,
    proxy_mode: Optional[bool] = None,
) -> Tuple[int, Dict[str, Any]]:
    parsed = urlsplit(_normalize_base_url(base_url))
    if (token or member_token) and not _is_secure_credential_transport(base_url):
        return (
            0,
            {
                "ok": False,
                "error": "refusing to send credentials over insecure non-loopback HTTP; use https:// or an SSH loopback tunnel",
            },
        )
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    conn_cls = http.client.HTTPSConnection if parsed.scheme == "https" else http.client.HTTPConnection
    req_path = _join_url_path(parsed.path, path)
    is_proxy = (PLUGIN_PROXY_PREFIX in (parsed.path or "")) if proxy_mode is None else proxy_mode

    conn = conn_cls(host, port, timeout=timeout)
    headers: Dict[str, str] = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
        if not is_proxy:
            headers["X-Swarm-Token"] = token
    if member_token:
        headers["X-Swarm-Member-Token"] = member_token
    raw_body: Optional[bytes] = None
    if body is not None:
        raw_body = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    try:
        conn.request(method, req_path, body=raw_body, headers=headers)
        resp = conn.getresponse()
        raw = resp.read()
        status = resp.status
        location = resp.getheader("Location") or ""
    except (OSError, http.client.HTTPException) as exc:
        return (0, {"ok": False, "error": f"connection/protocol error: {exc}"})
    finally:
        conn.close()

    if 300 <= status < 400 and (token or member_token):
        safe_loc = _sanitize_redirect_location(location)
        return (
            status,
            {
                "ok": False,
                "error": f"refusing HTTP {status} redirect on authenticated request"
                + (f" (Location: {safe_loc})" if safe_loc else ""),
                "location": safe_loc,
            },
        )

    try:
        data = json.loads(raw.decode("utf-8", errors="replace")) if raw else {}
        if not isinstance(data, dict):
            data = {"data": data}
    except ValueError:
        data = {"error": raw.decode("utf-8", errors="replace")[:500]}
    return (status, data)


def api_call(
    method: str,
    path: str,
    *,
    base_url: str,
    token: str = "",
    member_token: Optional[str] = None,
    body: Optional[Dict[str, Any]] = None,
    timeout: float = 20.0,
) -> Tuple[int, Dict[str, Any]]:
    if member_token is None:
        rt = _load_runtime_meta()
        node = _load_node_meta()
        # Only auto-attach member token when base_url matches a bound target AND transport is secure
        if _is_secure_credential_transport(base_url) and (
            _matches_local_runtime(base_url, rt) or _matches_node_proxy(base_url, node)
        ):
            member_token = _load_member_token()
        else:
            member_token = ""
    st, data = _raw_api_call(
        method,
        path,
        base_url=base_url,
        token=token,
        member_token=member_token,
        body=body,
        timeout=timeout,
    )
    # Only refresh via /api/node/local-session when base_url strictly matches the bound node.json Hub proxy target!
    if st == 401:
        node = _load_node_meta()
        if _matches_node_proxy(base_url, node):
            hub_base = _normalize_base_url(str(node.get("hub") or ""))
            mach_tok = str(node.get("token") or "").strip()
            if hub_base and mach_tok:
                refreshed = exchange_node_ui_token(hub_base, mach_tok, existing_ui_token="")
                if refreshed and refreshed != token:
                    st, data = _raw_api_call(
                        method,
                        path,
                        base_url=base_url,
                        token=refreshed,
                        member_token=member_token,
                        body=body,
                        timeout=timeout,
                    )
    return (st, data)


def _require_slug(args: argparse.Namespace) -> str:
    slug = extract_slug(getattr(args, "swarm", "") or os.environ.get("COLLIE_SWARM_ID", ""))
    if not slug:
        sys.stderr.write("error: missing swarm ID (set COLLIE_SWARM_ID or pass --swarm <slug>)\n")
        raise SystemExit(2)
    return slug


def _emit(data: Dict[str, Any], *, as_json: bool, human_text: str) -> None:
    if as_json:
        print(json.dumps(data, ensure_ascii=False, indent=2))
    else:
        print(human_text)


def cmd_post(args: argparse.Namespace, base_url: str, token: str) -> int:
    slug = _require_slug(args)
    sender = (args.sender or os.environ.get("COLLIE_SWARM_MEMBER", "") or "collie-router").strip()
    if args.stdin or args.text == ["-"]:
        text = sys.stdin.read().strip()
    else:
        text = " ".join(args.text).strip() if isinstance(args.text, list) else str(args.text or "").strip()
    if not text:
        sys.stderr.write("error: post text is empty\n")
        return 2
    st, data = api_call(
        "POST",
        f"/api/managed/swarms/{quote(slug, safe='')}/board",
        base_url=base_url,
        token=token,
        body={"agent": sender, "text": text, "trigger_wake": not args.no_wake},
    )
    if st not in (200, 201):
        sys.stderr.write(f"error ({st}): {data.get('error') or data}\n")
        return 1
    msg = data.get("message") or {}
    wake = data.get("wake") or {}
    sched = wake.get("scheduled") or []
    woke_note = f" (waking: {', '.join('@' + x for x in sched)})" if sched else ""
    _emit(data, as_json=args.json, human_text=f"posted #{msg.get('seq', '?')} as @{sender}{woke_note}")
    return 0


def cmd_read(args: argparse.Namespace, base_url: str, token: str) -> int:
    slug = _require_slug(args)
    q = f"?after_seq={int(args.after)}&limit={int(args.limit)}"
    st, data = api_call(
        "GET",
        f"/api/managed/swarms/{quote(slug, safe='')}/board{q}",
        base_url=base_url,
        token=token,
    )
    if st != 200:
        sys.stderr.write(f"error ({st}): {data.get('error') or data}\n")
        return 1
    msgs = data.get("messages") or []
    if args.json:
        print(json.dumps(data, ensure_ascii=False, indent=2))
        return 0
    if not msgs:
        print(f"(no messages after #{args.after}; head=#{data.get('head_seq', 0)})")
        return 0
    for m in msgs:
        print(f"[#{m.get('seq')} {m.get('time', '')}] @{m.get('agent', '')}: {m.get('text', '')}")
    return 0


def cmd_status(args: argparse.Namespace, base_url: str, token: str) -> int:
    slug = _require_slug(args)
    st, data = api_call(
        "GET",
        f"/api/managed/swarms/{quote(slug, safe='')}",
        base_url=base_url,
        token=token,
    )
    if st != 200:
        sys.stderr.write(f"error ({st}): {data.get('error') or data}\n")
        return 1
    if args.json:
        print(json.dumps(data, ensure_ascii=False, indent=2))
        return 0
    meta = data.get("meta") or {}
    members = data.get("members") or {}
    lines = [
        f"Swarm: {meta.get('title', slug)} ({slug}) [{meta.get('status', 'active')}] · head=#{data.get('head_seq', 0)}",
        f"Goal:  {meta.get('goal', '')}",
        "Agents:",
    ]
    for name, m in members.items():
        if not isinstance(m, dict):
            continue
        state = "killed" if m.get("killed") else str(m.get("state") or "waiting")
        disp_role = str(m.get("swarm_role") or m.get("role") or "worker")
        mach = str(m.get("machine") or "").strip() or "hub"
        lines.append(f"  - @{name:<14} role={disp_role:<11} state={state:<10} machine={mach:<12} model={m.get('model', '')}")
    print("\n".join(lines))
    return 0


def cmd_add(args: argparse.Namespace, base_url: str, token: str) -> int:
    slug = _require_slug(args)
    payload: Dict[str, Any] = {
        "name": args.name,
        "role": args.role,
        "brief": args.brief,
        "auto_start": not args.no_start,
    }
    if args.kind:
        payload["kind"] = args.kind
    if args.model:
        payload["model"] = args.model
    if args.effort:
        payload["effort"] = args.effort
    if args.machine:
        payload["machine"] = args.machine
    if args.cwd:
        payload["cwd"] = args.cwd
    st, data = api_call(
        "POST",
        f"/api/managed/swarms/{quote(slug, safe='')}/members",
        base_url=base_url,
        token=token,
        body=payload,
    )
    if st not in (200, 201):
        sys.stderr.write(f"error ({st}): {data.get('error') or data}\n")
        return 1
    _emit(data, as_json=args.json, human_text=f"added agent @{data.get('name', args.name)} ({args.role})")
    return 0


def cmd_kill(args: argparse.Namespace, base_url: str, token: str) -> int:
    slug = _require_slug(args)
    st, data = api_call(
        "POST",
        f"/api/managed/swarms/{quote(slug, safe='')}/members/{quote(args.name, safe='')}/stop",
        base_url=base_url,
        token=token,
        body={"kill": not args.stop_only, "force": bool(args.force)},
    )
    if st != 200:
        sys.stderr.write(f"error ({st}): {data.get('error') or data}\n")
        return 1
    verb = "stopped" if args.stop_only else "killed"
    _emit(data, as_json=args.json, human_text=f"{verb} agent @{args.name}")
    return 0


def cmd_close(args: argparse.Namespace, base_url: str, token: str) -> int:
    slug = _require_slug(args)
    sender = (os.environ.get("COLLIE_SWARM_MEMBER", "") or "collie-router").strip()
    st, data = api_call(
        "POST",
        f"/api/managed/swarms/{quote(slug, safe='')}/close",
        base_url=base_url,
        token=token,
        body={
            "summary": args.summary,
            "by": sender,
            "stop_agents": not args.keep_running,
            "notify_router": not args.no_notify_router,
        },
    )
    if st != 200:
        sys.stderr.write(f"error ({st}): {data.get('error') or data}\n")
        return 1
    _emit(data, as_json=args.json, human_text=f"closed & archived swarm {slug}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="collie-swarm-ctl", description="Team Swarm Agent control CLI")
    p.add_argument("--url", default="", help="Plugin service URL (default: $COLLIE_SWARM_URL or runtime.json)")
    p.add_argument("--token", default="", help="Plugin API token (default: $COLLIE_SWARM_TOKEN or runtime.json)")
    p.add_argument("--swarm", default="", help="Swarm slug or conversationId (default: $COLLIE_SWARM_ID)")
    p.add_argument("--json", action="store_true", help="Output raw JSON")

    sub = p.add_subparsers(dest="cmd", required=True)

    sp_post = sub.add_parser("post", help="Post a message to the shared board")
    sp_post.add_argument("text", nargs="*", help="Message text (or '-' to read stdin)")
    sp_post.add_argument("--as", dest="sender", default="", help="Sender Agent name (default: $COLLIE_SWARM_MEMBER)")
    sp_post.add_argument("--stdin", action="store_true", help="Read message text from stdin")
    sp_post.add_argument("--no-wake", action="store_true", help="Do not trigger @mention wakes")

    sp_read = sub.add_parser("read", help="Read shared board messages")
    sp_read.add_argument("--after", type=int, default=0, help="Only show messages with seq > N")
    sp_read.add_argument("--limit", type=int, default=50, help="Max messages to return")

    sub.add_parser("status", help="Show Swarm status and Agent roster")

    sp_add = sub.add_parser("add", help="Add a new Agent to the Swarm")
    sp_add.add_argument("name", help="Agent name (^[a-z0-9][a-z0-9_-]{0,23}$)")
    sp_add.add_argument("--role", default="worker", choices=["worker", "verifier", "researcher"])
    sp_add.add_argument("--brief", default="", help="Short responsibility description")
    sp_add.add_argument("--kind", default="", help="Agent engine (claude, codex, antigravity, or Collie bridge plugin id such as custom-claude-bridge)")
    sp_add.add_argument("--model", default="", help="Optional model name")
    sp_add.add_argument("--effort", default="", help="Optional reasoning effort")
    sp_add.add_argument("--machine", default="", help="Optional target Collie machine (e.g. hub, auto, worker-linux-1, mac-node-1)")
    sp_add.add_argument("--cwd", default="", help="Optional working directory")
    sp_add.add_argument("--no-start", action="store_true", help="Register without immediately spawning")

    sp_kill = sub.add_parser("kill", help="Stop or terminate an Agent")
    sp_kill.add_argument("name", help="Agent name")
    sp_kill.add_argument("--stop-only", action="store_true", help="Hibernate/stop without marking killed")
    sp_kill.add_argument("--force", action="store_true", help="Force stop immediately")

    sp_close = sub.add_parser("close", help="Close and archive the Swarm")
    sp_close.add_argument("--summary", default="", help="Optional closing summary")
    sp_close.add_argument("--keep-running", action="store_true", help="Do not stop active Agents when archiving")
    sp_close.add_argument(
        "--no-notify-router",
        action="store_true",
        help="Skip sending a terminal wake event to Collie Router on archive",
    )

    return p


def main(argv: Optional[list[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    base_url, token = resolve_connection(args.url, args.token)
    handlers = {
        "post": cmd_post,
        "read": cmd_read,
        "status": cmd_status,
        "add": cmd_add,
        "kill": cmd_kill,
        "close": cmd_close,
    }
    return handlers[args.cmd](args, base_url, token)


if __name__ == "__main__":
    raise SystemExit(main())

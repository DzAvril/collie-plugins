"""Dynamic Collie engine discovery with short TTL cache and safe fallback."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

ENGINE_KIND_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")

FALLBACK_ENGINES: Tuple[Dict[str, Any], ...] = (
    {"kind": "claude", "label": "Claude Code", "installed": True},
    {"kind": "codex", "label": "Codex", "installed": True},
    {"kind": "antigravity", "label": "Antigravity", "installed": True},
)
FALLBACK_WORKER_KINDS: Tuple[str, ...] = tuple(e["kind"] for e in FALLBACK_ENGINES)
KNOWN_COMPAT_WORKER_KINDS: Tuple[str, ...] = ()

_DEFAULT_CACHE_TTL_SEC = 30.0
_DISCOVER_TIMEOUT_SEC = 2.0

_CACHE_LOCK = threading.Lock()
_CACHE_EXPIRES_AT: float = 0.0
_CACHE_PAYLOAD: Optional[Dict[str, Any]] = None


def clear_engine_cache() -> None:
    """Clear the cached `collie engines ls --json` result (for tests or manual refresh)."""
    global _CACHE_EXPIRES_AT, _CACHE_PAYLOAD
    with _CACHE_LOCK:
        _CACHE_EXPIRES_AT = 0.0
        _CACHE_PAYLOAD = None


def is_valid_engine_identifier(kind: str) -> bool:
    """Check whether `kind` is a safe engine identifier."""
    return isinstance(kind, str) and bool(ENGINE_KIND_RE.fullmatch(kind.strip()))


def _find_collie_binary() -> Optional[str]:
    found = shutil.which("collie")
    if found:
        return found
    env_home = (os.environ.get("HOME") or "").strip()
    if env_home:
        cand = Path(env_home).expanduser() / ".local" / "bin" / "collie"
        if cand.is_file() and os.access(str(cand), os.X_OK):
            return str(cand)
    return None


def _query_collie_engines() -> Optional[Dict[str, Any]]:
    collie_bin = _find_collie_binary()
    if not collie_bin:
        return None
    try:
        proc = subprocess.run(
            [collie_bin, "engines", "ls", "--json"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=_DISCOVER_TIMEOUT_SEC,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0 or not proc.stdout.strip():
        return None
    try:
        raw = json.loads(proc.stdout)
    except ValueError:
        return None
    if not isinstance(raw, dict):
        return None
    raw_engines = raw.get("engines")
    if not isinstance(raw_engines, list):
        return None

    engines: List[Dict[str, Any]] = []
    seen: set[str] = set()
    for item in raw_engines:
        if not isinstance(item, dict):
            continue
        kind = str(item.get("kind") or "").strip()
        if not kind or kind in seen or not is_valid_engine_identifier(kind):
            continue
        seen.add(kind)
        label = str(item.get("label") or kind).strip() or kind
        installed = bool(item.get("installed", True))
        engines.append({"kind": kind, "label": label, "installed": installed})

    if not engines:
        return None

    current_raw = str(raw.get("current") or "").strip()
    current = current_raw if is_valid_engine_identifier(current_raw) else engines[0]["kind"]
    return {
        "current": current,
        "engines": engines,
        "source": "collie",
    }


def _get_cached_discovery(*, force_refresh: bool = False) -> Dict[str, Any]:
    global _CACHE_EXPIRES_AT, _CACHE_PAYLOAD
    now = time.monotonic()
    with _CACHE_LOCK:
        if not force_refresh and _CACHE_PAYLOAD is not None and now < _CACHE_EXPIRES_AT:
            return {
                "current": _CACHE_PAYLOAD["current"],
                "engines": [dict(e) for e in _CACHE_PAYLOAD["engines"]],
                "source": _CACHE_PAYLOAD["source"],
            }

    queried = _query_collie_engines()
    if queried is None:
        fresh: Dict[str, Any] = {
            "current": "",
            "engines": [dict(e) for e in FALLBACK_ENGINES],
            "source": "fallback",
        }
    else:
        fresh = queried

    with _CACHE_LOCK:
        _CACHE_PAYLOAD = {
            "current": fresh["current"],
            "engines": [dict(e) for e in fresh["engines"]],
            "source": fresh["source"],
        }
        _CACHE_EXPIRES_AT = time.monotonic() + _DEFAULT_CACHE_TTL_SEC

    return {
        "current": fresh["current"],
        "engines": [dict(e) for e in fresh["engines"]],
        "source": fresh["source"],
    }


def discover_engines(
    *,
    default_worker_kind: str = "claude",
    force_refresh: bool = False,
) -> Dict[str, Any]:
    """Return engine catalog payload suitable for `GET /api/engines` and CLI diagnostics."""
    info = _get_cached_discovery(force_refresh=force_refresh)
    current = info["current"] or default_worker_kind or "claude"
    return {
        "current": current,
        "default_worker_kind": default_worker_kind,
        "engines": info["engines"],
        "source": info["source"],
    }


def get_valid_worker_kinds(*, force_refresh: bool = False) -> Tuple[str, ...]:
    """Return union of discovered engines, portable fallback kinds, and known built-in compat kinds."""
    info = _get_cached_discovery(force_refresh=force_refresh)
    ordered: List[str] = []
    seen: set[str] = set()
    for item in info["engines"]:
        k = str(item.get("kind") or "").strip()
        if k and k not in seen:
            seen.add(k)
            ordered.append(k)
    for k in (*FALLBACK_WORKER_KINDS, *KNOWN_COMPAT_WORKER_KINDS):
        if k not in seen:
            seen.add(k)
            ordered.append(k)
    return tuple(ordered)


def is_valid_worker_kind(
    kind: str,
    *,
    allow_unregistered: bool = False,
    force_refresh: bool = False,
) -> bool:
    """Validate an engine kind against identifier rules and registered Collie engines."""
    if not isinstance(kind, str):
        return False
    clean = kind.strip()
    if not is_valid_engine_identifier(clean):
        return False
    if allow_unregistered:
        return True
    return clean in get_valid_worker_kinds(force_refresh=force_refresh)

#!/usr/bin/env python3
"""Explicit Antigravity (agy) & built-in swarm_board dependency checks.

Fail-closed preflight shared by service.py (start/status/doctor) and server.py
(startup + /api/health & /health) so missing `agy` or built-in `swarm_board`
surfaces as an explicit error state instead of failing silently.
"""

from __future__ import annotations

import os
import shutil
from pathlib import Path
from typing import Any, Dict, List, Optional


def find_agy_bin() -> Optional[str]:
    """Locate local Antigravity CLI (`agy`) executable."""
    if "AGY_SWARM_AGY_BIN" in os.environ:
        raw = os.environ.get("AGY_SWARM_AGY_BIN", "").strip()
        if not raw:
            return None
        p = Path(raw).expanduser()
        return str(p) if (p.is_file() and os.access(p, os.X_OK)) else None
    found = shutil.which("agy")
    if found:
        return found
    for cand in (
        Path.home() / ".local" / "bin" / "agy",
        Path("/usr/local/bin/agy"),
        Path("/opt/homebrew/bin/agy"),
    ):
        if cand.is_file() and os.access(cand, os.X_OK):
            return str(cand)
    return None


def find_node_bin() -> Optional[str]:
    """Locate local Node.js executable."""
    if "AGY_SWARM_NODE_BIN" in os.environ:
        raw = os.environ.get("AGY_SWARM_NODE_BIN", "").strip()
        if not raw:
            return None
        p = Path(raw).expanduser()
        return str(p) if (p.is_file() and os.access(p, os.X_OK)) else None
    found = shutil.which("node")
    if found:
        return found
    for cand in (
        Path.home() / ".local" / "bin" / "node",
        Path("/usr/local/bin/node"),
        Path("/usr/bin/node"),
    ):
        if cand.is_file() and os.access(cand, os.X_OK):
            return str(cand)
    return None


def find_swarm_board_dir() -> Optional[Path]:
    """Locate Antigravity built-in `swarm_board` dir (requires main.mjs + index.html)."""
    if "AGY_SWARM_BOARD_DIR" in os.environ:
        raw = os.environ.get("AGY_SWARM_BOARD_DIR", "").strip()
        if not raw:
            return None
        p = Path(raw).expanduser().resolve()
        if (p / "main.mjs").is_file() and (p / "index.html").is_file():
            return p
        return None
    home = Path.home()
    for cand in (
        home / ".gemini" / "antigravity-cli" / "builtin" / "plugins" / "swarm" / "sidecars" / "swarm_board",
        home / ".gemini" / "antigravity" / "builtin" / "plugins" / "swarm" / "sidecars" / "swarm_board",
    ):
        if (cand / "main.mjs").is_file() and (cand / "index.html").is_file():
            return cand
    return None


def find_sidecar_sdk_loader() -> Optional[Path]:
    """Locate Antigravity built-in `sidecar_sdk/register_loader.js`."""
    if "AGY_SWARM_SIDECAR_SDK_DIR" in os.environ:
        raw = os.environ.get("AGY_SWARM_SIDECAR_SDK_DIR", "").strip()
        if not raw:
            return None
        p = Path(raw).expanduser().resolve() / "register_loader.js"
        return p if p.is_file() else None
    home = Path.home()
    for cand in (
        home / ".gemini" / "antigravity" / "lib" / "node_modules" / "sidecar_sdk" / "register_loader.js",
        home / ".gemini" / "config" / "node_modules" / "sidecar_sdk" / "register_loader.js",
        home / ".gemini" / "antigravity-cli" / "lib" / "node_modules" / "sidecar_sdk" / "register_loader.js",
    ):
        if cand.is_file():
            return cand
    return None


def check_dependencies() -> Dict[str, Any]:
    """Check all required Antigravity CLI (`agy`), Node.js, and built-in `swarm_board` assets."""
    agy = find_agy_bin()
    node = find_node_bin()
    board = find_swarm_board_dir()
    sdk = find_sidecar_sdk_loader()

    missing: List[str] = []
    zh_items: List[str] = []
    en_items: List[str] = []

    if not agy:
        missing.append("agy")
        zh_items.append("未找到 agy 可执行文件（PATH 或 ~/.local/bin/agy）")
        en_items.append("Antigravity CLI `agy` not found in PATH or ~/.local/bin/agy")
    if not board:
        missing.append("swarm_board")
        zh_items.append("未找到 Antigravity 内置 swarm_board（缺少 main.mjs 或 index.html）")
        en_items.append("Antigravity built-in swarm_board (main.mjs + index.html) not found")
    if not node:
        missing.append("node")
        zh_items.append("未找到 node 可执行文件")
        en_items.append("Node.js `node` binary not found")
    if not sdk:
        missing.append("sidecar_sdk")
        zh_items.append("未找到 Antigravity sidecar_sdk/register_loader.js")
        en_items.append("Antigravity sidecar_sdk/register_loader.js not found")

    ok = len(missing) == 0
    if ok:
        summary_zh = "Antigravity 依赖检测通过（agy / node / swarm_board / sidecar_sdk）"
        error = ""
    else:
        summary_zh = f"缺少 Antigravity 依赖：{'；'.join(zh_items)}。请先在本机安装 Antigravity CLI (agy)。"
        error = f"Missing required Antigravity dependency: {'; '.join(en_items)}. Install Antigravity CLI (agy) first."

    return {
        "ok": ok,
        "missing": missing,
        "checks": {
            "agy": {"ok": bool(agy), "path": agy or ""},
            "node": {"ok": bool(node), "path": node or ""},
            "swarm_board": {"ok": bool(board), "path": str(board) if board else ""},
            "sidecar_sdk": {"ok": bool(sdk), "path": str(sdk) if sdk else ""},
        },
        "summary_zh": summary_zh,
        "error": error,
    }

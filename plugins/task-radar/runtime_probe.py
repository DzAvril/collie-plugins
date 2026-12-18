#!/usr/bin/env python3
"""Shared read-only PID, process-identity, and loopback health probe helpers for `task-radar`.

Used by both `status.py` and `server.py` to avoid duplicated runtime-verification logic.

Security invariants:
- Strictly read-only, never reads tokens or secrets.
- Fail-closed process identity verification: checks real target process UID, script path,
  `--serve` flag, and `--data-dir` (or `runtime.json` PID fallback).
- On macOS/BSD (`not Path("/proc").is_dir()`): inspects raw `ps` command strings without
  `shlex.split` so paths containing spaces are preserved, and always queries the real
  target process UID via `ps -p <pid> -o uid=`.
"""

from __future__ import annotations

import http.client
import json
import os
import re
import socket
import subprocess
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

PLUGIN_ID = "task-radar"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_LISTEN_PORT = 17799
DEFAULT_VERSION = "0.9.6"
VERSION_RE = re.compile(r'^__version__\s*=\s*["\']([^"\']+)["\']', re.M)
_FORBIDDEN_PY_FLAG_RE = re.compile(r"(?:^|\s)-(?:c|m)(?:\s|$|\S)")
_SERVE_FLAG_RE = re.compile(r"(?:^|\s)--serve(?:\s|$)")
_DATA_DIR_RAW_RE = re.compile(
    r"(?:^|\s)--data-dir(?:=|\s+)(.+?)(?=\s+--[A-Za-z0-9][A-Za-z0-9_-]*(?:=|\s|$)|$)"
)


def detect_version(script_dir: Optional[Path] = None) -> str:
    base = script_dir or Path(__file__).resolve().parent
    script = base / "server.py"
    try:
        head = script.read_text(encoding="utf-8", errors="ignore")[:4096]
        m = VERSION_RE.search(head)
        if m:
            return m.group(1).strip()
    except OSError:
        pass
    return DEFAULT_VERSION


def collie_dir(home: Optional[Path] = None) -> Path:
    raw = os.environ.get("COLLIE_HOME") or os.environ.get("COLLIE_DIR")
    if raw:
        return Path(raw).expanduser()
    base = home or Path(os.environ.get("HOME") or str(Path.home())).expanduser()
    return base / ".collie"


def is_pid_running(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def _read_ps_uid_stat_cmd(pid: int) -> Optional[Tuple[int, str, str]]:
    """Query real UID, state, and raw command line via `ps` on macOS/BSD (never hardcodes UID)."""
    try:
        res = subprocess.run(
            ["ps", "-ww", "-p", str(pid), "-o", "uid=,stat=,command="],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=2.0,
        )
        if res.returncode == 0:
            line = (res.stdout or "").strip()
            if line:
                fields = line.split(None, 2)
                if len(fields) >= 3:
                    return int(fields[0]), fields[1], fields[2]
    except Exception:
        pass

    # Fallback without `-ww`: still MUST fetch real target UID from `ps -p <pid> -o uid=`.
    try:
        uid_res = subprocess.run(
            ["ps", "-p", str(pid), "-o", "uid="],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=2.0,
        )
        if uid_res.returncode != 0:
            return None
        uid_str = (uid_res.stdout or "").strip()
        if not uid_str or not uid_str.isdigit():
            return None
        real_uid = int(uid_str)

        cmd_res = subprocess.run(
            ["ps", "-p", str(pid), "-o", "command="],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=2.0,
        )
        if cmd_res.returncode != 0:
            return None
        raw_cmd = (cmd_res.stdout or "").strip()
        if not raw_cmd:
            return None

        state = ""
        try:
            st_res = subprocess.run(
                ["ps", "-p", str(pid), "-o", "stat="],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=2.0,
            )
            if st_res.returncode == 0:
                state = (st_res.stdout or "").strip()
        except Exception:
            state = ""

        return real_uid, state, raw_cmd
    except Exception:
        return None


def read_process_info(pid: int) -> Optional[Tuple[int, str, Optional[List[str]], str]]:
    """Return `(uid, state, argv_or_none, raw_cmd)` for a running PID, or `None` on failure."""
    if Path("/proc").is_dir():
        proc_dir = Path(f"/proc/{pid}")
        proc_cmdline = proc_dir / "cmdline"
        if not proc_cmdline.is_file():
            return None
        try:
            uid = int(os.stat(proc_dir).st_uid)
            state = ""
            proc_stat = proc_dir / "stat"
            if proc_stat.is_file():
                stat_txt = proc_stat.read_text(encoding="utf-8", errors="ignore")
                rparen = stat_txt.rfind(")")
                if rparen >= 0:
                    rest = stat_txt[rparen + 1 :].strip().split()
                    if rest:
                        state = rest[0]
            raw = proc_cmdline.read_bytes()
            parts = [p.decode("utf-8", errors="ignore") for p in raw.split(b"\x00") if p]
            return uid, state, parts, ""
        except OSError:
            return None

    if not is_pid_running(pid):
        return None
    ps_info = _read_ps_uid_stat_cmd(pid)
    if ps_info is None:
        return None
    uid, state, raw_cmd = ps_info
    return uid, state, None, raw_cmd


def _verify_runtime_json_pid(exp_dd: Path, pid: int) -> bool:
    rt_file = exp_dd / "runtime.json"
    if not rt_file.is_file():
        return False
    try:
        rt = json.loads(rt_file.read_text(encoding="utf-8"))
        return isinstance(rt, dict) and int(rt.get("pid") or 0) == pid
    except Exception:
        return False


def _match_argv(
    argv: List[str],
    *,
    pid: int,
    target_script: Path,
    expected_data_dir: Optional[Path],
) -> bool:
    if len(argv) < 3:
        return False
    if not Path(argv[0]).name.lower().startswith("python"):
        return False

    idx = 1
    while idx < len(argv) and argv[idx].startswith("-"):
        opt = argv[idx]
        if opt == "--":
            idx += 1
            break
        if opt in ("-c", "-m") or opt.startswith("-c") or opt.startswith("-m"):
            return False
        if opt in ("-W", "-X"):
            idx += 2
            continue
        idx += 1

    if idx >= len(argv):
        return False

    try:
        actual_script = Path(argv[idx]).resolve()
    except OSError:
        return False
    if actual_script != target_script:
        return False

    script_args = argv[idx + 1 :]
    if "--serve" not in script_args:
        return False

    if expected_data_dir is not None:
        found_dd: Optional[str] = None
        j = 0
        while j < len(script_args):
            tok = script_args[j]
            if tok == "--data-dir" and j + 1 < len(script_args):
                found_dd = script_args[j + 1]
                j += 2
                continue
            if tok.startswith("--data-dir="):
                found_dd = tok.split("=", 1)[1]
                j += 1
                continue
            j += 1
        try:
            exp_dd = expected_data_dir.resolve()
        except OSError:
            return False
        if found_dd is not None:
            try:
                if Path(found_dd).resolve() != exp_dd:
                    return False
            except OSError:
                return False
        elif not _verify_runtime_json_pid(exp_dd, pid):
            return False

    return True


def _match_raw_command(
    raw_cmd: str,
    *,
    pid: int,
    target_script: Path,
    raw_expected_script: Optional[Path],
    expected_data_dir: Optional[Path],
) -> bool:
    """Verify raw `ps -o command=` string without `shlex.split` so paths with spaces work."""
    cmd = (raw_cmd or "").strip()
    if not cmd:
        return False

    script_candidates: List[str] = [str(target_script)]
    if raw_expected_script is not None:
        raw_s = str(raw_expected_script)
        if raw_s not in script_candidates:
            script_candidates.append(raw_s)

    before_script = ""
    after_script = ""
    matched_script = False
    for script_str in script_candidates:
        if not script_str:
            continue
        # Locate exact script path delimited by whitespace (preserving spaces inside the path)
        pat = re.compile(rf"(?:^|\s)[\"']?{re.escape(script_str)}[\"']?(?=\s|$)")
        m = pat.search(cmd)
        if m:
            before_script = cmd[: m.start()].strip()
            after_script = cmd[m.end() :]
            matched_script = True
            break

    if not matched_script or not before_script:
        return False

    # Split python executable from optional python flags (first whitespace followed by `-`)
    flag_match = re.search(r"\s+(-.*)$", before_script)
    if flag_match:
        exe_part = before_script[: flag_match.start()].strip().strip("\"'")
        flags_part = flag_match.group(1).strip()
    else:
        exe_part = before_script.strip().strip("\"'")
        flags_part = ""

    if not exe_part or not Path(exe_part).name.lower().startswith("python"):
        return False
    if flags_part and _FORBIDDEN_PY_FLAG_RE.search(flags_part):
        return False

    if not _SERVE_FLAG_RE.search(after_script):
        return False

    if expected_data_dir is not None:
        try:
            exp_dd = expected_data_dir.resolve()
        except OSError:
            return False
        dd_match = _DATA_DIR_RAW_RE.search(after_script)
        if dd_match:
            found_dd = dd_match.group(1).strip().strip("\"'")
            try:
                if Path(found_dd).resolve() != exp_dd:
                    return False
            except OSError:
                return False
        elif not _verify_runtime_json_pid(exp_dd, pid):
            return False

    return True


def is_task_radar_process(
    pid: int,
    expected_data_dir: Optional[Path] = None,
    expected_script: Optional[Path] = None,
) -> bool:
    """Strictly verify PID belongs to current UID's `server.py --serve` for this data_dir."""
    if not is_pid_running(pid):
        return False
    info = read_process_info(pid)
    if info is None:
        return False
    uid, state, argv, raw_cmd = info
    if uid != os.getuid():
        return False
    if state.upper().startswith("Z"):
        return False

    default_script = Path(__file__).resolve().parent / "server.py"
    try:
        target_script = (expected_script or default_script).resolve()
    except OSError:
        return False

    if argv is not None:
        return _match_argv(
            argv,
            pid=pid,
            target_script=target_script,
            expected_data_dir=expected_data_dir,
        )
    return _match_raw_command(
        raw_cmd,
        pid=pid,
        target_script=target_script,
        raw_expected_script=expected_script,
        expected_data_dir=expected_data_dir,
    )


def probe_pid_file(
    pid_file: Path,
    expected_data_dir: Optional[Path] = None,
    expected_script: Optional[Path] = None,
) -> Tuple[int, bool]:
    if not pid_file.is_file():
        return 0, False
    try:
        pid = int(pid_file.read_text(encoding="utf-8").strip())
    except Exception:
        return 0, False
    if pid <= 0 or not is_pid_running(pid):
        return 0, False
    return pid, is_task_radar_process(
        pid,
        expected_data_dir=expected_data_dir,
        expected_script=expected_script,
    )


def is_port_open(port: int, timeout: float = 0.35, host: str = DEFAULT_HOST) -> bool:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    try:
        return sock.connect_ex((host, port)) == 0
    except OSError:
        return False
    finally:
        try:
            sock.close()
        except OSError:
            pass


def probe_health(
    port: int,
    timeout: float = 1.2,
    *,
    require_port_match: bool = True,
) -> Tuple[bool, Dict[str, Any]]:
    for health_path in ("/_task_radar/health", "/api/health"):
        conn = None
        try:
            conn = http.client.HTTPConnection(DEFAULT_HOST, port, timeout=timeout)
            conn.request("GET", health_path, headers={"Accept": "application/json"})
            resp = conn.getresponse()
            body = resp.read(8192)
            if resp.status == 200:
                data = json.loads(body.decode("utf-8", errors="replace"))
                if not (
                    isinstance(data, dict)
                    and data.get("plugin") == PLUGIN_ID
                    and data.get("ok") is True
                ):
                    continue
                if require_port_match:
                    bound_port = int(data.get("bound_port") or data.get("port") or 0)
                    if bound_port != port:
                        continue
                return True, data
        except Exception:
            pass
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass
    return False, {}

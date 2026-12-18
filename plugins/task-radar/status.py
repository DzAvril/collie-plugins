#!/usr/bin/env python3
"""Read-only status probe for the `task-radar` Collie local service plugin.

Emits a single-line JSON object matching Collie's statusCmdJSON contract
(state / summary / web_url / pid / uptime_sec / version / error) with LSB exit codes
(0 = running, 3 = stopped, 1 = error).

Security invariants:
- Strictly read-only, never prints tokens, secrets, or credentials.
- Fail-closed: emits `web_url` ONLY when loopback `/_task_radar/health` passes AND matches
  verified current-UID `server.py --serve` PID identity AND `runtime.json` instance_id.
"""

from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path
from typing import Any, Dict

# Support `python3 -I` isolated mode where script directory is omitted from sys.path
_SCRIPT_DIR = Path(__file__).resolve().parent
if str(_SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPT_DIR))

import runtime_probe  # noqa: E402

DEFAULT_VERSION = runtime_probe.DEFAULT_VERSION
PLUGIN_ID = runtime_probe.PLUGIN_ID
DEFAULT_LISTEN_PORT = runtime_probe.DEFAULT_LISTEN_PORT

# Module-level aliases for shared runtime probe helpers
_is_pid_running = runtime_probe.is_pid_running
_read_process_info = runtime_probe.read_process_info
_is_task_radar_process = runtime_probe.is_task_radar_process
_probe_pid_file = runtime_probe.probe_pid_file
_is_port_open = runtime_probe.is_port_open
_probe_health = runtime_probe.probe_health


def _emit(payload: Dict[str, Any], code: int) -> int:
    print(json.dumps(payload, ensure_ascii=False))
    return code


def main() -> int:
    home = Path(os.environ.get("HOME") or str(Path.home())).expanduser()
    version = runtime_probe.detect_version(_SCRIPT_DIR)
    data_dir = runtime_probe.collie_dir(home) / PLUGIN_ID
    cfg_path = Path(os.environ.get("COLLIE_CONFIG_FILE") or str(data_dir / "config.json"))
    default_url = f"http://127.0.0.1:{DEFAULT_LISTEN_PORT}/"

    cfg: Dict[str, Any] = {}
    if cfg_path.is_file():
        try:
            loaded = json.loads(cfg_path.read_text(encoding="utf-8"))
            if not isinstance(loaded, dict):
                return _emit(
                    {
                        "state": "error",
                        "summary": f"config.json top-level value must be a JSON object ({default_url})",
                        "error": "config.json top-level value must be a JSON object",
                        "version": version,
                    },
                    1,
                )
            cfg = loaded
        except Exception as exc:
            return _emit(
                {
                    "state": "error",
                    "summary": f"Failed to parse config.json ({default_url})",
                    "error": f"Failed to parse config.json: {exc.__class__.__name__}",
                    "version": version,
                },
                1,
            )

    try:
        p = int(cfg.get("listen_port", DEFAULT_LISTEN_PORT))
        listen_port = p if 1024 <= p <= 65535 else DEFAULT_LISTEN_PORT
    except (ValueError, TypeError):
        listen_port = DEFAULT_LISTEN_PORT

    web_url = f"http://127.0.0.1:{listen_port}/"

    runtime_meta: Dict[str, Any] = {}
    rt_file = data_dir / "runtime.json"
    if rt_file.is_file():
        try:
            rt = json.loads(rt_file.read_text(encoding="utf-8"))
            if isinstance(rt, dict):
                runtime_meta = rt
        except Exception:
            pass

    pid_raw, pid_verified = _probe_pid_file(data_dir / "daemon.pid", expected_data_dir=data_dir)
    verified_pid = pid_raw if pid_verified else 0
    expected_instance_id = str(runtime_meta.get("instance_id") or "").strip()

    healthy, health_data = _probe_health(listen_port)
    if healthy:
        try:
            hpid = int(health_data.get("pid") or 0)
        except (ValueError, TypeError):
            hpid = 0
        h_instance = str(health_data.get("instance_id") or "").strip()

        pid_matches = (
            hpid > 0
            and _is_task_radar_process(hpid, expected_data_dir=data_dir)
            and (verified_pid <= 0 or hpid == verified_pid)
        )
        instance_matches = bool(expected_instance_id) and (h_instance == expected_instance_id)

        if pid_matches and instance_matches:
            uptime_sec = 0
            try:
                started_at = float(health_data.get("started_at") or runtime_meta.get("started_at") or 0)
                if started_at > 0:
                    uptime_sec = max(0, int(time.time() - started_at))
            except (ValueError, TypeError):
                uptime_sec = 0
            sse_clients = int(health_data.get("sse_clients") or 0)
            upstream = str(health_data.get("upstream") or runtime_meta.get("upstream_url") or "").strip()
            upstream_mode = str(health_data.get("upstream_mode") or runtime_meta.get("upstream_mode") or "").strip()
            mode_suffix = f" [{upstream_mode}]" if upstream_mode else ""
            chain_hint = f" -> {upstream}{mode_suffix}" if upstream else ""
            payload: Dict[str, Any] = {
                "state": "running",
                "summary": f"Running on {web_url}{chain_hint} (SSE {sse_clients}, ?native=1 bypass)",
                "web_url": web_url,
                "pid": hpid,
                "version": version,
            }
            if upstream:
                payload["upstream"] = upstream
            if upstream_mode:
                payload["upstream_mode"] = upstream_mode
            if uptime_sec > 0:
                payload["uptime_sec"] = uptime_sec
            return _emit(payload, 0)

        return _emit(
            {
                "state": "error",
                "summary": f"Port 127.0.0.1:{listen_port} instance identity verification failed (fail-closed)",
                "error": f"127.0.0.1:{listen_port} instance identity verification failed",
                "version": version,
            },
            1,
        )

    if verified_pid > 0:
        return _emit(
            {
                "state": "error",
                "summary": f"Process PID={verified_pid} is alive but health probe failed ({web_url})",
                "error": f"127.0.0.1:{listen_port} health probe failed",
                "pid": verified_pid,
                "version": version,
            },
            1,
        )

    if _is_port_open(listen_port):
        return _emit(
            {
                "state": "error",
                "summary": f"Port 127.0.0.1:{listen_port} is occupied by another process (fail-closed)",
                "error": f"127.0.0.1:{listen_port} occupied by another process",
                "version": version,
            },
            1,
        )

    return _emit(
        {
            "state": "stopped",
            "summary": f"Stopped (listens on {web_url} when started; forwards to local Collie Hub)",
            "version": version,
        },
        3,
    )


if __name__ == "__main__":
    raise SystemExit(main())

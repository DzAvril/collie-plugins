#!/usr/bin/env python3
"""Lifecycle manager for the agy-swarm-viewer Collie Schema v2 service plugin."""

from __future__ import annotations

import http.client
import json
import os
import secrets
import signal
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

from deps import check_dependencies
from swarm_store import validate_agent_kind

VERSION = "0.3.0"
DEFAULT_PORT = 17814
PLUGIN_DIR = Path(__file__).resolve().parent


def collie_root() -> Path:
    raw = os.environ.get("COLLIE_HOME") or os.environ.get("COLLIE_DIR") or str(Path.home() / ".collie")
    return Path(raw).expanduser()


def state_dir(croot: Optional[Path] = None) -> Path:
    d = (croot or collie_root()) / "agy-swarm-viewer"
    d.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(d, 0o700)
    except OSError:
        pass
    return d


def config_path(croot: Optional[Path] = None) -> Path:
    return state_dir(croot) / "config.json"


def runtime_path(croot: Optional[Path] = None) -> Path:
    return state_dir(croot) / "runtime.json"


def log_path(croot: Optional[Path] = None) -> Path:
    return state_dir(croot) / "server.log"


def load_config(croot: Optional[Path] = None) -> Dict[str, Any]:
    cfg: Dict[str, Any] = {
        "port": DEFAULT_PORT,
        "default_agent_kind": "claude",
        "default_agent_model": "",
        "hub_url": "",
        "public_url": "",
        "enable_overview": True,
        "enable_graph_tab": True,
        "enable_raw_tab": True,
        "enable_collie_projection": True,
        "max_projected_topics": 20,
    }
    p = config_path(croot)
    if p.is_file():
        try:
            raw = json.loads(p.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                port = int(raw.get("port", DEFAULT_PORT))
                if 1024 <= port <= 65535:
                    cfg["port"] = port
                raw_kind = str(raw.get("default_agent_kind", "claude") or "claude").strip()
                try:
                    cfg["default_agent_kind"] = validate_agent_kind(raw_kind, default="claude")
                except ValueError:
                    pass
                cfg["default_agent_model"] = str(raw.get("default_agent_model", "") or "").strip()
                cfg["hub_url"] = str(raw.get("hub_url", "") or "").strip()
                cfg["public_url"] = str(raw.get("public_url", "") or "").strip()
                for k in ("enable_overview", "enable_graph_tab", "enable_raw_tab", "enable_collie_projection"):
                    if k in raw:
                        cfg[k] = bool(raw[k])
                if "max_projected_topics" in raw:
                    mt = int(raw.get("max_projected_topics", 20))
                    if 1 <= mt <= 100:
                        cfg["max_projected_topics"] = mt
        except (OSError, ValueError, TypeError):
            pass
    return cfg


def ensure_default_config(croot: Optional[Path] = None) -> Dict[str, Any]:
    p = config_path(croot)
    cfg = load_config(croot)
    if not p.is_file():
        p.write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        try:
            os.chmod(p, 0o600)
        except OSError:
            pass
    return cfg


def read_runtime(croot: Optional[Path] = None) -> Optional[Dict[str, Any]]:
    p = runtime_path(croot)
    if not p.is_file():
        return None
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def _pid_cmdline(pid: int) -> str:
    proc_cmd = Path(f"/proc/{pid}/cmdline")
    try:
        if proc_cmd.is_file():
            raw = proc_cmd.read_bytes()
            return " ".join(part.decode("utf-8", errors="replace") for part in raw.split(b"\x00") if part)
    except OSError:
        pass
    try:
        out = subprocess.check_output(["ps", "-p", str(pid), "-o", "args="], text=True, timeout=1.5)
        return out.strip()
    except Exception:
        return ""


def _is_our_bridge_pid(pid: int, instance_id: str = "") -> bool:
    if not _pid_alive(pid):
        return False
    cmd = _pid_cmdline(pid)
    if not cmd:
        return False
    if "server.py" not in cmd:
        return False
    if instance_id and instance_id not in cmd:
        return False
    return True


def _probe_health(port: int, timeout: float = 1.2) -> Optional[Dict[str, Any]]:
    if not (1024 <= port <= 65535):
        return None
    try:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
        try:
            conn.request("GET", "/api/health")
            resp = conn.getresponse()
            raw = resp.read()
            if resp.status not in (200, 503):
                return None
            data = json.loads(raw.decode("utf-8", errors="replace"))
            return data if isinstance(data, dict) else None
        finally:
            conn.close()
    except (OSError, ValueError):
        return None


def probe_status(croot: Optional[Path] = None) -> Tuple[Dict[str, Any], int]:
    """Fail-closed status check returning (statusCmdJSON payload, LSB exit code)."""
    deps = check_dependencies()
    if not deps["ok"]:
        return (
            {
                "state": "error",
                "raw_state": "error",
                "summary": deps["summary_zh"],
                "error": deps["error"],
                "missing_dependencies": deps["missing"],
                "dependencies": deps["checks"],
                "version": VERSION,
            },
            1,
        )

    rt = read_runtime(croot)
    if not rt:
        return (
            {
                "state": "disabled",
                "raw_state": "stopped",
                "summary": "未运行",
                "version": VERSION,
            },
            3,
        )

    pid = int(rt.get("pid") or 0)
    port = int(rt.get("port") or 0)
    instance_id = str(rt.get("instance_id") or "")

    if not _is_our_bridge_pid(pid, instance_id):
        return (
            {
                "state": "disabled",
                "raw_state": "stopped",
                "summary": "未运行（进程已退出）",
                "version": VERSION,
            },
            3,
        )

    health = _probe_health(port, timeout=1.5)
    if not health:
        return (
            {
                "state": "error",
                "raw_state": "error",
                "summary": f"健康探针无响应（127.0.0.1:{port}）",
                "error": "health check unreachable",
                "pid": pid,
                "version": VERSION,
            },
            1,
        )

    if health.get("service") != "agy-swarm-viewer" or health.get("instance_id") != instance_id or int(health.get("pid") or 0) != pid:
        return (
            {
                "state": "error",
                "raw_state": "error",
                "summary": f"端口身份验真失败（127.0.0.1:{port}），入口已关闭",
                "error": "instance identity mismatch",
                "version": VERSION,
            },
            1,
        )

    if health.get("dependencies_ok") is False:
        return (
            {
                "state": "error",
                "raw_state": "error",
                "summary": str(health.get("summary_zh") or "缺少 Antigravity 依赖（agy / swarm_board）"),
                "error": str(health.get("error") or "Missing required Antigravity dependency"),
                "missing_dependencies": health.get("missing_dependencies") or [],
                "dependencies": health.get("dependencies") or {},
                "pid": pid,
                "version": VERSION,
            },
            1,
        )

    if not health.get("ok") or not health.get("upstream_ok"):
        return (
            {
                "state": "error",
                "raw_state": "error",
                "summary": "原版 swarm_board 上游未就绪",
                "error": "upstream swarm_board unhealthy",
                "pid": pid,
                "version": VERSION,
            },
            1,
        )

    managed_count = int(health.get("managed_swarm_count") or 0)
    native_count = int(health.get("native_swarm_count") or 0)
    proj_count = int(health.get("projected_topic_count") or 0)
    uptime_sec = int(health.get("uptime_sec") or 0)
    return (
        {
            "state": "connected",
            "raw_state": "running",
            "summary": f"运行中 127.0.0.1:{port} · 托管蜂群 {managed_count} · 原生蜂群 {native_count} · 话题投影 {proj_count}",
            "web_url": f"http://127.0.0.1:{port}/",
            "sidebar": {
                "enabled": True,
                "title": "Swarm 协作台",
                "icon": "activity",
            },
            "pid": pid,
            "uptime_sec": uptime_sec,
            "version": VERSION,
        },
        0,
    )


def start_service(croot: Optional[Path] = None) -> int:
    deps = check_dependencies()
    if not deps["ok"]:
        lfile = log_path(croot)
        try:
            with lfile.open("a", encoding="utf-8") as log_fh:
                log_fh.write(f"\n--- preflight failed: {deps['summary_zh']} ({deps['error']}) ---\n")
        except OSError:
            pass
        print(
            json.dumps(
                {
                    "ok": False,
                    "state": "error",
                    "raw_state": "error",
                    "summary": deps["summary_zh"],
                    "error": deps["error"],
                    "missing_dependencies": deps["missing"],
                    "dependencies": deps["checks"],
                    "version": VERSION,
                },
                ensure_ascii=False,
            )
        )
        return 1

    payload, code = probe_status(croot)
    if code == 0:
        print(json.dumps({"ok": True, "already_running": True, **payload}, ensure_ascii=False))
        return 0

    # Clean up stale process if any
    stop_service(croot, quiet=True)

    cfg = ensure_default_config(croot)
    port = int(cfg["port"])
    instance_id = secrets.token_hex(12)
    api_token = secrets.token_hex(24)
    rt_file = runtime_path(croot)
    lfile = log_path(croot)

    cmd = [
        sys.executable,
        "-EB",
        str(PLUGIN_DIR / "server.py"),
        "--port",
        str(port),
        "--instance-id",
        instance_id,
        "--runtime-file",
        str(rt_file),
        "--default-agent-kind",
        str(cfg.get("default_agent_kind") or "claude"),
    ]
    if cfg.get("default_agent_model"):
        cmd.extend(["--default-agent-model", str(cfg["default_agent_model"])])
    if cfg.get("hub_url"):
        cmd.extend(["--hub-url", str(cfg["hub_url"])])
    if cfg.get("public_url"):
        cmd.extend(["--public-url", str(cfg["public_url"])])
    if not cfg.get("enable_overview", True):
        cmd.append("--no-overview")
    if not cfg.get("enable_graph_tab", True):
        cmd.append("--no-graph-tab")
    if not cfg.get("enable_raw_tab", True):
        cmd.append("--no-raw-tab")
    if not cfg.get("enable_collie_projection", True):
        cmd.append("--no-collie-projection")
    cmd.extend(["--max-projected-topics", str(int(cfg.get("max_projected_topics", 20)))])

    env = dict(os.environ)
    env["COLLIE_DIR"] = str(croot or collie_root())
    env["AGY_SWARM_API_TOKEN"] = api_token

    with lfile.open("a", encoding="utf-8") as log_fh:
        log_fh.write(f"\n--- starting agy-swarm-viewer v{VERSION} on 127.0.0.1:{port} (instance={instance_id}) ---\n")
        log_fh.flush()
        proc = subprocess.Popen(
            cmd,
            cwd=str(PLUGIN_DIR),
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=log_fh,
            stderr=log_fh,
            start_new_session=True,
        )

    deadline = time.monotonic() + 10.0
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            break
        st_payload, st_code = probe_status(croot)
        if st_code == 0 and st_payload.get("pid") == proc.pid:
            print(json.dumps({"ok": True, **st_payload}, ensure_ascii=False))
            return 0
        time.sleep(0.15)

    stop_service(croot, quiet=True)
    print(json.dumps({"ok": False, "error": f"service failed to start on 127.0.0.1:{port}; check {lfile}"}, ensure_ascii=False))
    return 1


def stop_service(croot: Optional[Path] = None, *, quiet: bool = False) -> int:
    rt = read_runtime(croot)
    if rt:
        pid = int(rt.get("pid") or 0)
        up_pid = int(rt.get("upstream_pid") or 0)
        proj_up_pid = int(rt.get("projection_upstream_pid") or 0)
        managed_up_pid = int(rt.get("managed_upstream_pid") or 0)
        instance_id = str(rt.get("instance_id") or "")

        if _is_our_bridge_pid(pid, instance_id):
            try:
                os.kill(pid, signal.SIGTERM)
            except OSError:
                pass
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline and _pid_alive(pid):
                time.sleep(0.1)
            if _pid_alive(pid):
                try:
                    os.kill(pid, signal.SIGKILL)
                except OSError:
                    pass

        for sub_pid in (up_pid, proj_up_pid, managed_up_pid):
            if sub_pid > 0 and _pid_alive(sub_pid):
                cmd = _pid_cmdline(sub_pid)
                if "swarm_board" in cmd and "main.mjs" in cmd:
                    try:
                        os.kill(sub_pid, signal.SIGTERM)
                    except OSError:
                        pass

        try:
            runtime_path(croot).unlink(missing_ok=True)
        except OSError:
            pass

    if not quiet:
        print(json.dumps({"ok": True, "state": "stopped"}, ensure_ascii=False))
    return 0


def doctor_service(croot: Optional[Path] = None) -> int:
    """Explicit dependency & health check invoked by Collie `doctor_cmd`."""
    deps = check_dependencies()
    if not deps["ok"]:
        print(f"{deps['summary_zh']} | {deps['error']}", file=sys.stderr)
        return 1

    checks = deps["checks"]
    rt = read_runtime(croot)
    if rt:
        payload, code = probe_status(croot)
        if code != 0 and payload.get("state") == "error":
            err = payload.get("summary") or payload.get("error") or "service health check failed"
            print(str(err), file=sys.stderr)
            return 1

    print(
        f"agy={checks['agy']['path']}, node={checks['node']['path']}, "
        f"swarm_board={checks['swarm_board']['path']} (main.mjs + index.html)"
    )
    return 0


def restart_service(croot: Optional[Path] = None) -> int:
    stop_service(croot, quiet=True)
    return start_service(croot)


def main() -> int:
    if len(sys.argv) < 2:
        print("usage: service.py <start|stop|restart|status|doctor>", file=sys.stderr)
        return 2
    action = sys.argv[1].strip().lower()
    croot = collie_root()
    if action == "start":
        return start_service(croot)
    if action == "stop":
        return stop_service(croot)
    if action == "restart":
        return restart_service(croot)
    if action == "status":
        payload, code = probe_status(croot)
        print(json.dumps(payload, ensure_ascii=False))
        return code
    if action == "doctor":
        return doctor_service(croot)
    print(f"unknown action: {action}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())

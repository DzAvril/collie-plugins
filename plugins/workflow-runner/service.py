#!/usr/bin/env python3
"""Collie Workflow Runner daemon lifecycle manager (127.0.0.1 loopback only).

Provides lock-protected start / stop / restart / status / _serve with:
- PID + start-ticks + interpreter inode + cmdline verification (prevents PID reuse kills)
- Linux pidfd safe termination (with strict POSIX fallback on macOS)
- Random HMAC-SHA256 /health?challenge=... liveness proof before advertising web_url
- Per-instance direct API token stored in 0600 runtime.json
- Pre-stop port availability probe & automatic rollback on restart failure
"""

from __future__ import annotations

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import hmac
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import select
import shlex
import signal
import socket
import stat
import subprocess
import sys
import time
from typing import Any, Dict, Optional, Tuple

sys.dont_write_bytecode = True

_ROOT = Path(__file__).resolve().parent
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

# In isolated Collie profiles where HOME is overridden, ensure user site-packages remain discoverable for PyYAML.
try:
    import yaml as _yaml  # noqa: F401
except ModuleNotFoundError:
    import pwd
    _pw_home = Path(pwd.getpwuid(os.getuid()).pw_dir)
    _py_ver = f"{sys.version_info.major}.{sys.version_info.minor}"
    for _user_site in (
        _pw_home / ".local" / "lib" / f"python{_py_ver}" / "site-packages",
        _pw_home / "Library" / "Python" / _py_ver / "lib" / "python" / "site-packages",
    ):
        if _user_site.is_dir() and str(_user_site) not in sys.path:
            sys.path.append(str(_user_site))

from workflow_runner import __version__
from workflow_runner.config import ConfigError, ensure_default_config, load_config
from workflow_runner.paths import RuntimePaths, ensure_runtime_dirs, resolve_paths
from workflow_runner.schema import discover_workflows
from workflow_runner.store import WorkflowStore

ENTRY = Path(__file__).resolve()
HEX64 = re.compile(r"^[0-9a-f]{64}$")
_SPAWNED_CHILDREN: Dict[int, subprocess.Popen[Any]] = {}


class ServiceError(RuntimeError):
    """Safe, user-facing service lifecycle error."""


def _private_state_dir(paths: RuntimePaths, *, create: bool = False) -> Path:
    root = paths.state_dir.expanduser().resolve()
    if create:
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = root.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
        raise ServiceError("插件状态目录不安全")
    if create:
        try:
            root.chmod(0o700)
        except OSError:
            pass
    return root


def _read_json(path: Path, *, private: bool = False) -> Any:
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "r", encoding="utf-8") as fh:
        info = os.fstat(fh.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
            raise ServiceError("插件运行文件不安全")
        if private and (stat.S_IMODE(info.st_mode) & 0o077):
            raise ServiceError("运行记录权限过宽")
        content = fh.read(65537)
        if len(content) > 65536:
            raise ServiceError("插件运行文件过大")
        return json.loads(content)


def _write_json(path: Path, value: Dict[str, Any]) -> None:
    tmp = path.with_name(f".{path.name}.{secrets.token_hex(8)}")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(value, fh, ensure_ascii=False)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    finally:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass


def _acquire_file_lock(fd: int, mode: int, timeout: float) -> None:
    deadline = time.monotonic() + timeout
    while True:
        try:
            fcntl.flock(fd, mode | fcntl.LOCK_NB)
            return
        except BlockingIOError:
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.025)


@contextmanager
def _lock(paths: RuntimePaths, name: str, *, blocking: bool = True):
    root = _private_state_dir(paths, create=True)
    fd = os.open(root / name, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
            raise ServiceError("锁文件不安全")
        os.fchmod(fd, 0o600)
        try:
            _acquire_file_lock(fd, fcntl.LOCK_EX, 15.0 if blocking else 0.0)
        except BlockingIOError:
            raise ServiceError("其他操作正在进行，请稍后重试" if blocking else "服务实例正在运行或切换") from None
        yield
    finally:
        os.close(fd)


def _is_instance_lock_held(paths: RuntimePaths) -> bool:
    """Non-blocking probe to detect if an active daemon holds instance.lock."""
    lock_path = paths.state_dir.expanduser().resolve() / "instance.lock"
    if not lock_path.exists():
        return False
    try:
        fd = os.open(lock_path, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return False
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(fd, fcntl.LOCK_UN)
            return False
        except BlockingIOError:
            return True
    finally:
        os.close(fd)


def _port_bindable(port: int) -> bool:
    if port == 0:
        return True
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(("127.0.0.1", int(port)))
        return True
    except OSError:
        return False
    finally:
        sock.close()


def _reap_spawned(pid: int) -> None:
    proc = _SPAWNED_CHILDREN.pop(pid, None)
    if proc is not None:
        try:
            proc.wait(timeout=1.0)
        except Exception:
            pass
    try:
        os.waitpid(pid, os.WNOHANG)
    except ChildProcessError:
        pass


_PS_LINE_RE = re.compile(
    r"^\s*(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+?)\s*$"
)


def _macos_process_ticks(pid: int, paths: RuntimePaths) -> Optional[int]:
    """Verify PID ownership, command line, and start timestamp via `ps` on non-/proc POSIX hosts (macOS)."""
    try:
        proc = subprocess.run(
            ["ps", "-p", str(pid), "-o", "uid=,lstart=,args="],
            capture_output=True,
            text=True,
            timeout=2.0,
            env={**os.environ, "LC_ALL": "C"},
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    lines = [ln for ln in (proc.stdout or "").splitlines() if ln.strip()]
    if not lines:
        return None
    m = _PS_LINE_RE.match(lines[0])
    if not m:
        return None
    uid_str, lstart_str, args_str = m.group(1), m.group(2), m.group(3)
    try:
        if int(uid_str) != os.getuid():
            return None
    except ValueError:
        return None

    try:
        argv = shlex.split(args_str)
    except ValueError:
        argv = args_str.split()
    state_dir_str = str(paths.state_dir.expanduser().resolve())
    expected_tail = ["-EB", str(ENTRY), "_serve", "--state-dir", state_dir_str]
    if len(argv) < len(expected_tail) + 1:
        return None
    tail = argv[1:]
    if len(tail) == len(expected_tail) + 2 and tail[-2] == "--port" and tail[-1].isdigit():
        tail = tail[:-2]
    if len(tail) != len(expected_tail):
        return None
    if tail[0] != "-EB" or tail[2:] != expected_tail[2:]:
        return None
    try:
        entry_match = tail[1] == str(ENTRY) or Path(tail[1]).resolve() == ENTRY
    except OSError:
        entry_match = tail[1] == str(ENTRY)
    if not entry_match:
        return None

    norm_lstart = " ".join(lstart_str.split())
    try:
        dt = datetime.strptime(norm_lstart, "%a %b %d %H:%M:%S %Y").replace(tzinfo=timezone.utc)
        ts = int(dt.timestamp())
        return ts if ts > 0 else 1
    except ValueError:
        return int(hashlib.sha256(norm_lstart.encode("utf-8")).hexdigest()[:12], 16) or 1


def process_ticks(pid: int, paths: RuntimePaths) -> Optional[int]:
    """Verify UID, interpreter identity, cmdline, and start ticks/timestamp for our _serve daemon."""
    if type(pid) is not int or pid <= 1:
        return None
    if Path("/proc").is_dir():
        try:
            proc = Path("/proc") / str(pid)
            if proc.stat().st_uid != os.getuid():
                return None
            fields = (proc / "stat").read_text(encoding="utf-8").rsplit(")", 1)[1].split()
            if fields[0] in ("Z", "X"):
                return None
            args = (proc / "cmdline").read_bytes().rstrip(b"\0").split(b"\0")
            # Match interpreter via real executable inode so `python3` vs `python3.12` both pass
            expected_tail = [
                b"-EB",
                os.fsencode(ENTRY),
                b"_serve",
                b"--state-dir",
                os.fsencode(paths.state_dir.expanduser().resolve()),
            ]
            if len(args) < len(expected_tail) + 1:
                return None
            tail = args[1:]
            # Allow optional --port <N> for rollback launches
            if len(tail) == len(expected_tail) + 2 and tail[-2] == b"--port" and tail[-1].isdigit():
                tail = tail[:-2]
            if tail != expected_tail:
                return None
            try:
                if not os.path.samefile(proc / "exe", sys.executable):
                    # Also allow resolved symlink match across venv / pyenv shims
                    if Path(os.readlink(proc / "exe")).resolve() != Path(sys.executable).resolve():
                        return None
            except OSError:
                return None
            return int(fields[19])
        except (OSError, IndexError, ValueError):
            return None

    # Non-Linux fallback (macOS / Darwin): verify UID, start time, and command line via `ps`
    # so PID reuse after an unexpected exit can never signal an unrelated process.
    return _macos_process_ticks(pid, paths)


def runtime_record(paths: RuntimePaths) -> Optional[Dict[str, Any]]:
    try:
        root = _private_state_dir(paths, create=False)
        val = _read_json(root / "runtime.json", private=True)
        if not isinstance(val, dict):
            return None
        if (
            type(val.get("pid")) is not int
            or type(val.get("ticks")) is not int
            or val["ticks"] <= 0
            or val.get("state_dir") != str(paths.state_dir.expanduser().resolve())
            or not isinstance(val.get("instance_id"), str)
            or not HEX64.fullmatch(val["instance_id"])
            or val.get("host") != "127.0.0.1"
            or type(val.get("port")) is not int
            or not (1024 <= val["port"] <= 65535)
            or type(val.get("started_at")) not in (int, float)
            or not (0 < val["started_at"] < 10**12)
        ):
            return None
        return val
    except (OSError, ValueError, ServiceError):
        return None


def verified_record(paths: RuntimePaths) -> Optional[Dict[str, Any]]:
    rec = runtime_record(paths)
    if not rec:
        return None
    ticks = process_ticks(rec["pid"], paths)
    return rec if ticks is not None and ticks == rec["ticks"] else None


def probe_health(record: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    challenge = secrets.token_hex(16)
    conn = http.client.HTTPConnection("127.0.0.1", int(record["port"]), timeout=0.8)
    try:
        conn.request("GET", f"/health?challenge={challenge}", headers={"Accept": "application/json"})
        resp = conn.getresponse()
        if resp.status != 200:
            return None
        body = resp.read(1025)
        if len(body) > 1024:
            return None
        payload = json.loads(body.decode("utf-8"))
        if not isinstance(payload, dict):
            return None
        proof = payload.get("proof")
        expected = hmac.new(
            record["instance_id"].encode("ascii"),
            challenge.encode("ascii"),
            hashlib.sha256,
        ).hexdigest()
        if not (isinstance(proof, str) and hmac.compare_digest(proof, expected)):
            return None
        return payload
    except (OSError, ValueError, http.client.HTTPException):
        return None
    finally:
        conn.close()


def probe(record: Dict[str, Any]) -> bool:
    return probe_health(record) is not None


def is_dispatcher_active(paths: RuntimePaths) -> bool:
    """Return True only when a verified live daemon for `paths.state_dir` confirms an active dispatcher."""
    rec = verified_record(paths)
    if not rec:
        return False
    health = probe_health(rec)
    if not health or verified_record(paths) != rec:
        return False
    return health.get("dispatcher_active") is True


def request_daemon_cancel(
    paths: RuntimePaths,
    run_id: str,
    *,
    reason: Optional[str] = None,
    timeout: float = 5.0,
) -> Optional[Tuple[int, Dict[str, Any]]]:
    """Route a CLI cancel through the verified live daemon so queued/running local steps stop immediately.

    Returns:
      - `None` ONLY when no live daemon is reachable and no cancel request was sent.
      - `(http_status, parsed_json_body)` when the daemon returned a valid JSON receipt.
      - `(0, {"ok": False, "outcome": "unknown", "error": ...})` when the request was already
        transmitted to a live daemon but the response timed out, disconnected, or was truncated/invalid.
    """
    rec = verified_record(paths)
    if not rec:
        return None
    health = probe_health(rec)
    if not health or verified_record(paths) != rec:
        return None
    api_token = rec.get("api_token")
    if not isinstance(api_token, str) or not api_token.strip():
        return None
    body_obj: Dict[str, Any] = {"compact": True}
    if reason is not None:
        body_obj["reason"] = reason
    payload = json.dumps(body_obj, ensure_ascii=False).encode("utf-8")
    conn = http.client.HTTPConnection("127.0.0.1", int(rec["port"]), timeout=timeout)
    request_sent = False
    try:
        conn.connect()
        conn.request(
            "POST",
            f"/api/runs/{run_id}/cancel",
            body=payload,
            headers={
                "Content-Type": "application/json",
                "Accept": "application/json",
                "Authorization": f"Bearer {api_token.strip()}",
            },
        )
        request_sent = True
        resp = conn.getresponse()
        # Cap generous ceiling (4 MiB) so even non-compact responses won't silently truncate,
        # and detect truncation explicitly instead of returning corrupt JSON.
        max_bytes = 4 * 1024 * 1024
        raw_bytes = resp.read(max_bytes + 1)
        if len(raw_bytes) > max_bytes:
            return 0, {
                "ok": False,
                "outcome": "unknown",
                "error": f"daemon cancel response exceeded {max_bytes} bytes",
            }
        raw = raw_bytes.decode("utf-8", "replace")
        try:
            data = json.loads(raw) if raw else {}
        except ValueError as exc:
            return 0, {
                "ok": False,
                "outcome": "unknown",
                "error": f"daemon cancel response JSON decode failed: {exc}",
            }
        if not isinstance(data, dict):
            return 0, {
                "ok": False,
                "outcome": "unknown",
                "error": f"unexpected daemon cancel payload type: {type(data).__name__}",
            }
        return int(resp.status), data
    except (OSError, http.client.HTTPException) as exc:
        if not request_sent:
            return None
        return 0, {
            "ok": False,
            "outcome": "unknown",
            "error": f"daemon cancel receipt lost after send: {exc}",
        }
    finally:
        conn.close()


def _remove_record(paths: RuntimePaths, instance_id: str) -> None:
    rec = runtime_record(paths)
    if rec and rec["instance_id"] == instance_id:
        try:
            (paths.state_dir.expanduser().resolve() / "runtime.json").unlink(missing_ok=True)
        except OSError:
            pass


def _save_last_good(paths: RuntimePaths, port: int) -> None:
    try:
        root = _private_state_dir(paths, create=True)
        _write_json(root / "last_good.json", {"port": int(port), "saved_at": time.time()})
    except (OSError, ServiceError):
        pass


def _load_last_good_port(paths: RuntimePaths) -> Optional[int]:
    try:
        root = _private_state_dir(paths, create=False)
        data = _read_json(root / "last_good.json", private=True)
        if isinstance(data, dict) and isinstance(data.get("port"), int):
            p = data["port"]
            if p == 0 or 1024 <= p <= 65535:
                return p
    except (OSError, ValueError, ServiceError):
        pass
    return None


def _hub_port(collie_dir: Path) -> Optional[int]:
    try:
        fd = os.open(collie_dir / "addr", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "r", encoding="ascii") as fh:
            info = os.fstat(fh.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
                return None
            raw = fh.read(257)
            if len(raw) > 256:
                return None
            addr = raw.strip()
        m = re.fullmatch(r"127\.0\.0\.1:([0-9]{1,5})", addr)
        if not m:
            return None
        p = int(m.group(1))
        return p if 1024 <= p <= 65535 else None
    except (OSError, ValueError):
        return None


def refresh_hub_cache(paths: RuntimePaths) -> None:
    port = _hub_port(paths.collie_dir)
    if port is None:
        return
    try:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=0.6)
        try:
            conn.request("GET", "/api/super/plugins?refresh=1", headers={"Accept": "application/json"})
            resp = conn.getresponse()
            resp.read(1024)
        finally:
            conn.close()
    except (OSError, ValueError, http.client.HTTPException):
        pass


def build_status(paths: Optional[RuntimePaths] = None) -> Tuple[Dict[str, Any], int]:
    resolved = paths or resolve_paths()
    try:
        cfg = load_config(resolved)
    except ConfigError as exc:
        return (
            {
                "state": "error",
                "summary": f"配置错误：{exc}",
                "error": str(exc),
                "version": __version__,
            },
            1,
        )

    specs, wf_errors = discover_workflows(
        cfg.workflows_dir,
        default_worker_kind=cfg.default_worker_kind,
        default_effort=cfg.default_effort,
        default_timeout_sec=cfg.default_timeout_sec,
    )

    try:
        stats = WorkflowStore(resolved.db_path).summary_stats_readonly()
    except Exception as exc:
        return (
            {
                "state": "error",
                "summary": f"状态库异常：{exc}",
                "error": str(exc),
                "version": __version__,
            },
            1,
        )

    cli_ready = resolved.cli_bin.is_file() and os.access(str(resolved.cli_bin), os.X_OK)
    record = verified_record(resolved)
    daemon_ok = False
    daemon_broken = False
    lock_orphaned = False
    health: Optional[Dict[str, Any]] = None
    if record:
        health = probe_health(record)
        if health and verified_record(resolved) == record:
            daemon_ok = True
        else:
            daemon_broken = True
    elif _is_instance_lock_held(resolved):
        lock_orphaned = True

    parts = []
    if daemon_ok and record:
        parts.append(f"运行中 127.0.0.1:{record['port']}")
    elif daemon_broken:
        parts.append("Web 进程校验失败")
    elif lock_orphaned:
        parts.append("运行记录损坏或进程失管")
    else:
        parts.append("Web 服务未启动")
    parts.append(f"{len(specs)} 个工作流")
    parts.append(f"活跃 Run {stats['active_runs']}")
    parts.append(f"待拍板卡点 {stats['waiting_gates']}")
    if stats["timed_out_steps"] > 0:
        parts.append(f"超时步骤 {stats['timed_out_steps']}")
    if wf_errors:
        parts.append(f"异常定义 {len(wf_errors)}")

    payload: Dict[str, Any] = {
        "version": __version__,
        "workflows_dir": str(cfg.workflows_dir),
        "workflow_count": len(specs),
        "invalid_workflow_count": len(wf_errors),
        "cli_ready": cli_ready,
        "cli_path": str(resolved.cli_bin),
        "active_runs": stats["active_runs"],
        "running_runs": stats["running_runs"],
        "waiting_gate_runs": stats["waiting_gate_runs"],
        "waiting_gates": stats["waiting_gates"],
        "paused_runs": stats["paused_runs"],
        "completed_runs": stats["completed_runs"],
        "failed_runs": stats["failed_runs"],
        "total_runs": stats["total_runs"],
        "timed_out_steps": stats["timed_out_steps"],
        "configured_port": cfg.port,
        "summary": " · ".join(parts),
    }

    if wf_errors:
        payload["state"] = "error"
        payload["error"] = f"{len(wf_errors)} 个工作流 YAML 校验失败"
        payload["invalid_workflows"] = wf_errors
        if daemon_ok and record:
            payload["pid"] = record["pid"]
            payload["port"] = record["port"]
            payload["uptime_sec"] = max(0, int(time.time() - record["started_at"]))
            payload["web_url"] = f"http://127.0.0.1:{record['port']}/"
        return payload, 1

    if daemon_broken:
        payload["state"] = "error"
        payload["error"] = "Web 服务进程仍在，但健康探针校验失败"
        return payload, 1

    if lock_orphaned:
        payload["state"] = "error"
        payload["error"] = "实例锁被占用但 runtime.json 缺失或损坏，请检查残留进程"
        return payload, 1

    if daemon_ok and record:
        payload["state"] = "running"
        payload["pid"] = record["pid"]
        payload["port"] = record["port"]
        payload["uptime_sec"] = max(0, int(time.time() - record["started_at"]))
        payload["web_url"] = f"http://127.0.0.1:{record['port']}/"
        if health is not None:
            payload["dispatcher_active"] = bool(health.get("dispatcher_active") is True)
        return payload, 0

    payload["state"] = "stopped"
    return payload, 3


def serve_foreground(paths: RuntimePaths, *, port_override: Optional[int] = None) -> None:
    from workflow_runner.server import serve

    ensure_runtime_dirs(paths)
    ensure_default_config(paths)
    cfg = load_config(paths)
    WorkflowStore(paths.db_path).init_db()
    listen_port = cfg.port if port_override is None else int(port_override)

    with _lock(paths, "instance.lock", blocking=False):
        instance_id = secrets.token_hex(32)
        api_token = secrets.token_hex(32)

        def _terminate(*_: Any) -> None:
            raise SystemExit(0)

        signal.signal(signal.SIGTERM, _terminate)
        signal.signal(signal.SIGINT, _terminate)

        def _on_ready(bound_port: int) -> None:
            ticks = process_ticks(os.getpid(), paths)
            if ticks is None:
                raise ServiceError("进程身份校验失败")
            _write_json(
                paths.state_dir.expanduser().resolve() / "runtime.json",
                {
                    "pid": os.getpid(),
                    "ticks": ticks,
                    "instance_id": instance_id,
                    "api_token": api_token,
                    "state_dir": str(paths.state_dir.expanduser().resolve()),
                    "host": "127.0.0.1",
                    "port": int(bound_port),
                    "started_at": time.time(),
                },
            )
            _save_last_good(paths, int(bound_port))

        try:
            serve(
                paths=paths,
                port=listen_port,
                instance_id=instance_id,
                api_token=api_token,
                ready=_on_ready,
            )
        finally:
            _remove_record(paths, instance_id)


def _start(paths: RuntimePaths, *, port_override: Optional[int] = None) -> Dict[str, Any]:
    ensure_runtime_dirs(paths)
    ensure_default_config(paths)
    cfg = load_config(paths)
    WorkflowStore(paths.db_path).init_db()
    target_port = cfg.port if port_override is None else int(port_override)

    rec = verified_record(paths)
    if rec:
        if probe(rec) and verified_record(paths) == rec:
            return rec
        raise ServiceError("已有进程未通过入口校验，请先停止")

    with _lock(paths, "instance.lock", blocking=False):
        pass

    if target_port != 0 and not _port_bindable(target_port):
        raise ServiceError(f"端口 127.0.0.1:{target_port} 已被占用，无法启动服务")

    cmd = [
        sys.executable,
        "-EB",
        str(ENTRY),
        "_serve",
        "--state-dir",
        str(paths.state_dir.expanduser().resolve()),
    ]
    if port_override is not None:
        cmd.extend(["--port", str(int(port_override))])

    log_path = paths.log_file
    fd = os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(fd, "ab", buffering=0) as log:
        info = os.fstat(log.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
            raise ServiceError("日志文件不安全")
        os.fchmod(log.fileno(), 0o600)
        child = subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=log,
            start_new_session=True,
        )

    deadline = time.monotonic() + 8.0
    while child.poll() is None and time.monotonic() < deadline:
        rec = verified_record(paths)
        if rec and rec["pid"] == child.pid and probe(rec) and verified_record(paths) == rec:
            _SPAWNED_CHILDREN[child.pid] = child
            refresh_hub_cache(paths)
            return rec
        time.sleep(0.05)

    if child.poll() is None:
        child.kill()
    child.wait()
    raise ServiceError(f"Workflow Runner Web 服务启动失败（端口 {target_port}），请检查端口占用与日志")


def _stop(paths: RuntimePaths) -> None:
    rec = verified_record(paths)
    if rec is None:
        try:
            with _lock(paths, "instance.lock", blocking=False):
                pass
        except ServiceError:
            raise
        refresh_hub_cache(paths)
        return

    pid = rec["pid"]
    if hasattr(os, "pidfd_open") and hasattr(signal, "pidfd_send_signal"):
        try:
            pfd = os.pidfd_open(pid)
        except ProcessLookupError:
            _reap_spawned(pid)
            _remove_record(paths, rec["instance_id"])
            refresh_hub_cache(paths)
            return
        try:
            waiter = select.poll()
            waiter.register(pfd, select.POLLIN)
            if verified_record(paths) != rec:
                if waiter.poll(0):
                    _reap_spawned(pid)
                    _remove_record(paths, rec["instance_id"])
                    refresh_hub_cache(paths)
                    return
                raise ServiceError("进程身份已变化，请重试")
            try:
                signal.pidfd_send_signal(pfd, signal.SIGTERM)
            except ProcessLookupError:
                pass
            if not waiter.poll(5000):
                raise ServiceError("服务尚未退出，保留运行记录")
            _reap_spawned(pid)
            _remove_record(paths, rec["instance_id"])
        finally:
            os.close(pfd)
    else:
        if verified_record(paths) != rec:
            raise ServiceError("进程身份已变化，请重试")
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            _reap_spawned(pid)
            _remove_record(paths, rec["instance_id"])
            refresh_hub_cache(paths)
            return
        deadline = time.monotonic() + 5.0
        exited = False
        while time.monotonic() < deadline:
            cur_ticks = process_ticks(pid, paths)
            if cur_ticks is None or cur_ticks != rec["ticks"]:
                exited = True
                break
            time.sleep(0.05)
        if not exited:
            raise ServiceError("服务尚未退出，保留运行记录")
        _reap_spawned(pid)
        _remove_record(paths, rec["instance_id"])

    refresh_hub_cache(paths)


def _remove_owned_cli_wrapper(cli_bin: Path, plugin_dir: Path) -> bool:
    """Safely remove `~/.local/bin/collie-wf` ONLY if it is owned by this plugin."""
    try:
        st = cli_bin.lstat()
    except FileNotFoundError:
        return False
    except OSError:
        return False

    expected_cli = (plugin_dir / "wf_cli.py").resolve()
    if stat.S_ISLNK(st.st_mode):
        try:
            target = cli_bin.resolve()
        except OSError:
            return False
        if target != expected_cli:
            return False
        try:
            cli_bin.unlink()
            return True
        except OSError:
            return False

    if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_size > 4096:
        return False
    try:
        fd = os.open(cli_bin, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return False
    try:
        with os.fdopen(fd, "r", encoding="utf-8", errors="replace") as fh:
            content = fh.read(4097)
    except OSError:
        return False
    if "plugins/workflow-runner/wf_cli.py" not in content and str(expected_cli) not in content:
        return False
    try:
        cli_bin.unlink()
        return True
    except OSError:
        return False


def _uninstall(paths: RuntimePaths) -> Dict[str, Any]:
    """Stop daemon cleanly and remove plugin-owned CLI wrapper while preserving user workflows & state."""
    stopped = False
    try:
        _stop(paths)
        stopped = True
    except ServiceError:
        stopped = False
    cli_removed = _remove_owned_cli_wrapper(paths.cli_bin, _ROOT)
    return {
        "stopped": stopped,
        "cli_removed": cli_removed,
        "cli_bin": str(paths.cli_bin),
    }


def control(paths: RuntimePaths, action: str) -> Optional[Dict[str, Any]]:
    with _lock(paths, "control.lock"):
        if action == "uninstall":
            return _uninstall(paths)
        if action == "restart":
            new_cfg = load_config(paths)
            old_rec = verified_record(paths)
            old_healthy = bool(old_rec and probe(old_rec))
            fallback_port = (
                int(old_rec["port"])
                if old_healthy and old_rec
                else _load_last_good_port(paths)
            )

            # Pre-check new port BEFORE stopping the healthy old daemon!
            if (
                old_healthy
                and old_rec is not None
                and new_cfg.port != 0
                and new_cfg.port != int(old_rec["port"])
                and not _port_bindable(new_cfg.port)
            ):
                raise ServiceError(
                    f"目标端口 127.0.0.1:{new_cfg.port} 已被占用，已中止重启并保留原运行实例 (127.0.0.1:{old_rec['port']})"
                )

            _stop(paths)
            try:
                return _start(paths)
            except Exception as start_exc:
                # Roll back to previous working port if we had a healthy instance
                if old_healthy and fallback_port is not None:
                    try:
                        restored = _start(paths, port_override=fallback_port)
                    except Exception as rb_exc:
                        raise ServiceError(
                            f"新配置启动失败（{start_exc}），且回退恢复旧实例失败（{rb_exc}）"
                        ) from start_exc
                    raise ServiceError(
                        f"新配置启动失败（{start_exc}），已自动回退恢复旧实例于 127.0.0.1:{restored['port']}"
                    ) from start_exc
                raise

        if action == "stop":
            _stop(paths)
            return None
        if action == "start":
            return _start(paths)
    return None


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Collie Workflow Runner Web Service")
    parser.add_argument("action", choices=("start", "stop", "restart", "status", "uninstall", "_serve"))
    parser.add_argument("--state-dir", type=Path, default=None)
    parser.add_argument("--port", type=int, default=None)
    args = parser.parse_args(argv)

    paths = resolve_paths(state_dir=args.state_dir) if args.state_dir else resolve_paths()
    try:
        if args.action == "status":
            payload, code = build_status(paths)
            print(json.dumps(payload, ensure_ascii=False))
            return code
        if args.action == "_serve":
            serve_foreground(paths, port_override=args.port)
            return 0
        rec = control(paths, args.action)
        if args.action == "uninstall":
            print(json.dumps({"ok": True, "action": "uninstall", **(rec or {})}, ensure_ascii=False))
        elif rec:
            print(
                json.dumps(
                    {
                        "ok": True,
                        "action": args.action,
                        "pid": rec["pid"],
                        "port": rec["port"],
                        "web_url": f"http://127.0.0.1:{rec['port']}/",
                    },
                    ensure_ascii=False,
                )
            )
        else:
            print(json.dumps({"ok": True, "action": args.action}, ensure_ascii=False))
        return 0
    except (ServiceError, ConfigError) as exc:
        print(str(exc), file=sys.stderr)
        return 1
    except Exception as exc:
        print(f"Workflow Runner 服务操作失败: {exc.__class__.__name__}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

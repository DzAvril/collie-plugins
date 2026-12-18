#!/usr/bin/env python3
"""青青草原（collie-pasture）Linux 生命周期管理：锁防重入，pidfd 防 PID 复用，仅绑定 127.0.0.1。"""

from __future__ import annotations

import argparse
from contextlib import contextmanager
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
import signal
import stat
import subprocess
import sys
import time

PLUGIN = "collie-pasture"
VERSION = "0.4.0"
ENTRY = Path(__file__).resolve()
DEFAULTS = {
    "host": "127.0.0.1",
    "port": 0,
    "default_view": "topic",
}
HEX64 = re.compile(r"[0-9a-f]{64}\Z")


class ServiceError(Exception):
    """仅包含可公开的固定错误说明。"""


def collie_root() -> Path:
    return Path(
        os.environ.get("COLLIE_DIR") or os.environ.get("COLLIE_HOME") or Path.home() / ".collie"
    ).expanduser().resolve()


def data_root(collie_dir: Path) -> Path:
    return collie_dir.resolve() / PLUGIN


def _private_dir(collie_dir: Path, create: bool = False) -> Path:
    root = data_root(collie_dir)
    if create:
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = root.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
        raise ServiceError("插件目录不安全")
    if create:
        root.chmod(0o700)
    elif info.st_mode & 0o077:
        raise ServiceError("插件目录权限不安全")
    return root


def _read_json(path: Path, *, private: bool = False):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "r", encoding="utf-8") as file:
        info = os.fstat(file.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
            raise ServiceError("插件文件不安全")
        if private and stat.S_IMODE(info.st_mode) != 0o600:
            raise ServiceError("运行记录权限不安全")
        content = file.read(65537)
        if len(content) > 65536:
            raise ServiceError("插件文件过大")
        return json.loads(content)


def _write_json(path: Path, value: dict) -> None:
    temporary = path.with_name("." + path.name + "." + secrets.token_hex(8))
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            json.dump(value, file, ensure_ascii=False)
            file.write("\n")
            file.flush()
            os.fsync(file.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def load_config(collie_dir: Path) -> dict:
    """读取插件配置，不读取 Collie 凭据或其他插件数据。"""
    try:
        _private_dir(collie_dir)
        path = data_root(collie_dir) / "config.json"
        value = _read_json(path)
    except FileNotFoundError:
        value = {}
    except (OSError, ValueError, ServiceError):
        raise ServiceError("配置读取失败") from None
    if not isinstance(value, dict) or set(value) - DEFAULTS.keys():
        raise ServiceError("配置字段无效")
    config = DEFAULTS | value
    if config["host"] != "127.0.0.1":
        raise ServiceError("仅允许监听 127.0.0.1")
    port = config["port"]
    if type(port) is not int or (port != 0 and not 1024 <= port <= 65535):
        raise ServiceError("监听端口无效（需为 0 或 1024–65535）")
    if config["default_view"] not in ("topic", "machine"):
        raise ServiceError("默认分区模式无效")
    return config


def acquire_file_lock(fd: int, mode: int, timeout: float) -> None:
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
def lock(collie_dir: Path, name: str, *, blocking: bool = True):
    root = _private_dir(collie_dir, create=True)
    fd = os.open(root / name, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
            raise ServiceError("锁文件不安全")
        os.fchmod(fd, 0o600)
        try:
            acquire_file_lock(fd, fcntl.LOCK_EX, 20 if blocking else 0)
        except BlockingIOError:
            raise ServiceError("其他操作仍在处理，请稍后重试" if blocking else "服务正在启动或退出") from None
        yield
    finally:
        os.close(fd)


def initialize(collie_dir: Path) -> None:
    with lock(collie_dir, "control.lock"):
        root = _private_dir(collie_dir)
        try:
            fd = os.open(root / "config.json", os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        except FileExistsError:
            load_config(collie_dir)
        else:
            with os.fdopen(fd, "w", encoding="utf-8") as file:
                json.dump(DEFAULTS, file, ensure_ascii=False)
                file.write("\n")


def process_ticks(pid: int, collie_dir: Path) -> int | None:
    """完整匹配 UID、脚本、运行模式、数据目录与启动时刻。"""
    if type(pid) is not int or pid <= 1:
        return None
    try:
        proc = Path("/proc") / str(pid)
        if proc.stat().st_uid != os.getuid():
            return None
        fields = (proc / "stat").read_text().rsplit(")", 1)[1].split()
        if fields[0] in ("Z", "X"):
            return None
        args = (proc / "cmdline").read_bytes().rstrip(b"\0").split(b"\0")
        expected = [
            os.fsencode(sys.executable),
            b"-EsB",
            os.fsencode(ENTRY),
            b"_serve",
            b"--data-dir",
            os.fsencode(collie_dir.resolve()),
        ]
        if args != expected:
            return None
        return int(fields[19])
    except (OSError, IndexError, ValueError):
        return None


def runtime_record(collie_dir: Path) -> dict | None:
    try:
        root = _private_dir(collie_dir)
        value = _read_json(root / "runtime.json", private=True)
        if not isinstance(value, dict):
            return None
        if (
            type(value.get("pid")) is not int
            or type(value.get("ticks")) is not int
            or value["ticks"] <= 0
            or value.get("data_dir") != str(collie_dir.resolve())
            or not isinstance(value.get("instance_id"), str)
            or not HEX64.fullmatch(value["instance_id"])
            or value.get("host") != "127.0.0.1"
            or type(value.get("port")) is not int
            or not 1024 <= value["port"] <= 65535
            or type(value.get("started_at")) not in (int, float)
            or not 0 < value["started_at"] < 10**12
        ):
            return None
        return value
    except (OSError, ValueError, ServiceError):
        return None


def verified_record(collie_dir: Path) -> dict | None:
    record = runtime_record(collie_dir)
    return record if record and process_ticks(record["pid"], collie_dir) == record["ticks"] else None


def probe(record: dict) -> bool:
    challenge = secrets.token_hex(16)
    connection = http.client.HTTPConnection("127.0.0.1", record["port"], timeout=0.5)
    try:
        connection.request("GET", "/health?challenge=" + challenge, headers={"Accept": "application/json"})
        response = connection.getresponse()
        if response.status != 200:
            return False
        body = response.read(1025)
        if len(body) > 1024:
            return False
        payload = json.loads(body)
        proof = payload.get("proof") if isinstance(payload, dict) else None
        expected = hmac.new(
            record["instance_id"].encode("ascii"),
            challenge.encode("ascii"),
            hashlib.sha256,
        ).hexdigest()
        return isinstance(proof, str) and hmac.compare_digest(proof, expected)
    except (OSError, ValueError, http.client.HTTPException):
        return False
    finally:
        connection.close()


def status(collie_dir: Path) -> tuple[dict, int]:
    record = verified_record(collie_dir)
    base = {"version": VERSION}
    if record:
        if probe(record) and verified_record(collie_dir) == record:
            return (
                base
                | {
                    "state": "running",
                    "summary": f'青青草原已就绪 · 本机 127.0.0.1:{record["port"]}',
                    "pid": record["pid"],
                    "uptime_sec": max(0, int(time.time() - record["started_at"])),
                    "web_url": f'http://127.0.0.1:{record["port"]}/',
                },
                0,
            )
        return (
            base
            | {
                "state": "error",
                "summary": "服务进程仍在，入口校验失败",
                "error": "健康或实例校验失败",
            },
            1,
        )
    try:
        load_config(collie_dir)
    except ServiceError as error:
        return base | {"state": "error", "summary": str(error), "error": str(error)}, 1
    return base | {"state": "stopped", "summary": "青青草原未启动"}, 3


def _remove_record(collie_dir: Path, instance_id: str) -> None:
    record = runtime_record(collie_dir)
    if record and record["instance_id"] == instance_id:
        (data_root(collie_dir) / "runtime.json").unlink(missing_ok=True)


def hub_port(collie_dir: Path) -> int | None:
    """安全读取本机 Hub 的 addr；不跟随符号链接、不读取凭据。"""
    try:
        fd = os.open(collie_dir / "addr", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "r", encoding="ascii") as file:
            info = os.fstat(file.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
                return None
            raw = file.read(257)
            if len(raw) > 256:
                return None
            address = raw.strip()
        match = re.fullmatch(
            r"(?:127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|localhost)?:([0-9]{1,5})",
            address,
            re.I,
        )
        if not match or not 1024 <= int(match[1]) <= 65535:
            return None
        return int(match[1])
    except (OSError, ValueError):
        return None


def refresh_hub_cache(collie_dir: Path) -> None:
    """仅尝试官方只读 GET；未授权即静默放弃，绝不读取或携带凭据。"""
    port = hub_port(collie_dir)
    if port is None:
        return
    try:
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=0.6)
        try:
            connection.request("GET", "/api/super/plugins?refresh=1", headers={"Accept": "application/json"})
            response = connection.getresponse()
            response.read(1024)
        finally:
            connection.close()
    except (OSError, ValueError, http.client.HTTPException):
        pass


def serve_foreground(collie_dir: Path) -> None:
    from server import serve

    config = load_config(collie_dir)
    with lock(collie_dir, "instance.lock", blocking=False):
        instance_id = secrets.token_hex(32)

        def terminate(*_):
            raise SystemExit(0)

        signal.signal(signal.SIGTERM, terminate)
        signal.signal(signal.SIGINT, terminate)

        def ready(bound_port: int):
            ticks = process_ticks(os.getpid(), collie_dir)
            if ticks is None:
                raise ServiceError("进程身份校验失败")
            _write_json(
                data_root(collie_dir) / "runtime.json",
                {
                    "pid": os.getpid(),
                    "ticks": ticks,
                    "instance_id": instance_id,
                    "data_dir": str(collie_dir.resolve()),
                    "host": config["host"],
                    "port": bound_port,
                    "started_at": time.time(),
                },
            )

        try:
            serve(collie_dir, config, instance_id, ready)
        finally:
            _remove_record(collie_dir, instance_id)


def _start(collie_dir: Path) -> None:
    load_config(collie_dir)
    if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
        raise ServiceError("本机不支持安全停止所需的 pidfd")
    record = verified_record(collie_dir)
    if record:
        if probe(record) and verified_record(collie_dir) == record:
            return
        raise ServiceError("已有进程未通过入口校验，请先停止")
    with lock(collie_dir, "instance.lock", blocking=False):
        pass
    log_path = data_root(collie_dir) / "service.log"
    fd = os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(fd, "ab", buffering=0) as log:
        info = os.fstat(log.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
            raise ServiceError("日志文件不安全")
        os.fchmod(log.fileno(), 0o600)
        child = subprocess.Popen(
            [sys.executable, "-EsB", str(ENTRY), "_serve", "--data-dir", str(collie_dir.resolve())],
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=log,
            start_new_session=True,
        )
    deadline = time.monotonic() + 6
    while child.poll() is None and time.monotonic() < deadline:
        record = verified_record(collie_dir)
        if record and record["pid"] == child.pid and probe(record) and verified_record(collie_dir) == record:
            refresh_hub_cache(collie_dir)
            return
        time.sleep(0.05)
    if child.poll() is None:
        child.kill()
    child.wait()
    raise ServiceError("青青草原启动失败，请检查端口与插件日志")


def _stop(collie_dir: Path) -> None:
    record = verified_record(collie_dir)
    if record is None:
        with lock(collie_dir, "instance.lock", blocking=False):
            pass
        refresh_hub_cache(collie_dir)
        return
    if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
        raise ServiceError("本机不支持安全停止所需的 pidfd")
    try:
        fd = os.pidfd_open(record["pid"])
    except ProcessLookupError:
        _remove_record(collie_dir, record["instance_id"])
        refresh_hub_cache(collie_dir)
        return
    try:
        waiter = select.poll()
        waiter.register(fd, select.POLLIN)
        if verified_record(collie_dir) != record:
            if waiter.poll(0):
                _remove_record(collie_dir, record["instance_id"])
                refresh_hub_cache(collie_dir)
                return
            raise ServiceError("进程身份已变化，请重试")
        try:
            signal.pidfd_send_signal(fd, signal.SIGTERM)
        except ProcessLookupError:
            pass
        if not waiter.poll(5000):
            raise ServiceError("服务尚未退出，保留运行记录")
        _remove_record(collie_dir, record["instance_id"])
    finally:
        os.close(fd)
    refresh_hub_cache(collie_dir)


def control(collie_dir: Path, action: str) -> None:
    with lock(collie_dir, "control.lock"):
        if action == "restart":
            load_config(collie_dir)
        if action in ("stop", "restart"):
            _stop(collie_dir)
        if action in ("start", "restart"):
            _start(collie_dir)


def uninstall(collie_dir: Path, *, purge: bool = False) -> None:
    """Stop any running instance and clean ephemeral runtime files under ${COLLIE_DIR}/collie-pasture/."""
    root = data_root(collie_dir)
    if not root.exists():
        return
    with lock(collie_dir, "control.lock"):
        _stop(collie_dir)
        ephemeral = ("runtime.json", "instance.lock", "service.log")
        targets = ephemeral + (("config.json", "location.json") if purge else ())
        for name in targets:
            path = root / name
            try:
                info = path.lstat()
            except FileNotFoundError:
                continue
            if stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid():
                path.unlink(missing_ok=True)
    # Remove control.lock after releasing it, and remove the plugin data dir if empty
    lock_path = root / "control.lock"
    try:
        info = lock_path.lstat()
        if stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid():
            lock_path.unlink(missing_ok=True)
    except OSError:
        pass
    try:
        root.rmdir()
    except OSError:
        pass


def main() -> int:
    parser = argparse.ArgumentParser(description="Collie 青青草原")
    parser.add_argument("action", choices=("init", "start", "stop", "restart", "uninstall", "status", "_serve"))
    parser.add_argument("--data-dir", type=Path)
    parser.add_argument("--purge", action="store_true", help="卸载时同时清理 config.json 与 location.json")
    args = parser.parse_args()
    collie_dir = (args.data_dir or collie_root()).resolve()
    try:
        if args.action == "status":
            payload, code = status(collie_dir)
            print(json.dumps(payload, ensure_ascii=False))
            return code
        if args.action == "init":
            initialize(collie_dir)
        elif args.action == "uninstall":
            uninstall(collie_dir, purge=args.purge)
        elif args.action == "_serve":
            serve_foreground(collie_dir)
        else:
            control(collie_dir, args.action)
        return 0
    except ServiceError as error:
        print(str(error), file=sys.stderr)
    except Exception:
        print("青青草原操作失败，请检查插件配置与运行环境", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())

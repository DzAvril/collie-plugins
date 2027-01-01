#!/usr/bin/env python3
"""小爱音箱（collie-xiaoai）本机生命周期管理（Linux / macOS）：锁防重入，pidfd/kqueue 防 PID 复用，仅绑定 127.0.0.1。"""

from __future__ import annotations

import argparse
from contextlib import contextmanager
import ctypes
import errno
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
import shutil
import signal
import stat
import struct
import subprocess
import sys
import threading
import time
from typing import Callable


def _load_plugin_version() -> str:
    try:
        meta = json.loads((Path(__file__).resolve().parent / "plugin.json").read_text(encoding="utf-8"))
        ver = str(meta.get("version") or "").strip()
        if ver:
            return ver
    except Exception:
        pass
    return "0.1.0"


PLUGIN = "collie-xiaoai"
VERSION = _load_plugin_version()
ENTRY = Path(__file__).resolve()

DEFAULT_PREFIXES: list[str] = ["帮我问", "请问", "问一下", "问可乐", "可乐", "问狗子"]

DEFAULTS: dict[str, object] = {
    "host": "127.0.0.1",
    "port": 0,
    "prefixes": list(DEFAULT_PREFIXES),
    "poll_interval_ms": 700,
    "dnd_enabled": True,
    "dnd_start": "23:00",
    "dnd_end": "07:30",
    "long_task_ack_sec": 9,
    "long_task_max_wait_sec": 600,
    "max_speak_chars": 250,
    "default_topic": "",
    "speakers": {},
}

HEX64 = re.compile(r"[0-9a-f]{64}\Z")
_HHMM_RE = re.compile(r"^(?:[01]\d|2[0-3]):[0-5]\d\Z")
_VALID_SPEAKER_MODES = frozenset({"prefix", "always"})
_VALID_TTS_MODES = frozenset({"auto", "mina", "miot"})

# macOS (darwin) XNU libproc / sysctl ABI constants
_DARWIN_PROC_PIDTBSDINFO = 3
_DARWIN_PROC_BSDINFO_SIZE = 136
_DARWIN_PBI_STATUS_OFF = 4
_DARWIN_PBI_UID_OFF = 20
_DARWIN_PBI_START_SEC_OFF = 120
_DARWIN_PBI_START_USEC_OFF = 128
_DARWIN_SZOMB = 5
_DARWIN_PROC_PIDPATHINFO_MAXSIZE = 4096
_DARWIN_CTL_KERN = 1
_DARWIN_KERN_PROCARGS2 = 49
_DARWIN_APPLE_PYTHON_FRAMEWORKS = (
    Path("/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/Current/Resources/Python.app/Contents/MacOS/Python"),
    Path("/Applications/Xcode.app/Contents/Developer/Library/Frameworks/Python3.framework/Versions/Current/Resources/Python.app/Contents/MacOS/Python"),
)

_DARWIN_LIB_LOCK = threading.Lock()
_DARWIN_LIBPROC = None
_DARWIN_LIBC = None


def darwin_libproc():
    global _DARWIN_LIBPROC
    if _DARWIN_LIBPROC is not None:
        return _DARWIN_LIBPROC
    with _DARWIN_LIB_LOCK:
        if _DARWIN_LIBPROC is None:
            lib = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
            lib.proc_pidinfo.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
            lib.proc_pidinfo.restype = ctypes.c_int
            lib.proc_pidpath.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]
            lib.proc_pidpath.restype = ctypes.c_int
            lib.proc_listpids.argtypes = [ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_int]
            lib.proc_listpids.restype = ctypes.c_int
            lib.proc_pidfdinfo.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_void_p, ctypes.c_int]
            lib.proc_pidfdinfo.restype = ctypes.c_int
            _DARWIN_LIBPROC = lib
    return _DARWIN_LIBPROC


def _darwin_libc():
    global _DARWIN_LIBC
    if _DARWIN_LIBC is not None:
        return _DARWIN_LIBC
    with _DARWIN_LIB_LOCK:
        if _DARWIN_LIBC is None:
            libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
            libc.sysctl.argtypes = [
                ctypes.POINTER(ctypes.c_int),
                ctypes.c_uint,
                ctypes.c_void_p,
                ctypes.POINTER(ctypes.c_size_t),
                ctypes.c_void_p,
                ctypes.c_size_t,
            ]
            libc.sysctl.restype = ctypes.c_int
            _DARWIN_LIBC = libc
    return _DARWIN_LIBC


def darwin_bsdinfo(pid: int) -> tuple[int, int, int] | None:
    if type(pid) is not int or pid <= 0:
        return None
    try:
        lib = darwin_libproc()
        buf = ctypes.create_string_buffer(_DARWIN_PROC_BSDINFO_SIZE)
        got = lib.proc_pidinfo(pid, _DARWIN_PROC_PIDTBSDINFO, 0, buf, _DARWIN_PROC_BSDINFO_SIZE)
        if got < _DARWIN_PROC_BSDINFO_SIZE:
            return None
        raw = buf.raw
        pbi_status, = struct.unpack_from("<I", raw, _DARWIN_PBI_STATUS_OFF)
        pbi_uid, = struct.unpack_from("<I", raw, _DARWIN_PBI_UID_OFF)
        start_sec, start_usec = struct.unpack_from("<QQ", raw, _DARWIN_PBI_START_SEC_OFF)
        start_ticks = start_sec * 1_000_000 + start_usec
        if start_ticks <= 0:
            return None
        return int(pbi_status), int(pbi_uid), int(start_ticks)
    except OSError:
        return None


def darwin_proc_pidpath(pid: int) -> Path | None:
    if type(pid) is not int or pid <= 0:
        return None
    try:
        lib = darwin_libproc()
        buf = ctypes.create_string_buffer(_DARWIN_PROC_PIDPATHINFO_MAXSIZE)
        got = lib.proc_pidpath(pid, buf, _DARWIN_PROC_PIDPATHINFO_MAXSIZE)
        if got <= 0:
            return None
        raw = buf.raw[:got].split(b"\x00", 1)[0]
        if not raw:
            return None
        return Path(os.fsdecode(raw))
    except OSError:
        return None


def _parse_darwin_procargs2(raw: bytes) -> list[bytes] | None:
    if len(raw) < 6:
        return None
    argc, = struct.unpack_from("<i", raw, 0)
    if argc <= 0 or argc > 4096:
        return None
    try:
        end_exec = raw.index(b"\x00", 4)
    except ValueError:
        return None
    pos = end_exec
    while pos < len(raw) and raw[pos] == 0:
        pos += 1
    argv: list[bytes] = []
    for _ in range(argc):
        if pos >= len(raw):
            return None
        try:
            nxt = raw.index(b"\x00", pos)
        except ValueError:
            return None
        argv.append(raw[pos:nxt])
        pos = nxt + 1
    return argv


def _darwin_proc_argv(pid: int) -> list[bytes] | None:
    if type(pid) is not int or pid <= 0:
        return None
    try:
        libc = _darwin_libc()
        mib = (ctypes.c_int * 3)(_DARWIN_CTL_KERN, _DARWIN_KERN_PROCARGS2, pid)
        for _ in range(3):
            size = ctypes.c_size_t(0)
            if libc.sysctl(mib, 3, None, ctypes.byref(size), None, 0) != 0 or size.value < 6:
                return None
            alloc = min(size.value + 64, 4 * 1024 * 1024)
            buf = ctypes.create_string_buffer(alloc)
            out_size = ctypes.c_size_t(alloc)
            ctypes.set_errno(0)
            if libc.sysctl(mib, 3, buf, ctypes.byref(out_size), None, 0) == 0:
                return _parse_darwin_procargs2(buf.raw[: out_size.value])
            if ctypes.get_errno() != errno.ENOMEM:
                return None
    except OSError:
        return None
    return None


def _trusted_exe_stat(path: Path) -> os.stat_result | None:
    try:
        info = path.stat()
    except OSError:
        return None
    if stat.S_ISREG(info.st_mode) and info.st_uid in (0, os.getuid()) and not info.st_mode & 0o022:
        return info
    return None


def _darwin_trusted_python_stats() -> list[os.stat_result]:
    raw_candidates: list[Path] = []
    self_path = darwin_proc_pidpath(os.getpid())
    if self_path is not None:
        raw_candidates.append(self_path)
    if sys.executable:
        raw_candidates.append(Path(sys.executable))
    which_py = shutil.which("python3")
    if which_py:
        p = Path(which_py)
        if p.is_absolute():
            raw_candidates.append(p)
    raw_candidates.extend(
        [
            Path("/opt/homebrew/bin/python3"),
            Path("/usr/local/bin/python3"),
            Path("/usr/bin/python3"),
            *_DARWIN_APPLE_PYTHON_FRAMEWORKS,
        ]
    )

    expanded: list[Path] = []
    seen_paths: set[Path] = set()
    for cand in raw_candidates:
        if cand not in seen_paths:
            seen_paths.add(cand)
            expanded.append(cand)
        try:
            resolved = cand.resolve()
        except OSError:
            continue
        if resolved not in seen_paths:
            seen_paths.add(resolved)
            expanded.append(resolved)
        if resolved.parent.name == "bin":
            fw_app = resolved.parent.parent / "Resources/Python.app/Contents/MacOS/Python"
            if fw_app not in seen_paths:
                seen_paths.add(fw_app)
                expanded.append(fw_app)

    trusted: list[os.stat_result] = []
    seen_files: set[tuple[int, int]] = set()
    for path in expanded:
        info = _trusted_exe_stat(path)
        if info is None:
            continue
        key = (info.st_dev, info.st_ino)
        if key not in seen_files:
            seen_files.add(key)
            trusted.append(info)
    return trusted


class ServiceError(Exception):
    """仅包含可公开的固定错误说明。"""


def collie_root() -> Path:
    return Path(
        os.environ.get("COLLIE_DIR") or os.environ.get("COLLIE_HOME") or Path.home() / ".collie"
    ).expanduser().resolve()


def data_root(collie_dir: Path) -> Path:
    return collie_dir.resolve() / PLUGIN


def session_path(collie_dir: Path) -> Path:
    return data_root(collie_dir) / "mi_session.json"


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
            raise ServiceError("敏感配置文件权限不安全")
        content = file.read(262145)
        if len(content) > 262144:
            raise ServiceError("插件文件过大")
        return json.loads(content)


def _write_json(path: Path, value: dict) -> None:
    temporary = path.with_name("." + path.name + "." + secrets.token_hex(8))
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            json.dump(value, file, ensure_ascii=False, indent=2)
            file.write("\n")
            file.flush()
            os.fsync(file.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def load_session(collie_dir: Path) -> dict | None:
    """Load saved Xiaomi session/passToken from 0600 file. Never stores plaintext passwords."""
    path = session_path(collie_dir)
    if not path.exists():
        return None
    try:
        _private_dir(collie_dir)
        data = _read_json(path, private=True)
        return data if isinstance(data, dict) else None
    except (OSError, ValueError, ServiceError):
        return None


def save_session(collie_dir: Path, data: dict | None) -> None:
    """Persist Xiaomi session/passToken with strict 0600 permissions, stripping any password field."""
    root = _private_dir(collie_dir, create=True)
    path = root / "mi_session.json"
    if data is None:
        path.unlink(missing_ok=True)
        return
    sanitized = {k: v for k, v in data.items() if k.lower() not in ("password", "passwd", "pwd", "hash")}
    _write_json(path, sanitized)


def _validate_prefixes(raw: object) -> list[str]:
    if not isinstance(raw, list):
        raise ServiceError("前缀词必须是列表")
    cleaned: list[str] = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, str):
            raise ServiceError("前缀词必须为文本")
        val = item.strip()
        if not val:
            continue
        if len(val) > 20:
            raise ServiceError("单个前缀词不能超过 20 个字")
        if val not in seen:
            seen.add(val)
            cleaned.append(val)
    if len(cleaned) > 20:
        raise ServiceError("前缀词最多设置 20 个")
    return cleaned


def _validate_speakers(raw: object) -> dict[str, dict]:
    if not isinstance(raw, dict):
        raise ServiceError("音箱配置格式无效")
    if len(raw) > 50:
        raise ServiceError("音箱数量超出上限")
    result: dict[str, dict] = {}
    for dev_id, item in raw.items():
        if not isinstance(dev_id, str) or not dev_id.strip() or len(dev_id) > 128:
            raise ServiceError("音箱标识无效")
        if not isinstance(item, dict):
            raise ServiceError("音箱配置项格式无效")
        enabled = bool(item.get("enabled", False))
        mode = str(item.get("mode") or "prefix").strip().lower()
        if mode not in _VALID_SPEAKER_MODES:
            raise ServiceError("触发模式无效（仅支持 prefix 或 always）")
        tts_mode = str(item.get("tts_mode") or "auto").strip().lower()
        if tts_mode not in _VALID_TTS_MODES:
            tts_mode = "auto"
        alias = str(item.get("alias") or "").strip()[:40]
        result[dev_id.strip()] = {
            "enabled": enabled,
            "mode": mode,
            "tts_mode": tts_mode,
            "alias": alias,
        }
    return result


def validate_config(raw: dict) -> dict:
    if not isinstance(raw, dict):
        raise ServiceError("配置必须为 JSON 对象")
    unknown = set(raw) - DEFAULTS.keys()
    if unknown:
        raise ServiceError("配置包含未知字段")
    config = dict(DEFAULTS)
    config["prefixes"] = list(DEFAULT_PREFIXES)
    config["speakers"] = {}
    config.update(raw)

    if config["host"] != "127.0.0.1":
        raise ServiceError("仅允许监听 127.0.0.1")
    port = config["port"]
    if type(port) is not int or (port != 0 and not 1024 <= port <= 65535):
        raise ServiceError("监听端口无效（需为 0 或 1024–65535）")

    config["prefixes"] = _validate_prefixes(config["prefixes"])

    poll_ms = config["poll_interval_ms"]
    if type(poll_ms) is not int or not 500 <= poll_ms <= 5000:
        raise ServiceError("监听间隔需在 500–5000 毫秒之间")

    if not isinstance(config["dnd_enabled"], bool):
        raise ServiceError("免打扰开关必须为布尔值")
    for key in ("dnd_start", "dnd_end"):
        val = config[key]
        if not isinstance(val, str) or not _HHMM_RE.fullmatch(val.strip()):
            raise ServiceError(f"{key} 格式无效（需为 HH:MM，例如 23:00）")
        config[key] = val.strip()

    ack_sec = config["long_task_ack_sec"]
    if type(ack_sec) is not int or not 5 <= ack_sec <= 30:
        raise ServiceError("长任务等待提示时长需为 5–30 秒")

    max_wait = config["long_task_max_wait_sec"]
    if type(max_wait) is not int or not 60 <= max_wait <= 1800:
        raise ServiceError("长任务最长跟踪时长需为 60–1800 秒")

    max_speak = config["max_speak_chars"]
    if type(max_speak) is not int or not 100 <= max_speak <= 600:
        raise ServiceError("播报字数上限需为 100–600 字")

    default_topic = config["default_topic"]
    if not isinstance(default_topic, str) or len(default_topic.strip()) > 80:
        raise ServiceError("默认话题不能超过 80 个字符")
    config["default_topic"] = default_topic.strip()

    config["speakers"] = _validate_speakers(config["speakers"])
    return config


def load_config(collie_dir: Path, *, require_private: bool = False) -> dict:
    try:
        _private_dir(collie_dir)
        path = data_root(collie_dir) / "config.json"
        value = _read_json(path, private=require_private)
    except FileNotFoundError:
        value = {}
    except ServiceError:
        raise
    except (OSError, ValueError):
        raise ServiceError("配置读取失败") from None
    return validate_config(value)


def save_config(collie_dir: Path, config: dict) -> dict:
    validated = validate_config(config)
    root = _private_dir(collie_dir, create=True)
    _write_json(root / "config.json", validated)
    return validated


def update_config(collie_dir: Path, patch: dict) -> dict:
    with lock(collie_dir, "control.lock"):
        current = load_config(collie_dir)
        merged = current | patch
        return save_config(collie_dir, merged)


def update_config_atomic(collie_dir: Path, mutator: Callable[[dict], dict | None]) -> dict:
    """Atomically read-modify-write config.json while holding control.lock."""
    with lock(collie_dir, "control.lock"):
        current = load_config(collie_dir)
        updated = mutator(current)
        if updated is None:
            return current
        return save_config(collie_dir, updated)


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
        root = _private_dir(collie_dir, create=True)
        cfg_path = root / "config.json"
        if cfg_path.exists():
            cfg = load_config(collie_dir)
            info = cfg_path.lstat()
            if stat.S_IMODE(info.st_mode) != 0o600:
                cfg_path.chmod(0o600)
            _write_json(cfg_path, cfg)
        else:
            _write_json(cfg_path, validate_config({}))


def _process_ticks_darwin(pid: int, collie_dir: Path) -> int | None:
    try:
        bsd1 = darwin_bsdinfo(pid)
        if bsd1 is None:
            return None
        pbi_status, pbi_uid, start_ticks = bsd1
        if pbi_status == _DARWIN_SZOMB or pbi_uid != os.getuid() or start_ticks <= 0:
            return None

        exe_path = darwin_proc_pidpath(pid)
        if exe_path is None:
            return None
        exe_stat = _trusted_exe_stat(exe_path)
        if exe_stat is None:
            return None
        trusted_pythons = _darwin_trusted_python_stats()
        if not any(os.path.samestat(exe_stat, cand) for cand in trusted_pythons):
            return None

        argv = _darwin_proc_argv(pid)
        expected_tail = [
            b"-EsB",
            os.fsencode(ENTRY),
            b"_serve",
            b"--data-dir",
            os.fsencode(collie_dir.resolve()),
        ]
        if argv is None or len(argv) != len(expected_tail) + 1 or argv[1:] != expected_tail:
            return None

        bsd2 = darwin_bsdinfo(pid)
        exe_path2 = darwin_proc_pidpath(pid)
        if bsd2 != bsd1 or exe_path2 is None or not os.path.samestat(exe_path2.stat(), exe_stat):
            return None
        return start_ticks
    except (OSError, ValueError):
        return None


def process_ticks(pid: int, collie_dir: Path) -> int | None:
    if type(pid) is not int or pid <= 1:
        return None
    if sys.platform == "darwin":
        return _process_ticks_darwin(pid, collie_dir)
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
                    "summary": f'小爱音箱已就绪 · 本机 127.0.0.1:{record["port"]}',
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
    return base | {"state": "stopped", "summary": "小爱音箱未启动"}, 3


def _remove_record(collie_dir: Path, instance_id: str) -> None:
    record = runtime_record(collie_dir)
    if record and record["instance_id"] == instance_id:
        (data_root(collie_dir) / "runtime.json").unlink(missing_ok=True)


def hub_port(collie_dir: Path) -> int | None:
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


def _ensure_safe_lifecycle_support() -> None:
    if sys.platform == "darwin":
        if (
            not hasattr(select, "kqueue")
            or not hasattr(select, "KQ_FILTER_PROC")
            or not hasattr(select, "KQ_NOTE_EXIT")
            or darwin_bsdinfo(os.getpid()) is None
            or darwin_proc_pidpath(os.getpid()) is None
        ):
            raise ServiceError("本机 macOS 缺少安全生命周期控制所需的 kqueue/libproc 支持")
        return
    if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
        raise ServiceError("本机不支持安全停止所需的 pidfd")


def _wait_instance_lock_free(collie_dir: Path, timeout: float = 1.0) -> None:
    deadline = time.monotonic() + timeout
    while True:
        try:
            with lock(collie_dir, "instance.lock", blocking=False):
                return
        except ServiceError:
            if time.monotonic() >= deadline:
                return
            time.sleep(0.01)


def _start(collie_dir: Path) -> None:
    root = _private_dir(collie_dir, create=True)
    cfg_path = root / "config.json"
    if not cfg_path.exists():
        _write_json(cfg_path, validate_config({}))
    else:
        load_config(collie_dir)
        if stat.S_IMODE(cfg_path.lstat().st_mode) != 0o600:
            cfg_path.chmod(0o600)

    _ensure_safe_lifecycle_support()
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
    raise ServiceError("小爱音箱服务启动失败，请检查端口与插件日志")


def _stop_darwin(collie_dir: Path, record: dict) -> None:
    _ensure_safe_lifecycle_support()
    pid = record["pid"]
    kq = select.kqueue()
    try:
        ev = select.kevent(
            pid,
            filter=select.KQ_FILTER_PROC,
            flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT,
            fflags=select.KQ_NOTE_EXIT,
        )
        try:
            kq.control([ev], 0, 0)
        except ProcessLookupError:
            _wait_instance_lock_free(collie_dir)
            _remove_record(collie_dir, record["instance_id"])
            refresh_hub_cache(collie_dir)
            return
        if verified_record(collie_dir) != record:
            if kq.control(None, 1, 0):
                _wait_instance_lock_free(collie_dir)
                _remove_record(collie_dir, record["instance_id"])
                refresh_hub_cache(collie_dir)
                return
            raise ServiceError("进程身份已变化，请重试")
        if kq.control(None, 1, 0):
            _wait_instance_lock_free(collie_dir)
            _remove_record(collie_dir, record["instance_id"])
            refresh_hub_cache(collie_dir)
            return
        if process_ticks(pid, collie_dir) != record["ticks"]:
            raise ServiceError("进程身份已变化，请重试")
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        if not kq.control(None, 1, 5.0):
            raise ServiceError("服务尚未退出，保留运行记录")
        _wait_instance_lock_free(collie_dir)
        _remove_record(collie_dir, record["instance_id"])
    finally:
        kq.close()
    refresh_hub_cache(collie_dir)


def _stop(collie_dir: Path) -> None:
    record = verified_record(collie_dir)
    if record is None:
        with lock(collie_dir, "instance.lock", blocking=False):
            pass
        refresh_hub_cache(collie_dir)
        return
    if sys.platform == "darwin":
        _stop_darwin(collie_dir, record)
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
    root = data_root(collie_dir)
    if not root.exists():
        return
    with lock(collie_dir, "control.lock"):
        _stop(collie_dir)
        ephemeral = ("runtime.json", "instance.lock", "service.log")
        targets = ephemeral + (("config.json", "mi_session.json") if purge else ())
        for name in targets:
            path = root / name
            try:
                info = path.lstat()
            except FileNotFoundError:
                continue
            if stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid():
                path.unlink(missing_ok=True)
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
    parser = argparse.ArgumentParser(description="Collie 小爱音箱服务插件")
    parser.add_argument("action", choices=("init", "start", "stop", "restart", "uninstall", "status", "_serve"))
    parser.add_argument("--data-dir", type=Path)
    parser.add_argument("--purge", action="store_true", help="卸载时同时清理配置与登录凭证")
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
        print("小爱音箱服务操作失败，请检查插件配置与运行环境", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())

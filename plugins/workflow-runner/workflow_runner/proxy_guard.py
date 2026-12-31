"""Verify a local Collie reverse proxy using the live OS TCP socket ownership."""

from __future__ import annotations

import json
import os
import pwd
import re
import socket
import stat
import subprocess
import sys
from pathlib import Path
from typing import Optional

PROC_ROOT = Path("/proc")
PROC_NET_TCP = Path("/proc/self/net/tcp")
PROC_NET_TCP6 = Path("/proc/self/net/tcp6")
_ADDR_PORT_RE = re.compile(r"^(?:http://)?127\.0\.0\.1:([0-9]{1,5})/?$", re.I)


def hub_port(collie_dir: Path) -> Optional[int]:
    """Read local Collie Hub loopback port from <collie_dir>/addr safely."""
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
        m = _ADDR_PORT_RE.fullmatch(addr)
        if not m:
            return None
        port = int(m.group(1))
        return port if 1024 <= port <= 65535 else None
    except (OSError, ValueError):
        return None


def _ipv4_hex(address: str) -> str:
    return f"{int.from_bytes(socket.inet_aton(address), sys.byteorder):08X}"


def _ipv6_hex(address: str) -> str:
    raw = socket.inet_pton(socket.AF_INET6, address)
    return "".join(f"{int.from_bytes(raw[i : i + 4], sys.byteorder):08X}" for i in range(0, 16, 4))


def _safe_stat_binary(candidate: Path) -> Optional[os.stat_result]:
    """Validate a candidate collie binary path (regular file or trusted symlink) owned by root or current uid."""
    uid = os.getuid()
    try:
        if not candidate.is_absolute():
            return None
        linfo = candidate.lstat()
        if stat.S_ISLNK(linfo.st_mode):
            if linfo.st_uid not in (0, uid):
                return None
            resolved = candidate.resolve(strict=True)
            info = resolved.lstat()
            parent = resolved.parent
        else:
            info = linfo
            parent = candidate.parent
        if not stat.S_ISREG(info.st_mode):
            return None
        if info.st_uid not in (0, uid) or (info.st_mode & 0o022):
            return None
        pinfo = parent.stat()
        if not stat.S_ISDIR(pinfo.st_mode) or pinfo.st_uid not in (0, uid) or (pinfo.st_mode & 0o022):
            return None
        return info
    except OSError:
        return None


def _read_owner_private_text(path: Path, max_bytes: int = 4096) -> Optional[str]:
    """Safely read an owner-protected regular file without following symlinks."""
    uid = os.getuid()
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    try:
        with os.fdopen(fd, "r", encoding="utf-8") as fh:
            info = os.fstat(fh.fileno())
            if (
                not stat.S_ISREG(info.st_mode)
                or info.st_uid != uid
                or info.st_nlink != 1
                or (info.st_mode & 0o022)
            ):
                return None
            raw = fh.read(max_bytes + 1)
            if len(raw) > max_bytes:
                return None
            return raw
    except (OSError, UnicodeDecodeError):
        return None


def _configured_binary_candidates(collie_dir: Optional[Path]) -> list[Path]:
    """Collect additional trusted collie binary candidates from COLLIE_BIN_DIR / owner-protected metadata."""
    candidates: list[Path] = []
    # 1. Official Collie installer environment overrides
    env_bin = (os.environ.get("COLLIE_BIN") or "").strip()
    if env_bin:
        p = Path(env_bin).expanduser()
        if p.is_absolute():
            candidates.append(p)
    env_bin_dir = (os.environ.get("COLLIE_BIN_DIR") or "").strip()
    if env_bin_dir:
        d = Path(env_bin_dir).expanduser()
        if d.is_absolute():
            candidates.append(d / "collie")

    # 2. Owner-protected install metadata or workflow-runner config under collie_dir
    if collie_dir is not None:
        raw_bin_path = _read_owner_private_text(collie_dir / "bin_path", max_bytes=1024)
        if raw_bin_path:
            line = raw_bin_path.strip().splitlines()[0].strip() if raw_bin_path.strip() else ""
            if line:
                p = Path(line).expanduser()
                if p.is_absolute():
                    candidates.append(p / "collie" if p.is_dir() else p)

        for meta_file in (
            collie_dir / "install.json",
            collie_dir / "workflow-runner" / "config.json",
        ):
            raw_json = _read_owner_private_text(meta_file, max_bytes=16384)
            if not raw_json:
                continue
            try:
                data = json.loads(raw_json)
            except ValueError:
                continue
            if not isinstance(data, dict):
                continue
            for key in ("collie_bin", "hub_bin", "bin_path"):
                val = data.get(key)
                if isinstance(val, str) and val.strip():
                    p = Path(val.strip()).expanduser()
                    if p.is_absolute():
                        candidates.append(p / "collie" if p.is_dir() else p)
            val_dir = data.get("collie_bin_dir") or data.get("bin_dir")
            if isinstance(val_dir, str) and val_dir.strip():
                d = Path(val_dir.strip()).expanduser()
                if d.is_absolute():
                    candidates.append(d / "collie")
    return candidates


def _binaries(collie_dir: Optional[Path] = None) -> list[os.stat_result]:
    home = Path(pwd.getpwuid(os.getuid()).pw_dir)
    trusted: list[os.stat_result] = []
    seen: set[tuple[int, int]] = set()
    candidate_paths: list[Path] = [
        home / ".local/bin/collie",
        Path("/usr/local/bin/collie"),
        Path("/opt/homebrew/bin/collie"),
        Path("/usr/bin/collie"),
    ]
    candidate_paths.extend(_configured_binary_candidates(collie_dir))
    for cand in candidate_paths:
        info = _safe_stat_binary(cand)
        if info is None:
            continue
        key = (info.st_dev, info.st_ino)
        if key not in seen:
            seen.add(key)
            trusted.append(info)
    return trusted


def _candidates(collie_dir: Path):
    preferred: Optional[str] = None
    try:
        fd = os.open(collie_dir / "hub.pid", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        fd = None
    if fd is not None:
        with os.fdopen(fd, "rb") as fh:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
                return
            raw = fh.read(32)
            if len(raw) == 32:
                return
            value = raw.strip()
        if value.isdigit() and len(value) <= 10 and int(value) > 1:
            preferred = str(int(value))
            yield PROC_ROOT / preferred
    for proc in PROC_ROOT.iterdir():
        if proc.name.isdecimal() and proc.name != preferred:
            yield proc


def _sockets(connection: socket.socket, port: int) -> Optional[tuple[int, int]]:
    local, peer = connection.getsockname(), connection.getpeername()
    if local[0] != "127.0.0.1" or peer[0] != local[0]:
        return None
    uid = os.getuid()
    loopback_v4 = _ipv4_hex(local[0])
    any_v4 = _ipv4_hex("0.0.0.0")
    server, client = (f"{loopback_v4}:{p:04X}" for p in (local[1], peer[1]))
    accepted = (server, client, "01")
    outbound = (client, server, "01")
    port_hex = f"{port:04X}"
    tcp_listeners = {
        (f"{loopback_v4}:{port_hex}", f"{any_v4}:0000", "0A"),
        (f"{any_v4}:{port_hex}", f"{any_v4}:0000", "0A"),
    }
    any_v6 = _ipv6_hex("::")
    tcp6_listeners = {
        (f"{any_v6}:{port_hex}", f"{any_v6}:0000", "0A"),
        (f"{_ipv6_hex('::1')}:{port_hex}", f"{any_v6}:0000", "0A"),
        (f"{_ipv6_hex('::ffff:127.0.0.1')}:{port_hex}", f"{any_v6}:0000", "0A"),
    }
    conn_found: dict[tuple[str, str, str], int] = {}
    listeners: list[int] = []
    with PROC_NET_TCP.open(encoding="ascii") as table:
        for line in table:
            row = line.split()
            if len(row) < 10:
                continue
            key = (row[1], row[2], row[3])
            if key in (accepted, outbound):
                if key in conn_found or int(row[7]) != uid or int(row[9]) <= 0:
                    return None
                conn_found[key] = int(row[9])
            elif key in tcp_listeners:
                if int(row[7]) != uid or int(row[9]) <= 0:
                    return None
                listeners.append(int(row[9]))
    try:
        with PROC_NET_TCP6.open(encoding="ascii") as table6:
            for line in table6:
                row = line.split()
                if len(row) < 10:
                    continue
                key = (row[1], row[2], row[3])
                if key in tcp6_listeners:
                    if int(row[7]) != uid or int(row[9]) <= 0:
                        return None
                    listeners.append(int(row[9]))
    except FileNotFoundError:
        pass
    if (
        accepted not in conn_found
        or outbound not in conn_found
        or len(listeners) != 1
        or conn_found[accepted] != os.fstat(connection.fileno()).st_ino
    ):
        return None
    return conn_found[outbound], listeners[0]


def _ticks(proc: Path) -> int:
    fields = (proc / "stat").read_bytes().rsplit(b")", 1)[1].split()
    return 0 if fields[0] in (b"Z", b"X") else int(fields[19])


def _owns(proc: Path, binary: os.stat_result, db: Path, sockets: tuple[int, int]) -> bool:
    ticks = _ticks(proc)
    if ticks <= 0 or proc.stat().st_uid != os.getuid():
        return False
    pending = {f"socket:[{inode}]" for inode in sockets}
    has_db = False
    for fd in (proc / "fd").iterdir():
        try:
            target = os.readlink(fd)
            if target == str(db):
                has_db = fd.samefile(db)
            pending.discard(target)
        except FileNotFoundError:
            continue
        if has_db and not pending:
            return (
                os.path.samestat(binary, (proc / "exe").stat())
                and proc.stat().st_uid == os.getuid()
                and _ticks(proc) == ticks
            )
    return False


def _read_hub_pid(collie_dir: Path) -> Optional[int]:
    try:
        fd = os.open(collie_dir / "hub.pid", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    try:
        with os.fdopen(fd, "rb") as fh:
            info = os.fstat(fh.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
                return None
            raw = fh.read(32)
            if len(raw) == 32:
                return None
            value = raw.strip()
        if value.isdigit() and len(value) <= 10 and int(value) > 1:
            return int(value)
    except (OSError, ValueError):
        return None
    return None


def _trusted_hub_darwin(collie_dir: Path, connection: socket.socket) -> bool:
    """Verify the local Collie Hub proxy on macOS via lsof socket & binary ownership.

    Fails closed (returns False) if lsof is unavailable, times out, or any invariant fails.
    """
    lsof_bin = "/usr/sbin/lsof" if Path("/usr/sbin/lsof").is_file() else "lsof"
    if connection.family != socket.AF_INET or connection.type != socket.SOCK_STREAM:
        return False
    local, peer = connection.getsockname(), connection.getpeername()
    if local[0] != "127.0.0.1" or peer[0] != "127.0.0.1":
        return False
    port = hub_port(collie_dir)
    if not port:
        return False
    binaries = _binaries(collie_dir)
    if not binaries:
        return False

    uid = os.getuid()
    db_path = collie_dir / "herd.db"
    if not db_path.exists():
        return False

    candidate_pid = _read_hub_pid(collie_dir)
    if candidate_pid is None:
        try:
            proc_list = subprocess.run(
                [lsof_bin, "-nP", "-a", "-u", str(uid), f"-iTCP:{port}", "-sTCP:LISTEN", "-Fp"],
                capture_output=True,
                text=True,
                timeout=1.0,
                check=False,
            )
            pids = [
                int(line[1:])
                for line in proc_list.stdout.splitlines()
                if line.startswith("p") and line[1:].isdigit()
            ]
            if len(pids) != 1:
                return False
            candidate_pid = pids[0]
        except (OSError, ValueError, subprocess.SubprocessError):
            return False

    try:
        res = subprocess.run(
            [lsof_bin, "-nP", "-a", "-u", str(uid), "-p", str(candidate_pid), "-F", "fntT"],
            capture_output=True,
            text=True,
            timeout=1.0,
            check=False,
        )
        if res.returncode != 0 or not res.stdout:
            return False
    except (OSError, subprocess.SubprocessError):
        return False

    outbound_needle = f"127.0.0.1:{peer[1]}->127.0.0.1:{local[1]}"
    listen_needles = {
        f"127.0.0.1:{port}",
        f"0.0.0.0:{port}",
        f"*:{port}",
        f"[::1]:{port}",
        f"[::]:{port}",
        f"[::ffff:127.0.0.1]:{port}",
    }

    target_pid_str = str(candidate_pid)
    matched_pid = False
    has_db = False
    has_listener = False
    has_outbound = False
    has_binary = False
    cur_pid = ""
    cur_fd = ""
    cur_type = ""
    cur_name = ""
    cur_tcp_state = ""

    def _flush_fd() -> None:
        nonlocal has_binary, has_db, has_listener, has_outbound
        if cur_pid != target_pid_str or not cur_fd or not cur_name:
            return
        if cur_fd == "txt" and not has_binary:
            try:
                st = Path(cur_name).stat()
                if any(os.path.samestat(st, b) for b in binaries):
                    has_binary = True
            except OSError:
                pass
        elif cur_type in ("REG", "VREG") and not has_db:
            try:
                if os.path.samefile(cur_name, db_path):
                    has_db = True
            except OSError:
                pass
        elif cur_type in ("IPv4", "IPv6"):
            addr_val = cur_name.strip()
            if addr_val == outbound_needle and cur_tcp_state == "ESTABLISHED":
                has_outbound = True
            elif addr_val in listen_needles and cur_tcp_state == "LISTEN":
                has_listener = True

    for line in res.stdout.splitlines():
        if not line:
            continue
        tag, val = line[0], line[1:]
        if tag == "p":
            _flush_fd()
            cur_pid = val.strip()
            if cur_pid == target_pid_str:
                matched_pid = True
            cur_fd = ""
            cur_type = ""
            cur_name = ""
            cur_tcp_state = ""
        elif tag == "f":
            _flush_fd()
            cur_fd = val
            cur_type = ""
            cur_name = ""
            cur_tcp_state = ""
        elif tag == "t":
            cur_type = val
        elif tag == "n":
            cur_name = val
        elif tag == "T":
            if val.startswith("ST="):
                cur_tcp_state = val[3:].strip()
    _flush_fd()

    return (
        matched_pid
        and has_binary
        and has_db
        and has_listener
        and has_outbound
        and hub_port(collie_dir) == port
    )


def trusted_hub(collie_dir: Path, connection: socket.socket) -> bool:
    """Require the current profile's Hub to own both listener and peer socket."""
    try:
        if not PROC_NET_TCP.exists():
            if sys.platform == "darwin":
                return _trusted_hub_darwin(collie_dir, connection)
            return False
        if connection.family != socket.AF_INET or connection.type != socket.SOCK_STREAM:
            return False
        port = hub_port(collie_dir)
        if not port:
            return False
        sockets = _sockets(connection, port)
        if not sockets:
            return False
        binaries = _binaries(collie_dir)
        if not binaries:
            return False
        for proc in _candidates(collie_dir):
            try:
                exe = (proc / "exe").stat()
                if any(os.path.samestat(exe, b) for b in binaries) and _owns(
                    proc, exe, collie_dir / "herd.db", sockets
                ):
                    return (
                        hub_port(collie_dir) == port
                        and connection.getsockopt(socket.IPPROTO_TCP, socket.TCP_INFO, 1) == b"\x01"
                    )
            except (OSError, IndexError, ValueError):
                continue
    except (OSError, IndexError, KeyError, ValueError, AttributeError):
        pass
    return False

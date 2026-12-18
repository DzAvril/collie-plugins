"""Verify a local Collie reverse proxy using the live Linux TCP connection."""

from __future__ import annotations

import os
from pathlib import Path
import pwd
import socket
import stat
import struct
import sys

from service import hub_port

PROC_TCP_PATH = Path("/proc/self/net/tcp")
PROC_TCP6_PATH = Path("/proc/self/net/tcp6")


def _proc_ipv4_hex(addr: str) -> str:
    return f"{int.from_bytes(socket.inet_aton(addr), sys.byteorder):08X}"


def _proc_ipv6_hex(addr: str) -> str:
    words = struct.unpack("=4I", socket.inet_pton(socket.AF_INET6, addr))
    return "".join(f"{w:08X}" for w in words)


def _binaries() -> list[os.stat_result]:
    home = Path(pwd.getpwuid(os.getuid()).pw_dir)
    search_dirs: list[Path] = [
        home / ".local/bin",
        Path("/usr/local/bin"),
        Path("/usr/bin"),
    ]
    for raw in os.environ.get("PATH", "").split(os.pathsep):
        raw = raw.strip()
        if not raw:
            continue
        p = Path(raw)
        if p.is_absolute():
            search_dirs.append(p)

    trusted: list[os.stat_result] = []
    seen_dirs: set[Path] = set()
    seen_files: set[tuple[int, int]] = set()
    for directory in search_dirs:
        if directory in seen_dirs:
            continue
        seen_dirs.add(directory)
        try:
            # stat() follows symlinks so symlinked installs and PATH-installed collie binaries
            # are resolved and verified against the target file's ownership and write permissions.
            info = (directory / "collie").stat()
        except OSError:
            continue
        if stat.S_ISREG(info.st_mode) and info.st_uid in (0, os.getuid()) and not info.st_mode & 0o022:
            key = (info.st_dev, info.st_ino)
            if key not in seen_files:
                seen_files.add(key)
                trusted.append(info)
    return trusted


def _candidates(root: Path):
    hint_pid: str | None = None
    try:
        fd = os.open(root / "hub.pid", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        fd = None
    if fd is not None:
        try:
            with os.fdopen(fd, "rb") as file:
                info = os.fstat(file.fileno())
                if stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1:
                    raw = file.read(32)
                    if len(raw) < 32:
                        value = raw.strip()
                        if value.isdigit() and len(value) <= 10 and int(value) > 1:
                            hint_pid = str(int(value))
                            yield Path("/proc") / hint_pid
        except OSError:
            pass

    # Fallback to scanning /proc if hub.pid is missing, invalid, or stale.
    try:
        for proc in Path("/proc").iterdir():
            if proc.name.isdecimal() and proc.name != hint_pid:
                yield proc
    except OSError:
        return


def _sockets(
    connection: socket.socket,
    port: int,
    *,
    tcp_path: Path = PROC_TCP_PATH,
    tcp6_path: Path = PROC_TCP6_PATH,
) -> tuple[int, set[int]] | None:
    local, peer = connection.getsockname(), connection.getpeername()
    if local[0] != "127.0.0.1" or peer[0] != local[0]:
        return None
    uid = os.getuid()
    loopback4 = _proc_ipv4_hex(local[0])
    server4 = f"{loopback4}:{local[1]:04X}"
    client4 = f"{loopback4}:{peer[1]:04X}"
    accepted_key = (server4, client4, "01")
    outbound_key = (client4, server4, "01")

    port_hex = f"{port:04X}"
    v4_listeners = {
        (f"{loopback4}:{port_hex}", "00000000:0000", "0A"),
        (f"00000000:{port_hex}", "00000000:0000", "0A"),
    }
    zero6 = "0" * 32
    v6_zero_rem = f"{zero6}:0000"
    v6_mapped_lo = _proc_ipv6_hex("::ffff:127.0.0.1")
    v6_listeners = {
        (f"{zero6}:{port_hex}", v6_zero_rem, "0A"),
        (f"{_proc_ipv6_hex('::1')}:{port_hex}", v6_zero_rem, "0A"),
        (f"{v6_mapped_lo}:{port_hex}", v6_zero_rem, "0A"),
    }
    outbound6_key = (f"{v6_mapped_lo}:{peer[1]:04X}", f"{v6_mapped_lo}:{local[1]:04X}", "01")

    accepted_inode: int | None = None
    outbound_inode: int | None = None
    listener_inodes: set[int] = set()

    with open(tcp_path, encoding="ascii") as table:
        next(table, None)
        for line in table:
            row = line.split()
            if len(row) < 10:
                continue
            key = (row[1], row[2], row[3])
            if key == accepted_key:
                if accepted_inode is not None or int(row[7]) != uid or int(row[9]) <= 0:
                    return None
                accepted_inode = int(row[9])
            elif key == outbound_key:
                if outbound_inode is not None or int(row[7]) != uid or int(row[9]) <= 0:
                    return None
                outbound_inode = int(row[9])
            elif key in v4_listeners:
                inode = int(row[9])
                if int(row[7]) == uid and inode > 0:
                    listener_inodes.add(inode)

    try:
        with open(tcp6_path, encoding="ascii") as table6:
            next(table6, None)
            for line in table6:
                row = line.split()
                if len(row) < 10:
                    continue
                key = (row[1], row[2], row[3])
                if key in v6_listeners:
                    inode = int(row[9])
                    if int(row[7]) == uid and inode > 0:
                        listener_inodes.add(inode)
                elif key == outbound6_key:
                    if outbound_inode is not None or int(row[7]) != uid or int(row[9]) <= 0:
                        return None
                    outbound_inode = int(row[9])
    except FileNotFoundError:
        pass

    if (
        accepted_inode is None
        or outbound_inode is None
        or not listener_inodes
        or accepted_inode != os.fstat(connection.fileno()).st_ino
    ):
        return None
    return outbound_inode, listener_inodes


def _ticks(proc: Path) -> int:
    fields = (proc / "stat").read_bytes().rsplit(b")", 1)[1].split()
    return 0 if fields[0] in (b"Z", b"X") else int(fields[19])


def _owns(
    proc: Path,
    binary: os.stat_result,
    db: Path,
    outbound_inode: int,
    listener_inodes: set[int],
) -> bool:
    ticks = _ticks(proc)
    if ticks <= 0 or proc.stat().st_uid != os.getuid():
        return False
    outbound_target = f"socket:[{outbound_inode}]"
    listener_targets = {f"socket:[{inode}]" for inode in listener_inodes}
    has_outbound = False
    has_listener = False
    has_db = False
    for fd in (proc / "fd").iterdir():
        try:
            target = os.readlink(fd)
            if target == str(db):
                has_db = fd.samefile(db)
            elif target == outbound_target:
                has_outbound = True
            elif target in listener_targets:
                has_listener = True
        except FileNotFoundError:
            continue
        if has_db and has_outbound and has_listener:
            return (
                os.path.samestat(binary, (proc / "exe").stat())
                and proc.stat().st_uid == os.getuid()
                and _ticks(proc) == ticks
            )
    return False


def trusted_hub(root: Path, connection: socket.socket) -> bool:
    """Require the current profile's Hub to own both listener and peer, per request."""
    try:
        if connection.family != socket.AF_INET or connection.type != socket.SOCK_STREAM:
            return False
        port = hub_port(root)
        if not port:
            return False
        sockets = _sockets(connection, port)
        if not sockets:
            return False
        outbound_inode, listener_inodes = sockets
        binaries = _binaries()
        if not binaries:
            return False
        for proc in _candidates(root):
            try:
                exe = (proc / "exe").stat()
                if any(os.path.samestat(exe, b) for b in binaries) and _owns(
                    proc, exe, root / "herd.db", outbound_inode, listener_inodes
                ):
                    return (
                        hub_port(root) == port
                        and connection.getsockopt(socket.IPPROTO_TCP, socket.TCP_INFO, 1) == b"\x01"
                    )
            except (OSError, IndexError, ValueError):
                continue
    except (OSError, IndexError, KeyError, ValueError, AttributeError):
        pass
    return False

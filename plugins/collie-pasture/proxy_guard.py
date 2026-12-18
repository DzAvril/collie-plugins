"""Verify a local Collie reverse proxy using the live Linux TCP connection."""

from __future__ import annotations

import os
from pathlib import Path
import pwd
import socket
import stat
import sys

from service import hub_port


def _binaries() -> list[os.stat_result]:
    home = Path(pwd.getpwuid(os.getuid()).pw_dir)
    trusted = []
    for directory in (home / ".local/bin", Path("/usr/local/bin"), Path("/usr/bin")):
        try:
            info = (directory / "collie").lstat()
        except FileNotFoundError:
            continue
        if stat.S_ISREG(info.st_mode) and info.st_uid in (0, os.getuid()) and not info.st_mode & 0o022:
            trusted.append(info)
    return trusted


def _candidates(root: Path):
    try:
        fd = os.open(root / "hub.pid", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        for proc in Path("/proc").iterdir():
            if proc.name.isdecimal():
                yield proc
        return
    with os.fdopen(fd, "rb") as file:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
            return
        raw = file.read(32)
        if len(raw) == 32:
            return
        value = raw.strip()
    if value.isdigit() and len(value) <= 10 and int(value) > 1:
        yield Path("/proc") / str(int(value))


def _sockets(connection: socket.socket, port: int) -> tuple[int, int] | None:
    local, peer = connection.getsockname(), connection.getpeername()
    if local[0] != "127.0.0.1" or peer[0] != local[0]:
        return None
    loopback = f"{int.from_bytes(socket.inet_aton(local[0]), sys.byteorder):08X}"
    server, client, hub = (f"{loopback}:{p:04X}" for p in (local[1], peer[1], port))
    accepted = (server, client, "01")
    outbound = (client, server, "01")
    listener = (hub, "00000000:0000", "0A")
    wanted = {accepted, outbound, listener}
    found = {}
    with open("/proc/self/net/tcp", encoding="ascii") as table:
        for line in table:
            row = line.split()
            key = tuple(row[1:4])
            if key in wanted:
                if key in found or int(row[7]) != os.getuid() or int(row[9]) <= 0:
                    return None
                found[key] = int(row[9])
    if found.keys() != wanted or found[accepted] != os.fstat(connection.fileno()).st_ino:
        return None
    return found[outbound], found[listener]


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
        binaries = _binaries()
        if not binaries:
            return False
        for proc in _candidates(root):
            try:
                exe = (proc / "exe").stat()
                if any(os.path.samestat(exe, b) for b in binaries) and _owns(proc, exe, root / "herd.db", sockets):
                    return (
                        hub_port(root) == port
                        and connection.getsockopt(socket.IPPROTO_TCP, socket.TCP_INFO, 1) == b"\x01"
                    )
            except (OSError, IndexError, ValueError):
                continue
    except (OSError, IndexError, KeyError, ValueError, AttributeError):
        pass
    return False

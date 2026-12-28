"""Verify that a loopback HTTP connection originates from the local Collie Hub reverse proxy."""

from __future__ import annotations

import ctypes
import os
from pathlib import Path
import pwd
import shutil
import socket
import stat
import struct
import sys

from service import darwin_bsdinfo, darwin_libproc, darwin_proc_pidpath, hub_port

PROC_TCP_PATH = Path("/proc/self/net/tcp")
PROC_TCP6_PATH = Path("/proc/self/net/tcp6")

_DARWIN_PROC_UID_ONLY = 4
_DARWIN_PROC_PIDLISTFDS = 1
_DARWIN_PROC_PIDFDSOCKETINFO = 3
_DARWIN_PROX_FDTYPE_SOCKET = 2
_DARWIN_PROC_FDINFO_SIZE = 8
_DARWIN_SOCKET_FDINFO_SIZE = 792
_DARWIN_SOI_TYPE_OFF = 176
_DARWIN_SOI_FAMILY_OFF = 184
_DARWIN_SOI_KIND_OFF = 256
_DARWIN_SOCKINFO_TCP = 2
_DARWIN_TCP_FPORT_OFF = 264
_DARWIN_TCP_LPORT_OFF = 268
_DARWIN_TCP_FADDR_OFF = 296
_DARWIN_TCP_LADDR_OFF = 312
_DARWIN_TCP_STATE_OFF = 344
_DARWIN_TSI_S_LISTEN = 1
_DARWIN_TSI_S_ESTABLISHED = 4
_DARWIN_SZOMB = 5

_IPV4_LOOPBACK = socket.inet_pton(socket.AF_INET, "127.0.0.1")
_IPV4_ANY = socket.inet_pton(socket.AF_INET, "0.0.0.0")
_IPV6_ANY = socket.inet_pton(socket.AF_INET6, "::")
_IPV6_LOOPBACK = socket.inet_pton(socket.AF_INET6, "::1")
_IPV6_MAPPED_LOOPBACK = socket.inet_pton(socket.AF_INET6, "::ffff:127.0.0.1")


def _proc_ipv4_hex(addr: str) -> str:
    return f"{int.from_bytes(socket.inet_aton(addr), sys.byteorder):08X}"


def _proc_ipv6_hex(addr: str) -> str:
    words = struct.unpack("=4I", socket.inet_pton(socket.AF_INET6, addr))
    return "".join(f"{w:08X}" for w in words)


def _trusted_collie_binaries() -> list[os.stat_result]:
    home = Path(pwd.getpwuid(os.getuid()).pw_dir)
    search_dirs: list[Path] = [
        home / ".local/bin",
        Path("/opt/homebrew/bin"),
        Path("/usr/local/bin"),
        Path("/usr/bin"),
    ]
    for raw in os.environ.get("PATH", "").split(os.pathsep):
        raw = raw.strip()
        if raw:
            p = Path(raw)
            if p.is_absolute() and p not in search_dirs:
                search_dirs.append(p)

    candidates = [d / "collie" for d in search_dirs]
    which_collie = shutil.which("collie")
    if which_collie:
        wp = Path(which_collie)
        if wp.is_absolute() and wp not in candidates:
            candidates.append(wp)

    trusted: list[os.stat_result] = []
    seen: set[tuple[int, int]] = set()
    for path in candidates:
        try:
            info = path.stat()
        except OSError:
            continue
        if stat.S_ISREG(info.st_mode) and info.st_uid in (0, os.getuid()) and not info.st_mode & 0o022:
            key = (info.st_dev, info.st_ino)
            if key not in seen:
                seen.add(key)
                trusted.append(info)
    return trusted


def _sockets_linux(connection: socket.socket, port: int) -> tuple[int, set[int]] | None:
    local, peer = connection.getsockname(), connection.getpeername()
    if local[0] != "127.0.0.1" or peer[0] != "127.0.0.1":
        return None
    uid = os.getuid()
    lo4 = _proc_ipv4_hex("127.0.0.1")
    server4 = f"{lo4}:{local[1]:04X}"
    client4 = f"{lo4}:{peer[1]:04X}"
    accepted_key = (server4, client4, "01")
    outbound_key = (client4, server4, "01")

    port_hex = f"{port:04X}"
    v4_listeners = {
        (f"{lo4}:{port_hex}", "00000000:0000", "0A"),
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

    with open(PROC_TCP_PATH, encoding="ascii") as table:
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
        with open(PROC_TCP6_PATH, encoding="ascii") as table6:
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


def _owns_linux(proc: Path, binaries: list[os.stat_result], outbound_inode: int, listener_inodes: set[int]) -> bool:
    try:
        if proc.stat().st_uid != os.getuid():
            return False
        exe_stat = (proc / "exe").stat()
        if not any(os.path.samestat(exe_stat, b) for b in binaries):
            return False
        outbound_target = f"socket:[{outbound_inode}]"
        listener_targets = {f"socket:[{i}]" for i in listener_inodes}
        has_out = False
        has_lis = False
        for fd in (proc / "fd").iterdir():
            try:
                target = os.readlink(fd)
            except OSError:
                continue
            if target == outbound_target:
                has_out = True
            elif target in listener_targets:
                has_lis = True
            if has_out and has_lis:
                return True
    except OSError:
        return False
    return False


def _is_collie_proxy_darwin(connection: socket.socket, port: int, binaries: list[os.stat_result]) -> bool:
    local, peer = connection.getsockname(), connection.getpeername()
    if local[0] != "127.0.0.1" or peer[0] != "127.0.0.1":
        return False
    local_port, peer_port = local[1], peer[1]
    try:
        lib = darwin_libproc()
        uid = os.getuid()
        nbytes = lib.proc_listpids(_DARWIN_PROC_UID_ONLY, uid, None, 0)
        if nbytes <= 0:
            return False
        count = (nbytes // ctypes.sizeof(ctypes.c_int)) + 64
        buf = (ctypes.c_int * count)()
        got = lib.proc_listpids(_DARWIN_PROC_UID_ONLY, uid, buf, ctypes.sizeof(buf))
        if got <= 0:
            return False
        for idx in range(got // ctypes.sizeof(ctypes.c_int)):
            pid = int(buf[idx])
            if pid <= 1:
                continue
            bsd = darwin_bsdinfo(pid)
            if bsd is None or bsd[0] == _DARWIN_SZOMB or bsd[1] != uid:
                continue
            exe_path = darwin_proc_pidpath(pid)
            if exe_path is None:
                continue
            try:
                exe_stat = exe_path.stat()
            except OSError:
                continue
            if not any(os.path.samestat(exe_stat, b) for b in binaries):
                continue
            fd_bytes = lib.proc_pidinfo(pid, _DARWIN_PROC_PIDLISTFDS, 0, None, 0)
            if fd_bytes <= 0:
                continue
            fd_buf = ctypes.create_string_buffer(fd_bytes + 512)
            got_fds = lib.proc_pidinfo(pid, _DARWIN_PROC_PIDLISTFDS, 0, fd_buf, len(fd_buf))
            if got_fds <= 0:
                continue
            has_out = False
            has_lis = False
            sbuf = ctypes.create_string_buffer(_DARWIN_SOCKET_FDINFO_SIZE)
            for off in range(0, got_fds - _DARWIN_PROC_FDINFO_SIZE + 1, _DARWIN_PROC_FDINFO_SIZE):
                fd_num, fd_type = struct.unpack_from("<iI", fd_buf.raw, off)
                if fd_type != _DARWIN_PROX_FDTYPE_SOCKET:
                    continue
                sgot = lib.proc_pidfdinfo(pid, fd_num, _DARWIN_PROC_PIDFDSOCKETINFO, sbuf, _DARWIN_SOCKET_FDINFO_SIZE)
                if sgot < _DARWIN_SOCKET_FDINFO_SIZE:
                    continue
                raw = sbuf.raw
                soi_type, = struct.unpack_from("<i", raw, _DARWIN_SOI_TYPE_OFF)
                family, = struct.unpack_from("<i", raw, _DARWIN_SOI_FAMILY_OFF)
                kind, = struct.unpack_from("<i", raw, _DARWIN_SOI_KIND_OFF)
                if soi_type != socket.SOCK_STREAM or kind != _DARWIN_SOCKINFO_TCP:
                    continue
                fport = socket.ntohs(struct.unpack_from("<i", raw, _DARWIN_TCP_FPORT_OFF)[0] & 0xFFFF)
                lport = socket.ntohs(struct.unpack_from("<i", raw, _DARWIN_TCP_LPORT_OFF)[0] & 0xFFFF)
                state, = struct.unpack_from("<i", raw, _DARWIN_TCP_STATE_OFF)
                if family == socket.AF_INET:
                    laddr = raw[_DARWIN_TCP_LADDR_OFF + 12 : _DARWIN_TCP_LADDR_OFF + 16]
                    faddr = raw[_DARWIN_TCP_FADDR_OFF + 12 : _DARWIN_TCP_FADDR_OFF + 16]
                    if state == _DARWIN_TSI_S_LISTEN and lport == port and laddr in (_IPV4_LOOPBACK, _IPV4_ANY):
                        has_lis = True
                    elif (
                        state == _DARWIN_TSI_S_ESTABLISHED
                        and lport == peer_port
                        and fport == local_port
                        and laddr == _IPV4_LOOPBACK
                        and faddr == _IPV4_LOOPBACK
                    ):
                        has_out = True
                elif family == socket.AF_INET6:
                    laddr = raw[_DARWIN_TCP_LADDR_OFF : _DARWIN_TCP_LADDR_OFF + 16]
                    faddr = raw[_DARWIN_TCP_FADDR_OFF : _DARWIN_TCP_FADDR_OFF + 16]
                    if state == _DARWIN_TSI_S_LISTEN and lport == port and laddr in (_IPV6_ANY, _IPV6_LOOPBACK, _IPV6_MAPPED_LOOPBACK):
                        has_lis = True
                    elif (
                        state == _DARWIN_TSI_S_ESTABLISHED
                        and lport == peer_port
                        and fport == local_port
                        and laddr == _IPV6_MAPPED_LOOPBACK
                        and faddr == _IPV6_MAPPED_LOOPBACK
                    ):
                        has_out = True
                if has_out and has_lis:
                    return True
    except OSError:
        return False
    return False


def is_collie_proxy(connection: socket.socket, collie_dir: Path) -> bool:
    """Return True iff the TCP peer socket belongs to the local Collie Hub process."""
    port = hub_port(collie_dir)
    if port is None:
        return False
    binaries = _trusted_collie_binaries()
    if not binaries:
        return False
    if sys.platform == "darwin":
        return _is_collie_proxy_darwin(connection, port, binaries)
    try:
        sock_info = _sockets_linux(connection, port)
    except OSError:
        return False
    if sock_info is None:
        return False
    outbound_inode, listener_inodes = sock_info
    try:
        for proc in Path("/proc").iterdir():
            if proc.name.isdecimal() and _owns_linux(proc, binaries, outbound_inode, listener_inodes):
                return True
    except OSError:
        return False
    return False

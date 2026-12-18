"""Verify a local Collie reverse proxy using the live TCP connection (Linux /proc and macOS libproc)."""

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

# macOS (darwin) XNU libproc & TCP_CONNECTION_INFO ABI constants (identical on arm64 and x86_64)
_DARWIN_PROC_UID_ONLY = 4
_DARWIN_PROC_PIDLISTFDS = 1
_DARWIN_PROC_PIDFDVNODEPATHINFO = 2
_DARWIN_PROC_PIDFDSOCKETINFO = 3
_DARWIN_PROX_FDTYPE_VNODE = 1
_DARWIN_PROX_FDTYPE_SOCKET = 2
_DARWIN_PROC_FDINFO_SIZE = 8
_DARWIN_SOCKET_FDINFO_SIZE = 792
_DARWIN_VNODE_FDINFOWITHPATH_SIZE = 1200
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
_DARWIN_VST_DEV_OFF = 24
_DARWIN_VST_INO_OFF = 32
_DARWIN_VIP_PATH_OFF = 176
_DARWIN_TCP_CONNECTION_INFO = 0x106
_DARWIN_TCPS_ESTABLISHED = 4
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


def _binaries() -> list[os.stat_result]:
    home = Path(pwd.getpwuid(os.getuid()).pw_dir)
    search_dirs: list[Path] = [
        home / ".local/bin",
        Path("/opt/homebrew/bin"),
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

    candidate_paths: list[Path] = []
    seen_dirs: set[Path] = set()
    for directory in search_dirs:
        if directory in seen_dirs:
            continue
        seen_dirs.add(directory)
        candidate_paths.append(directory / "collie")

    which_collie = shutil.which("collie")
    if which_collie:
        which_path = Path(which_collie)
        if which_path.is_absolute() and which_path not in candidate_paths:
            candidate_paths.append(which_path)

    trusted: list[os.stat_result] = []
    seen_files: set[tuple[int, int]] = set()
    for path in candidate_paths:
        try:
            # stat() follows symlinks so symlinked installs and PATH-installed collie binaries
            # are resolved and verified against the target file's ownership and write permissions.
            info = path.stat()
        except OSError:
            continue
        if stat.S_ISREG(info.st_mode) and info.st_uid in (0, os.getuid()) and not info.st_mode & 0o022:
            key = (info.st_dev, info.st_ino)
            if key not in seen_files:
                seen_files.add(key)
                trusted.append(info)
    return trusted


def _read_hub_pid_hint(root: Path) -> int | None:
    try:
        fd = os.open(root / "hub.pid", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    try:
        with os.fdopen(fd, "rb") as file:
            info = os.fstat(file.fileno())
            if stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1:
                raw = file.read(32)
                if len(raw) < 32:
                    value = raw.strip()
                    if value.isdigit() and len(value) <= 10 and int(value) > 1:
                        return int(value)
    except OSError:
        pass
    return None


def _candidates(root: Path):
    hint = _read_hub_pid_hint(root)
    hint_pid = str(hint) if hint is not None else None
    if hint_pid is not None:
        yield Path("/proc") / hint_pid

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


def _darwin_candidates(root: Path):
    hint_pid = _read_hub_pid_hint(root)
    yielded: set[int] = set()
    if hint_pid is not None:
        yielded.add(hint_pid)
        yield hint_pid

    try:
        lib = darwin_libproc()
        uid = os.getuid()
        nbytes = lib.proc_listpids(_DARWIN_PROC_UID_ONLY, uid, None, 0)
        if nbytes <= 0:
            return
        count = (nbytes // ctypes.sizeof(ctypes.c_int)) + 64
        buf = (ctypes.c_int * count)()
        got = lib.proc_listpids(_DARWIN_PROC_UID_ONLY, uid, buf, ctypes.sizeof(buf))
        if got <= 0:
            return
        n_pids = got // ctypes.sizeof(ctypes.c_int)
        for idx in range(n_pids):
            pid = int(buf[idx])
            if pid > 1 and pid not in yielded:
                yielded.add(pid)
                yield pid
    except OSError:
        return


def _darwin_parse_tcp_socket_info(raw: bytes) -> tuple[int, int, bytes, int, bytes, int] | None:
    """Parse XNU struct socket_fdinfo bytes into (family, tcp_state, laddr, lport, faddr, fport)."""
    if len(raw) < _DARWIN_SOCKET_FDINFO_SIZE:
        return None
    soi_type, = struct.unpack_from("<i", raw, _DARWIN_SOI_TYPE_OFF)
    soi_family, = struct.unpack_from("<i", raw, _DARWIN_SOI_FAMILY_OFF)
    soi_kind, = struct.unpack_from("<i", raw, _DARWIN_SOI_KIND_OFF)
    if soi_type != socket.SOCK_STREAM or soi_kind != _DARWIN_SOCKINFO_TCP:
        return None
    if soi_family not in (socket.AF_INET, socket.AF_INET6):
        return None
    fport_raw, lport_raw = struct.unpack_from("<ii", raw, _DARWIN_TCP_FPORT_OFF)
    fport = socket.ntohs(fport_raw & 0xFFFF)
    lport = socket.ntohs(lport_raw & 0xFFFF)
    tcp_state, = struct.unpack_from("<i", raw, _DARWIN_TCP_STATE_OFF)
    faddr16 = raw[_DARWIN_TCP_FADDR_OFF : _DARWIN_TCP_FADDR_OFF + 16]
    laddr16 = raw[_DARWIN_TCP_LADDR_OFF : _DARWIN_TCP_LADDR_OFF + 16]
    if soi_family == socket.AF_INET:
        return soi_family, tcp_state, laddr16[12:16], lport, faddr16[12:16], fport
    return soi_family, tcp_state, laddr16, lport, faddr16, fport


def _darwin_is_outbound_socket(
    info: tuple[int, int, bytes, int, bytes, int],
    peer_port: int,
    local_port: int,
) -> bool:
    family, tcp_state, laddr, lport, faddr, fport = info
    if tcp_state != _DARWIN_TSI_S_ESTABLISHED or lport != peer_port or fport != local_port:
        return False
    if family == socket.AF_INET:
        return laddr == _IPV4_LOOPBACK and faddr == _IPV4_LOOPBACK
    return family == socket.AF_INET6 and laddr == _IPV6_MAPPED_LOOPBACK and faddr == _IPV6_MAPPED_LOOPBACK


def _darwin_is_listener_socket(
    info: tuple[int, int, bytes, int, bytes, int],
    hub_listen_port: int,
) -> bool:
    family, tcp_state, laddr, lport, faddr, fport = info
    if tcp_state != _DARWIN_TSI_S_LISTEN or lport != hub_listen_port or fport != 0:
        return False
    if family == socket.AF_INET:
        return laddr in (_IPV4_LOOPBACK, _IPV4_ANY) and faddr == _IPV4_ANY
    return (
        family == socket.AF_INET6
        and laddr in (_IPV6_ANY, _IPV6_LOOPBACK, _IPV6_MAPPED_LOOPBACK)
        and faddr == _IPV6_ANY
    )


def _darwin_socket_is_established(connection: socket.socket, local_port: int, peer_port: int) -> bool:
    """Confirm the accepted server socket is still ESTABLISHED via TCP_CONNECTION_INFO + libproc."""
    try:
        state_byte = connection.getsockopt(socket.IPPROTO_TCP, _DARWIN_TCP_CONNECTION_INFO, 1)
        if state_byte != bytes([_DARWIN_TCPS_ESTABLISHED]):
            return False
        lib = darwin_libproc()
        sbuf = ctypes.create_string_buffer(_DARWIN_SOCKET_FDINFO_SIZE)
        got = lib.proc_pidfdinfo(
            os.getpid(),
            connection.fileno(),
            _DARWIN_PROC_PIDFDSOCKETINFO,
            sbuf,
            _DARWIN_SOCKET_FDINFO_SIZE,
        )
        if got < _DARWIN_SOCKET_FDINFO_SIZE:
            return False
        parsed = _darwin_parse_tcp_socket_info(sbuf.raw)
        if parsed is None:
            return False
        family, tcp_state, laddr, lport, faddr, fport = parsed
        return (
            family == socket.AF_INET
            and tcp_state == _DARWIN_TSI_S_ESTABLISHED
            and laddr == _IPV4_LOOPBACK
            and faddr == _IPV4_LOOPBACK
            and lport == local_port
            and fport == peer_port
        )
    except OSError:
        return False


def _darwin_owns(
    pid: int,
    binary: os.stat_result,
    db: Path,
    local_port: int,
    peer_port: int,
    port: int,
) -> bool:
    bsd = darwin_bsdinfo(pid)
    if bsd is None:
        return False
    pbi_status, pbi_uid, start_ticks = bsd
    uid = os.getuid()
    if pbi_status == _DARWIN_SZOMB or pbi_uid != uid or start_ticks <= 0:
        return False

    try:
        db_stat = db.stat()
        if not stat.S_ISREG(db_stat.st_mode) or db_stat.st_uid != uid:
            return False
        db_resolved = db.resolve()
    except OSError:
        return False
    db_dev = db_stat.st_dev & 0xFFFFFFFF
    db_ino = db_stat.st_ino

    lib = darwin_libproc()
    nbytes = lib.proc_pidinfo(pid, _DARWIN_PROC_PIDLISTFDS, 0, None, 0)
    if nbytes <= 0:
        return False
    fd_count = (nbytes // _DARWIN_PROC_FDINFO_SIZE) + 64
    fd_buf = ctypes.create_string_buffer(fd_count * _DARWIN_PROC_FDINFO_SIZE)
    got = lib.proc_pidinfo(pid, _DARWIN_PROC_PIDLISTFDS, 0, fd_buf, len(fd_buf))
    if got <= 0:
        return False

    has_outbound = False
    has_listener = False
    has_db = False
    sbuf = ctypes.create_string_buffer(_DARWIN_SOCKET_FDINFO_SIZE)
    vbuf = ctypes.create_string_buffer(_DARWIN_VNODE_FDINFOWITHPATH_SIZE)
    fd_raw = fd_buf.raw

    for offset in range(0, got - (got % _DARWIN_PROC_FDINFO_SIZE), _DARWIN_PROC_FDINFO_SIZE):
        fd_num, fd_type = struct.unpack_from("<iI", fd_raw, offset)
        if fd_type == _DARWIN_PROX_FDTYPE_SOCKET and (not has_outbound or not has_listener):
            sn = lib.proc_pidfdinfo(
                pid,
                fd_num,
                _DARWIN_PROC_PIDFDSOCKETINFO,
                sbuf,
                _DARWIN_SOCKET_FDINFO_SIZE,
            )
            if sn >= _DARWIN_SOCKET_FDINFO_SIZE:
                parsed = _darwin_parse_tcp_socket_info(sbuf.raw)
                if parsed is not None:
                    if not has_outbound and _darwin_is_outbound_socket(parsed, peer_port, local_port):
                        has_outbound = True
                    elif not has_listener and _darwin_is_listener_socket(parsed, port):
                        has_listener = True
        elif fd_type == _DARWIN_PROX_FDTYPE_VNODE and not has_db:
            vn = lib.proc_pidfdinfo(
                pid,
                fd_num,
                _DARWIN_PROC_PIDFDVNODEPATHINFO,
                vbuf,
                _DARWIN_VNODE_FDINFOWITHPATH_SIZE,
            )
            if vn >= _DARWIN_VNODE_FDINFOWITHPATH_SIZE:
                vraw = vbuf.raw
                vst_dev, = struct.unpack_from("<I", vraw, _DARWIN_VST_DEV_OFF)
                vst_ino, = struct.unpack_from("<Q", vraw, _DARWIN_VST_INO_OFF)
                if vst_dev == db_dev and vst_ino == db_ino:
                    vpath_bytes = vraw[_DARWIN_VIP_PATH_OFF:].split(b"\x00", 1)[0]
                    if vpath_bytes:
                        try:
                            if Path(os.fsdecode(vpath_bytes)).resolve() == db_resolved:
                                has_db = True
                        except OSError:
                            pass
        if has_db and has_outbound and has_listener:
            exe2 = darwin_proc_pidpath(pid)
            bsd2 = darwin_bsdinfo(pid)
            if exe2 is None or bsd2 is None:
                return False
            return (
                os.path.samestat(binary, exe2.stat())
                and bsd2[0] != _DARWIN_SZOMB
                and bsd2[1] == uid
                and bsd2[2] == start_ticks
            )
    return False


def _trusted_hub_darwin(root: Path, connection: socket.socket) -> bool:
    local, peer = connection.getsockname(), connection.getpeername()
    if local[0] != "127.0.0.1" or peer[0] != "127.0.0.1":
        return False
    port = hub_port(root)
    if not port:
        return False
    if not _darwin_socket_is_established(connection, local[1], peer[1]):
        return False
    binaries = _binaries()
    if not binaries:
        return False
    db = root / "herd.db"
    for pid in _darwin_candidates(root):
        try:
            exe_path = darwin_proc_pidpath(pid)
            if exe_path is None:
                continue
            exe = exe_path.stat()
            if any(os.path.samestat(exe, b) for b in binaries) and _darwin_owns(
                pid, exe, db, local[1], peer[1], port
            ):
                return hub_port(root) == port and _darwin_socket_is_established(connection, local[1], peer[1])
        except (OSError, IndexError, ValueError):
            continue
    return False


def trusted_hub(root: Path, connection: socket.socket) -> bool:
    """Require the current profile's Hub to own both listener and peer, per request."""
    try:
        if connection.family != socket.AF_INET or connection.type != socket.SOCK_STREAM:
            return False
        if sys.platform == "darwin":
            return _trusted_hub_darwin(root, connection)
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

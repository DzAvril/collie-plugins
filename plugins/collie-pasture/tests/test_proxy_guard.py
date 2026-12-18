"""Dedicated unit & live-kernel tests for proxy_guard.py (no mocking of proxy_guard.trusted_hub)."""

from __future__ import annotations

from contextlib import contextmanager
import os
from pathlib import Path
import shutil
import socket
import struct
import sys
import tempfile
import time
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import proxy_guard  # noqa: E402
import service  # noqa: E402


def _current_process_exe() -> Path:
    """Return the live process executable path as seen by the OS kernel."""
    if sys.platform == "darwin":
        exe = service.darwin_proc_pidpath(os.getpid())
        if exe is not None:
            return exe
    return Path(sys.executable).resolve()


def _synthetic_darwin_socket_fdinfo(
    *,
    family: int,
    tcp_state: int,
    laddr: bytes,
    lport: int,
    faddr: bytes,
    fport: int,
    soi_type: int = socket.SOCK_STREAM,
    soi_kind: int = proxy_guard._DARWIN_SOCKINFO_TCP,
) -> bytes:
    buf = bytearray(proxy_guard._DARWIN_SOCKET_FDINFO_SIZE)
    struct.pack_into("<i", buf, proxy_guard._DARWIN_SOI_TYPE_OFF, soi_type)
    struct.pack_into("<i", buf, proxy_guard._DARWIN_SOI_FAMILY_OFF, family)
    struct.pack_into("<i", buf, proxy_guard._DARWIN_SOI_KIND_OFF, soi_kind)
    struct.pack_into("<ii", buf, proxy_guard._DARWIN_TCP_FPORT_OFF, socket.htons(fport), socket.htons(lport))
    if family == socket.AF_INET:
        buf[proxy_guard._DARWIN_TCP_FADDR_OFF + 12 : proxy_guard._DARWIN_TCP_FADDR_OFF + 16] = faddr
        buf[proxy_guard._DARWIN_TCP_LADDR_OFF + 12 : proxy_guard._DARWIN_TCP_LADDR_OFF + 16] = laddr
    else:
        buf[proxy_guard._DARWIN_TCP_FADDR_OFF : proxy_guard._DARWIN_TCP_FADDR_OFF + 16] = faddr
        buf[proxy_guard._DARWIN_TCP_LADDR_OFF : proxy_guard._DARWIN_TCP_LADDR_OFF + 16] = laddr
    struct.pack_into("<i", buf, proxy_guard._DARWIN_TCP_STATE_OFF, tcp_state)
    return bytes(buf)


@contextmanager
def _connected_loopback_pair():
    """Open a real 127.0.0.1 TCP server/client socket pair owned by this process."""
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", 0))
    srv.listen(4)
    port = srv.getsockname()[1]
    cli = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    cli.connect(("127.0.0.1", port))
    acc, _ = srv.accept()
    try:
        yield acc, cli
    finally:
        for s in (acc, cli, srv):
            try:
                s.close()
            except OSError:
                pass


class TestProxyGuard(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="collie-pasture-pg-"))
        self.bin_dir = self.tmp / "bin"
        self.bin_dir.mkdir(mode=0o755)
        self.collie_dir = self.tmp / "collie-home"
        self.collie_dir.mkdir(mode=0o700)
        self.db_path = self.collie_dir / "herd.db"
        self.db_path.write_bytes(b"SQLite format 3\x00")
        # Symlinked `collie` binary on PATH pointing to current process executable
        # (on macOS Framework Python, proc_pidpath resolves to Python.app/Contents/MacOS/Python)
        # so the kernel executable path matches _binaries() via stat() (not lstat()).
        self.collie_link = self.bin_dir / "collie"
        os.symlink(_current_process_exe(), self.collie_link)

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _write_addr(self, addr_text: str) -> None:
        (self.collie_dir / "addr").write_text(addr_text + "\n", encoding="ascii")

    def _with_symlinked_path(self):
        return mock.patch.dict(os.environ, {"PATH": str(self.bin_dir)}, clear=False)

    def test_binaries_follows_symlinks_and_path_entries(self) -> None:
        exe_stat = _current_process_exe().stat()
        with self._with_symlinked_path():
            bins = proxy_guard._binaries()
        self.assertTrue(
            any(os.path.samestat(b, exe_stat) for b in bins),
            "Symlinked PATH binary must be accepted by _binaries() using stat()",
        )

    def test_binaries_checks_shutil_which_and_homebrew_dir(self) -> None:
        alt_dir = self.tmp / "whichbin"
        alt_dir.mkdir(mode=0o755)
        alt_collie = alt_dir / "collie"
        alt_collie.write_bytes(b"#!/bin/sh\n")
        os.chmod(alt_collie, 0o755)
        alt_stat = alt_collie.stat()
        with (
            mock.patch.dict(os.environ, {"PATH": ""}, clear=False),
            mock.patch("shutil.which", return_value=str(alt_collie)),
        ):
            bins = proxy_guard._binaries()
        self.assertTrue(any(os.path.samestat(b, alt_stat) for b in bins))

    def test_binaries_rejects_world_writable_target(self) -> None:
        bad_dir = self.tmp / "badbin"
        bad_dir.mkdir(mode=0o755)
        bad_target = bad_dir / "real-collie"
        bad_target.write_bytes(b"#!/bin/sh\n")
        os.chmod(bad_target, 0o777)
        os.symlink(bad_target, bad_dir / "collie")
        bad_stat = bad_target.stat()
        with mock.patch.dict(os.environ, {"PATH": str(bad_dir)}, clear=False):
            bins = proxy_guard._binaries()
        self.assertFalse(any(os.path.samestat(b, bad_stat) for b in bins))

    def test_trusted_hub_accepts_ipv4_wildcard_listener_and_symlink_binary(self) -> None:
        hub_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        hub_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        hub_sock.bind(("0.0.0.0", 0))
        hub_sock.listen(4)
        hub_port = hub_sock.getsockname()[1]
        self._write_addr(f"127.0.0.1:{hub_port}")
        (self.collie_dir / "hub.pid").write_text(f"{os.getpid()}\n", encoding="ascii")
        try:
            with open(self.db_path, "rb"), _connected_loopback_pair() as (acc, _cli), self._with_symlinked_path():
                self.assertTrue(
                    proxy_guard.trusted_hub(self.collie_dir, acc),
                    "trusted_hub must accept 0.0.0.0:<port> wildcard listener",
                )
        finally:
            hub_sock.close()

    def test_trusted_hub_accepts_ipv6_wildcard_listener(self) -> None:
        try:
            hub_sock = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
            hub_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            hub_sock.bind(("::", 0))
            hub_sock.listen(4)
        except OSError as exc:
            self.skipTest(f"IPv6 wildcard listen unavailable in this environment: {exc}")
        hub_port = hub_sock.getsockname()[1]
        self._write_addr(f"127.0.0.1:{hub_port}")
        (self.collie_dir / "hub.pid").write_text(f"{os.getpid()}\n", encoding="ascii")
        try:
            with open(self.db_path, "rb"), _connected_loopback_pair() as (acc, _cli), self._with_symlinked_path():
                self.assertTrue(
                    proxy_guard.trusted_hub(self.collie_dir, acc),
                    "trusted_hub must accept [::]:<port> dual-stack IPv6 listener in /proc/self/net/tcp6",
                )
        finally:
            hub_sock.close()

    def test_trusted_hub_falls_back_to_proc_scan_when_hub_pid_is_stale(self) -> None:
        hub_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        hub_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        hub_sock.bind(("0.0.0.0", 0))
        hub_sock.listen(4)
        hub_port = hub_sock.getsockname()[1]
        self._write_addr(f"127.0.0.1:{hub_port}")
        # Write a stale / non-existent PID (not our PID!) into hub.pid
        (self.collie_dir / "hub.pid").write_text("9999999\n", encoding="ascii")
        try:
            with open(self.db_path, "rb"), _connected_loopback_pair() as (acc, _cli), self._with_symlinked_path():
                self.assertTrue(
                    proxy_guard.trusted_hub(self.collie_dir, acc),
                    "trusted_hub must fall back to /proc scan when hub.pid is stale",
                )
        finally:
            hub_sock.close()

    def test_trusted_hub_rejects_when_db_not_open_or_wrong_port(self) -> None:
        hub_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        hub_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        hub_sock.bind(("127.0.0.1", 0))
        hub_sock.listen(4)
        hub_port = hub_sock.getsockname()[1]
        self._write_addr(f"127.0.0.1:{hub_port}")
        try:
            # Missing open herd.db descriptor -> must return False
            with _connected_loopback_pair() as (acc, _cli), self._with_symlinked_path():
                self.assertFalse(proxy_guard.trusted_hub(self.collie_dir, acc))

            # Wrong listener port in addr -> must return False even with herd.db open
            self._write_addr("127.0.0.1:65430")
            with open(self.db_path, "rb"), _connected_loopback_pair() as (acc, _cli), self._with_symlinked_path():
                self.assertFalse(proxy_guard.trusted_hub(self.collie_dir, acc))
        finally:
            hub_sock.close()

    def test_trusted_hub_rejects_untrusted_binary_and_closed_peer(self) -> None:
        hub_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        hub_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        hub_sock.bind(("127.0.0.1", 0))
        hub_sock.listen(4)
        hub_port = hub_sock.getsockname()[1]
        self._write_addr(f"127.0.0.1:{hub_port}")
        (self.collie_dir / "hub.pid").write_text(f"{os.getpid()}\n", encoding="ascii")
        try:
            # Untrusted executable (no matching binary in _binaries()) must be rejected
            empty_bin = self.tmp / "emptybin"
            empty_bin.mkdir(mode=0o755)
            with (
                open(self.db_path, "rb"),
                _connected_loopback_pair() as (acc, _cli),
                mock.patch.dict(os.environ, {"PATH": str(empty_bin)}, clear=False),
            ):
                self.assertFalse(proxy_guard.trusted_hub(self.collie_dir, acc))

            # Peer closes socket -> TCP state transitions out of ESTABLISHED (TCP_INFO / TCP_CONNECTION_INFO)
            with open(self.db_path, "rb"), _connected_loopback_pair() as (acc, cli), self._with_symlinked_path():
                self.assertTrue(proxy_guard.trusted_hub(self.collie_dir, acc))
                cli.close()
                time.sleep(0.05)
                self.assertFalse(proxy_guard.trusted_hub(self.collie_dir, acc))
        finally:
            hub_sock.close()

    @unittest.skipUnless(sys.platform == "darwin", "macOS libproc-specific TOCTOU & UID guard tests")
    def test_darwin_rejects_uid_mismatch_and_toctou_start_time_drift(self) -> None:
        hub_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        hub_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        hub_sock.bind(("127.0.0.1", 0))
        hub_sock.listen(4)
        hub_port = hub_sock.getsockname()[1]
        self._write_addr(f"127.0.0.1:{hub_port}")
        (self.collie_dir / "hub.pid").write_text(f"{os.getpid()}\n", encoding="ascii")
        real_bsd = service.darwin_bsdinfo(os.getpid())
        self.assertIsNotNone(real_bsd)
        try:
            # Different UID must be rejected
            with (
                open(self.db_path, "rb"),
                _connected_loopback_pair() as (acc, _cli),
                self._with_symlinked_path(),
                mock.patch.object(proxy_guard, "darwin_bsdinfo", return_value=(real_bsd[0], os.getuid() + 1, real_bsd[2])),
            ):
                self.assertFalse(proxy_guard.trusted_hub(self.collie_dir, acc))

            # Start time drift between initial check and post-FD re-check (PID reuse TOCTOU) must be rejected
            drifted = iter([real_bsd, (real_bsd[0], real_bsd[1], real_bsd[2] + 1)])
            with (
                open(self.db_path, "rb"),
                _connected_loopback_pair() as (acc, _cli),
                self._with_symlinked_path(),
                mock.patch.object(proxy_guard, "darwin_bsdinfo", side_effect=lambda _pid: next(drifted, None)),
            ):
                self.assertFalse(proxy_guard.trusted_hub(self.collie_dir, acc))
        finally:
            hub_sock.close()

    def test_darwin_socket_fdinfo_parser_and_matchers(self) -> None:
        # IPv4 loopback outbound ESTABLISHED
        out4 = _synthetic_darwin_socket_fdinfo(
            family=socket.AF_INET,
            tcp_state=proxy_guard._DARWIN_TSI_S_ESTABLISHED,
            laddr=proxy_guard._IPV4_LOOPBACK,
            lport=54321,
            faddr=proxy_guard._IPV4_LOOPBACK,
            fport=18888,
        )
        p_out4 = proxy_guard._darwin_parse_tcp_socket_info(out4)
        self.assertIsNotNone(p_out4)
        self.assertTrue(proxy_guard._darwin_is_outbound_socket(p_out4, 54321, 18888))
        self.assertFalse(proxy_guard._darwin_is_outbound_socket(p_out4, 18888, 54321))
        self.assertFalse(proxy_guard._darwin_is_listener_socket(p_out4, 54321))

        # IPv4-mapped IPv6 outbound ESTABLISHED
        out6 = _synthetic_darwin_socket_fdinfo(
            family=socket.AF_INET6,
            tcp_state=proxy_guard._DARWIN_TSI_S_ESTABLISHED,
            laddr=proxy_guard._IPV6_MAPPED_LOOPBACK,
            lport=54321,
            faddr=proxy_guard._IPV6_MAPPED_LOOPBACK,
            fport=18888,
        )
        p_out6 = proxy_guard._darwin_parse_tcp_socket_info(out6)
        self.assertTrue(proxy_guard._darwin_is_outbound_socket(p_out6, 54321, 18888))

        # IPv4 wildcard, IPv6 wildcard [::], IPv6 loopback [::1], and IPv4-mapped [::ffff:127.0.0.1] listeners
        for fam, laddr in (
            (socket.AF_INET, proxy_guard._IPV4_ANY),
            (socket.AF_INET, proxy_guard._IPV4_LOOPBACK),
            (socket.AF_INET6, proxy_guard._IPV6_ANY),
            (socket.AF_INET6, proxy_guard._IPV6_LOOPBACK),
            (socket.AF_INET6, proxy_guard._IPV6_MAPPED_LOOPBACK),
        ):
            raw_lis = _synthetic_darwin_socket_fdinfo(
                family=fam,
                tcp_state=proxy_guard._DARWIN_TSI_S_LISTEN,
                laddr=laddr,
                lport=7788,
                faddr=proxy_guard._IPV4_ANY if fam == socket.AF_INET else proxy_guard._IPV6_ANY,
                fport=0,
            )
            parsed_lis = proxy_guard._darwin_parse_tcp_socket_info(raw_lis)
            self.assertTrue(proxy_guard._darwin_is_listener_socket(parsed_lis, 7788))
            self.assertFalse(proxy_guard._darwin_is_listener_socket(parsed_lis, 7789))

        # Non-TCP socket or non-ESTABLISHED state must be rejected
        udp_raw = _synthetic_darwin_socket_fdinfo(
            family=socket.AF_INET,
            tcp_state=proxy_guard._DARWIN_TSI_S_ESTABLISHED,
            laddr=proxy_guard._IPV4_LOOPBACK,
            lport=54321,
            faddr=proxy_guard._IPV4_LOOPBACK,
            fport=18888,
            soi_type=socket.SOCK_DGRAM,
            soi_kind=1,
        )
        self.assertIsNone(proxy_guard._darwin_parse_tcp_socket_info(udp_raw))

        closed_raw = _synthetic_darwin_socket_fdinfo(
            family=socket.AF_INET,
            tcp_state=5,  # CLOSE_WAIT
            laddr=proxy_guard._IPV4_LOOPBACK,
            lport=54321,
            faddr=proxy_guard._IPV4_LOOPBACK,
            fport=18888,
        )
        self.assertFalse(
            proxy_guard._darwin_is_outbound_socket(proxy_guard._darwin_parse_tcp_socket_info(closed_raw), 54321, 18888)
        )

    def test_sockets_parses_synthetic_tcp_and_tcp6_wildcard_tables(self) -> None:
        uid = os.getuid()
        hub_port = 7788
        lo4 = proxy_guard._proc_ipv4_hex("127.0.0.1")
        v6_zero = "0" * 32
        v6_lo = proxy_guard._proc_ipv6_hex("::1")

        with _connected_loopback_pair() as (acc, _cli):
            local_port = acc.getsockname()[1]
            peer_port = acc.getpeername()[1]
            raw_acc_ino = os.fstat(acc.fileno()).st_ino
            acc_ino = raw_acc_ino if raw_acc_ino > 0 else 9876543
            fstat_ctx = (
                mock.patch("os.fstat", return_value=mock.Mock(st_ino=acc_ino))
                if raw_acc_ino <= 0
                else contextmanager(lambda: (yield))()
            )
            out_ino = 12345678
            lis_v4_ino = 22334455
            lis_v6_ino = 33445566

            tcp_header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
            tcp_base = (
                tcp_header
                + f"   0: {lo4}:{local_port:04X} {lo4}:{peer_port:04X} 01 00000000:00000000 00:00000000 00000000 {uid} 0 {acc_ino}\n"
                + f"   1: {lo4}:{peer_port:04X} {lo4}:{local_port:04X} 01 00000000:00000000 00:00000000 00000000 {uid} 0 {out_ino}\n"
            )

            with fstat_ctx:
                # Case 1: IPv4 wildcard 0.0.0.0:7788 in tcp, empty tcp6
                tcp_p = self.tmp / "tcp_v4wild"
                tcp6_p = self.tmp / "tcp6_empty"
                tcp_p.write_text(
                    tcp_base + f"   2: 00000000:{hub_port:04X} 00000000:0000 0A 00000000:00000000 00:00000000 00000000 {uid} 0 {lis_v4_ino}\n",
                    encoding="ascii",
                )
                tcp6_p.write_text(tcp_header, encoding="ascii")
                res1 = proxy_guard._sockets(acc, hub_port, tcp_path=tcp_p, tcp6_path=tcp6_p)
                self.assertEqual(res1, (out_ino, {lis_v4_ino}))

                # Case 2: IPv6 wildcard [::]:7788 in tcp6 (default Go `:7788` bind), no listener in tcp
                tcp_only_conn = self.tmp / "tcp_conn_only"
                tcp6_wild = self.tmp / "tcp6_v6wild"
                tcp_only_conn.write_text(tcp_base, encoding="ascii")
                tcp6_wild.write_text(
                    tcp_header
                    + f"   0: {v6_zero}:{hub_port:04X} {v6_zero}:0000 0A 00000000:00000000 00:00000000 00000000 {uid} 0 {lis_v6_ino}\n",
                    encoding="ascii",
                )
                res2 = proxy_guard._sockets(acc, hub_port, tcp_path=tcp_only_conn, tcp6_path=tcp6_wild)
                self.assertEqual(res2, (out_ino, {lis_v6_ino}))

                # Case 3: IPv6 loopback [::1]:7788 in tcp6
                tcp6_lo = self.tmp / "tcp6_v6lo"
                tcp6_lo.write_text(
                    tcp_header
                    + f"   0: {v6_lo}:{hub_port:04X} {v6_zero}:0000 0A 00000000:00000000 00:00000000 00000000 {uid} 0 {lis_v6_ino}\n",
                    encoding="ascii",
                )
                res3 = proxy_guard._sockets(acc, hub_port, tcp_path=tcp_only_conn, tcp6_path=tcp6_lo)
                self.assertEqual(res3, (out_ino, {lis_v6_ino}))

                # Case 4: Listener owned by different UID must be rejected
                tcp6_wrong_uid = self.tmp / "tcp6_wrong_uid"
                tcp6_wrong_uid.write_text(
                    tcp_header
                    + f"   0: {v6_zero}:{hub_port:04X} {v6_zero}:0000 0A 00000000:00000000 00:00000000 00000000 {uid + 1} 0 {lis_v6_ino}\n",
                    encoding="ascii",
                )
                self.assertIsNone(proxy_guard._sockets(acc, hub_port, tcp_path=tcp_only_conn, tcp6_path=tcp6_wrong_uid))

    def test_hub_port_accepts_loopback_and_wildcard_addr_formats(self) -> None:
        for raw, expected in [
            ("127.0.0.1:7788", 7788),
            ("0.0.0.0:7788", 7788),
            ("[::]:7788", 7788),
            ("[::1]:7788", 7788),
            ("localhost:7788", 7788),
            (":7788", 7788),
            ("192.168.1.2:7788", None),
            ("example.com:7788", None),
            ("127.0.0.1:80", None),
        ]:
            self._write_addr(raw)
            self.assertEqual(service.hub_port(self.collie_dir), expected, f"addr={raw!r}")


if __name__ == "__main__":
    unittest.main()

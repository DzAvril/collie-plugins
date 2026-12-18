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
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import proxy_guard  # noqa: E402
import service  # noqa: E402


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
        # Symlinked `collie` binary on PATH pointing to current Python interpreter
        # so /proc/<our-pid>/exe matches _binaries() via stat() (not lstat()).
        self.collie_link = self.bin_dir / "collie"
        os.symlink(Path(sys.executable).resolve(), self.collie_link)

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _write_addr(self, addr_text: str) -> None:
        (self.collie_dir / "addr").write_text(addr_text + "\n", encoding="ascii")

    def _with_symlinked_path(self):
        return mock.patch.dict(os.environ, {"PATH": str(self.bin_dir)}, clear=False)

    def test_binaries_follows_symlinks_and_path_entries(self) -> None:
        exe_stat = Path(sys.executable).resolve().stat()
        with self._with_symlinked_path():
            bins = proxy_guard._binaries()
        self.assertTrue(
            any(os.path.samestat(b, exe_stat) for b in bins),
            "Symlinked PATH binary must be accepted by _binaries() using stat()",
        )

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

    def test_sockets_parses_synthetic_tcp_and_tcp6_wildcard_tables(self) -> None:
        uid = os.getuid()
        hub_port = 7788
        lo4 = proxy_guard._proc_ipv4_hex("127.0.0.1")
        v6_zero = "0" * 32
        v6_lo = proxy_guard._proc_ipv6_hex("::1")

        with _connected_loopback_pair() as (acc, _cli):
            local_port = acc.getsockname()[1]
            peer_port = acc.getpeername()[1]
            acc_ino = os.fstat(acc.fileno()).st_ino
            out_ino = 12345678
            lis_v4_ino = 22334455
            lis_v6_ino = 33445566

            tcp_header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
            tcp_base = (
                tcp_header
                + f"   0: {lo4}:{local_port:04X} {lo4}:{peer_port:04X} 01 00000000:00000000 00:00000000 00000000 {uid} 0 {acc_ino}\n"
                + f"   1: {lo4}:{peer_port:04X} {lo4}:{local_port:04X} 01 00000000:00000000 00:00000000 00000000 {uid} 0 {out_ino}\n"
            )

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

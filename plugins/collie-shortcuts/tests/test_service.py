"""Unit tests for service.py lifecycle, config validation, and permissions."""

from __future__ import annotations

import json
import stat
import tempfile
import unittest
from pathlib import Path

import service


class ServiceTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.collie_dir = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_initialize_creates_private_dir_and_0600_config_with_token(self) -> None:
        service.initialize(self.collie_dir)
        plugin_dir = self.collie_dir / service.PLUGIN
        cfg_path = plugin_dir / "config.json"

        self.assertTrue(plugin_dir.is_dir())
        self.assertEqual(stat.S_IMODE(plugin_dir.lstat().st_mode), 0o700)
        self.assertTrue(cfg_path.is_file())
        self.assertEqual(stat.S_IMODE(cfg_path.lstat().st_mode), 0o600)

        cfg = service.load_config(self.collie_dir, require_private=True)
        self.assertEqual(cfg["host"], "127.0.0.1")
        self.assertEqual(cfg["port"], 0)
        self.assertGreaterEqual(len(cfg["shortcuts_token"]), 32)

    def test_config_validation_rejects_unsafe_values(self) -> None:
        service.initialize(self.collie_dir)
        with self.assertRaises(service.ServiceError):
            service.validate_config({"host": "0.0.0.0"})
        with self.assertRaises(service.ServiceError):
            service.validate_config({"port": 80})
        with self.assertRaises(service.ServiceError):
            service.validate_config({"unknown_key": 123})
        with self.assertRaises(service.ServiceError):
            service.validate_config({"public_url": "ftp://example.com"})
        with self.assertRaises(service.ServiceError):
            service.validate_config({"default_timeout": 120})
        with self.assertRaises(service.ServiceError):
            service.validate_config({"max_upload_mb": 200})

    def test_rotate_token_updates_config_and_keeps_0600(self) -> None:
        service.initialize(self.collie_dir)
        old_tok = service.load_config(self.collie_dir)["shortcuts_token"]
        new_tok = service.rotate_token(self.collie_dir)
        self.assertNotEqual(old_tok, new_tok)
        self.assertEqual(service.load_config(self.collie_dir)["shortcuts_token"], new_tok)
        cfg_path = self.collie_dir / service.PLUGIN / "config.json"
        self.assertEqual(stat.S_IMODE(cfg_path.lstat().st_mode), 0o600)

    def test_status_stopped_when_not_running(self) -> None:
        service.initialize(self.collie_dir)
        payload, code = service.status(self.collie_dir)
        self.assertEqual(code, 3)
        self.assertEqual(payload["state"], "stopped")

    def test_icloud_url_whitelist_validation(self) -> None:
        # Allowed: empty string (clearing) and strict https://(www.)icloud.com/shortcuts/<id>
        self.assertEqual(service.validate_icloud_shortcut_url("", "icloud_url_quick"), "")
        self.assertEqual(service.validate_icloud_shortcut_url("   ", "icloud_url_quick"), "")
        self.assertEqual(
            service.validate_icloud_shortcut_url(
                "https://www.icloud.com/shortcuts/0123456789abcdef0123456789abcdef/", "icloud_url_quick"
            ),
            "https://www.icloud.com/shortcuts/0123456789abcdef0123456789abcdef",
        )
        self.assertEqual(
            service.validate_icloud_shortcut_url(
                "https://icloud.com/shortcuts/abcDEF_123456", "icloud_url_siri"
            ),
            "https://icloud.com/shortcuts/abcDEF_123456",
        )

        # Rejected: http, javascript, non-icloud domains, bad paths, query/fragment, creds
        bad_urls = [
            "http://www.icloud.com/shortcuts/0123456789abcdef",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "https://evil.com/shortcuts/0123456789abcdef",
            "https://www.icloud.com.evil.com/shortcuts/0123456789abcdef",
            "https://sub.icloud.com/shortcuts/0123456789abcdef",
            "https://www.icloud.com/notes/0123456789abcdef",
            "https://www.icloud.com/shortcuts/",
            "https://www.icloud.com/shortcuts/../../etc/passwd",
            "https://www.icloud.com/shortcuts/0123456789abcdef?next=https://evil.com",
            "https://www.icloud.com/shortcuts/0123456789abcdef#frag",
            "https://user@www.icloud.com/shortcuts/0123456789abcdef",
            "https://www.icloud.com:8443/shortcuts/0123456789abcdef",
        ]
        for bad in bad_urls:
            with self.subTest(bad=bad):
                with self.assertRaises(service.ServiceError):
                    service.validate_icloud_shortcut_url(bad, "icloud_url_quick")



if __name__ == "__main__":
    unittest.main()

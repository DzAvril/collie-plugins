"""Unit tests for CollieHubClient response parsing."""

from __future__ import annotations

from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from hub_client import CollieHubClient  # noqa: E402


class CollieHubClientParsingTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.client = CollieHubClient(Path(self._tmp.name))

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_send_message_parses_string_dict_and_top_level_entry_ids(self) -> None:
        cases = [
            ({"ok": True, "entry": "e1001"}, "e1001"),
            ({"ok": True, "entry": {"id": "e1002"}}, "e1002"),
            ({"ok": True, "id": "e1003"}, "e1003"),
            ({"ok": True}, ""),
        ]
        for response_payload, expected_id in cases:
            with patch.object(self.client, "_request", return_value=response_payload):
                res = self.client.send_message("hello")
            self.assertEqual(res["entry_id"], expected_id)

    def test_post_reply_parses_string_dict_and_top_level_entry_ids(self) -> None:
        cases = [
            ({"ok": True, "entry": "e2001"}, "e2001"),
            ({"ok": True, "entry": {"id": "e2002"}}, "e2002"),
            ({"ok": True, "id": "e2003"}, "e2003"),
            ({"ok": True}, ""),
        ]
        for response_payload, expected_id in cases:
            with patch.object(self.client, "_request", return_value=response_payload):
                res = self.client.post_reply("daily health briefing")
            self.assertEqual(res["entry_id"], expected_id)


if __name__ == "__main__":
    unittest.main()

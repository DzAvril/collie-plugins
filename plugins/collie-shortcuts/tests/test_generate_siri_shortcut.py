"""Strict binary plist structure tests for scripts/generate_siri_shortcut.py."""

from __future__ import annotations

from pathlib import Path
import plistlib
import re
import sys
import tempfile
import unittest
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scripts import generate_shortcut as sgen
from scripts import generate_siri_shortcut as sirigen

UUID_RE = re.compile(r"^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$")

ALLOWED_SIRI_ACTION_IDENTIFIERS = {
    "is.workflow.actions.alert",
    "is.workflow.actions.conditional",
    "is.workflow.actions.detect.dictionary",
    "is.workflow.actions.dictatetext",
    "is.workflow.actions.documentpicker.open",
    "is.workflow.actions.documentpicker.save",
    "is.workflow.actions.downloadurl",
    "is.workflow.actions.exit",
    "is.workflow.actions.getclipboard",
    "is.workflow.actions.gettext",
    "is.workflow.actions.getvalueforkey",
    "is.workflow.actions.setclipboard",
    "is.workflow.actions.setitemname",
    "is.workflow.actions.speaktext",
}


def _walk_strings(obj: Any) -> list[str]:
    found: list[str] = []
    if isinstance(obj, str):
        found.append(obj)
    elif isinstance(obj, dict):
        for k, v in obj.items():
            if isinstance(k, str):
                found.append(k)
            found.extend(_walk_strings(v))
    elif isinstance(obj, (list, tuple)):
        for item in obj:
            found.extend(_walk_strings(item))
    return found


def _walk_output_uuids(obj: Any) -> list[str]:
    found: list[str] = []
    if isinstance(obj, dict):
        if "OutputUUID" in obj and isinstance(obj["OutputUUID"], str):
            found.append(obj["OutputUUID"])
        for v in obj.values():
            found.extend(_walk_output_uuids(v))
    elif isinstance(obj, (list, tuple)):
        for item in obj:
            found.extend(_walk_output_uuids(item))
    return found


class GenerateSiriShortcutTests(unittest.TestCase):
    def test_binary_plist_reproducible_and_metadata_valid(self) -> None:
        raw1 = sirigen.generate_siri_shortcut_bytes()
        raw2 = sirigen.generate_siri_shortcut_bytes()
        self.assertEqual(raw1, raw2)
        self.assertTrue(raw1.startswith(b"bplist00"))

        parsed = plistlib.loads(raw1)
        self.assertEqual(parsed["WFWorkflowClientVersion"], "1146.16")
        self.assertEqual(parsed["WFWorkflowMinimumClientVersion"], 900)
        self.assertEqual(parsed["WFWorkflowMinimumClientVersionString"], "900")
        self.assertEqual(parsed["WFWorkflowIcon"]["WFWorkflowIconImageData"], b"")
        self.assertFalse(parsed["WFWorkflowHasShortcutInputVariables"])

    def test_shares_config_filename_and_marker_with_send_shortcut(self) -> None:
        self.assertEqual(sirigen.CONFIG_FILENAME, sgen.CONFIG_FILENAME)
        self.assertEqual(sirigen.CONFIG_MARKER, sgen.CONFIG_MARKER)

    def test_actions_uuids_references_and_control_flow_valid(self) -> None:
        parsed = plistlib.loads(sirigen.generate_siri_shortcut_bytes())
        actions = parsed["WFWorkflowActions"]

        seen_uuids: set[str] = set()
        cf_stack: list[tuple[str, int]] = []

        for idx, action in enumerate(actions):
            ident = action.get("WFWorkflowActionIdentifier")
            params = action.get("WFWorkflowActionParameters")
            self.assertIn(ident, ALLOWED_SIRI_ACTION_IDENTIFIERS, f"Action #{idx} unexpected: {ident}")
            self.assertIsInstance(params, dict)

            mode = params.get("WFControlFlowMode")
            action_uuid = params.get("UUID")
            if mode in (0, 1):
                self.assertIsNone(action_uuid)
            else:
                self.assertIsInstance(action_uuid, str)
                self.assertRegex(action_uuid, UUID_RE)
                self.assertNotIn(action_uuid, seen_uuids)

            for ref_uuid in _walk_output_uuids(params):
                self.assertIn(ref_uuid, seen_uuids, f"Action #{idx} references unknown/future UUID {ref_uuid}")

            if action_uuid:
                seen_uuids.add(action_uuid)

            if ident == "is.workflow.actions.conditional":
                gid = params["GroupingIdentifier"]
                self.assertRegex(gid, UUID_RE)
                if mode == 0:
                    cf_stack.append((gid, 0))
                elif mode == 1:
                    self.assertTrue(cf_stack and cf_stack[-1] == (gid, 0))
                    cf_stack[-1] = (gid, 1)
                elif mode == 2:
                    self.assertTrue(cf_stack and cf_stack[-1][0] == gid)
                    cf_stack.pop()

        self.assertEqual(cf_stack, [])

    def test_siri_dictate_post_and_speak_reply_with_error_fallback(self) -> None:
        parsed = plistlib.loads(sirigen.generate_siri_shortcut_bytes())
        actions = parsed["WFWorkflowActions"]

        # Must use hands-free Dictate Text instead of keyboard Ask for Input
        self.assertEqual([a for a in actions if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.ask"], [])
        dictate_actions = [a for a in actions if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.dictatetext"]
        self.assertEqual(len(dictate_actions), 1)
        dictate_params = dictate_actions[0]["WFWorkflowActionParameters"]
        self.assertEqual(dictate_params["WFSpeechLanguage"], "zh-CN")
        self.assertEqual(dictate_params["WFDictateTextStopListening"], "After Pause")
        dictate_uuid = dictate_params["UUID"]

        dl_actions = [a for a in actions if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.downloadurl"]
        self.assertEqual(len(dl_actions), 1)
        dl_params = dl_actions[0]["WFWorkflowActionParameters"]
        self.assertEqual(dl_params["WFHTTPMethod"], "POST")
        self.assertEqual(dl_params["WFHTTPBodyType"], "JSON")
        json_items = dl_params["WFJSONValues"]["Value"]["WFDictionaryFieldValueItems"]
        keys = {item["WFKey"]["Value"]["string"]: item for item in json_items}
        self.assertEqual(keys["wait"]["WFValue"]["Value"]["string"], "true")
        self.assertEqual(keys["source"]["WFValue"]["Value"]["string"], "siri")
        text_att = keys["text"]["WFValue"]["Value"]["attachmentsByRange"]["{0, 1}"]
        self.assertEqual(text_att["OutputUUID"], dictate_uuid)
        self.assertEqual(text_att["OutputName"], "Dictated Text")

        speak_actions = [a["WFWorkflowActionParameters"] for a in actions if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.speaktext"]
        self.assertEqual(len(speak_actions), 3)
        for sp in speak_actions:
            self.assertTrue(sp.get("WFSpeakTextWait"))
            self.assertNotIn("WFSpeakTextText", sp)
            self.assertIn("WFText", sp)
        self.assertTrue(any(sp.get("WFText") == sirigen.SPEAK_CONFIG_MISSING for sp in speak_actions))
        self.assertTrue(any(sp.get("WFText") == sirigen.SPEAK_REQUEST_FAILED for sp in speak_actions))
        reply_speaks = [sp for sp in speak_actions if isinstance(sp.get("WFText"), dict)]
        self.assertEqual(len(reply_speaks), 1)
        self.assertEqual(reply_speaks[0]["WFText"]["WFSerializationType"], "WFTextTokenString")

        for s in _walk_strings(parsed):
            self.assertNotIn("http://", s)
            self.assertNotIn("https://", s)
            self.assertNotIn("Bearer ", s)

    def test_write_siri_shortcut_cli_output(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "test-siri.shortcut"
            written = sirigen.write_siri_shortcut(out)
            self.assertTrue(written.is_file())
            parsed = plistlib.loads(written.read_bytes())
            self.assertIn("WFWorkflowActions", parsed)


if __name__ == "__main__":
    unittest.main()

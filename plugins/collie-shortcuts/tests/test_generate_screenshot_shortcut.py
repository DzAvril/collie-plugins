"""Strict binary plist structure tests for scripts/generate_screenshot_shortcut.py."""

from __future__ import annotations

from pathlib import Path
import plistlib
import re
import subprocess
import sys
import tempfile
import unittest
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scripts import generate_screenshot_shortcut as ssgen
from scripts import generate_shortcut as sgen

UUID_RE = re.compile(r"^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$")

ALLOWED_SCREENSHOT_ACTION_IDENTIFIERS = {
    "is.workflow.actions.alert",
    "is.workflow.actions.ask",
    "is.workflow.actions.choosefromlist",
    "is.workflow.actions.conditional",
    "is.workflow.actions.detect.dictionary",
    "is.workflow.actions.documentpicker.open",
    "is.workflow.actions.downloadurl",
    "is.workflow.actions.exit",
    "is.workflow.actions.gettext",
    "is.workflow.actions.getvalueforkey",
    "is.workflow.actions.getvariable",
    "is.workflow.actions.openurl",
    "is.workflow.actions.repeat.count",
    "is.workflow.actions.selectphoto",
    "is.workflow.actions.setvariable",
    "is.workflow.actions.takescreenshot",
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


class GenerateScreenshotShortcutTests(unittest.TestCase):
    def test_binary_plist_reproducible_and_metadata_valid(self) -> None:
        raw1 = ssgen.generate_screenshot_shortcut_bytes()
        raw2 = ssgen.generate_screenshot_shortcut_bytes()
        self.assertEqual(raw1, raw2)
        self.assertTrue(raw1.startswith(b"bplist00"))

        parsed = plistlib.loads(raw1)
        self.assertEqual(parsed["WFWorkflowClientVersion"], "1146.16")
        self.assertEqual(parsed["WFWorkflowMinimumClientVersion"], 900)
        self.assertEqual(parsed["WFWorkflowMinimumClientVersionString"], "900")
        self.assertEqual(parsed["WFWorkflowIcon"]["WFWorkflowIconImageData"], b"")
        self.assertFalse(parsed["WFWorkflowHasShortcutInputVariables"])

    def test_shares_config_filename_with_send_shortcut(self) -> None:
        self.assertEqual(ssgen.CONFIG_FILENAME, sgen.CONFIG_FILENAME)

    def test_actions_whitelist_uuids_references_and_control_flow_valid(self) -> None:
        parsed = plistlib.loads(ssgen.generate_screenshot_shortcut_bytes())
        actions = parsed["WFWorkflowActions"]
        self.assertGreaterEqual(len(actions), 20)

        seen_uuids: set[str] = set()
        stack: list[dict[str, Any]] = []
        completed_groups: list[tuple[str, str]] = []

        for idx, action in enumerate(actions):
            ident = action.get("WFWorkflowActionIdentifier")
            params = action.get("WFWorkflowActionParameters")
            self.assertIn(
                ident,
                ALLOWED_SCREENSHOT_ACTION_IDENTIFIERS,
                f"Action #{idx} unexpected identifier: {ident}",
            )
            self.assertNotEqual(ident, "is.workflow.actions.text")
            self.assertIsInstance(params, dict)

            mode = params.get("WFControlFlowMode")
            action_uuid = params.get("UUID")
            if mode in (0, 1):
                self.assertIsNone(
                    action_uuid,
                    f"Action #{idx} ({ident}) mode {mode} must omit UUID",
                )
            else:
                self.assertIsInstance(action_uuid, str, f"Action #{idx} missing UUID")
                self.assertRegex(action_uuid, UUID_RE)
                self.assertNotIn(action_uuid, seen_uuids)

            for ref_uuid in _walk_output_uuids(params):
                self.assertRegex(ref_uuid, UUID_RE)
                self.assertIn(
                    ref_uuid,
                    seen_uuids,
                    f"Action #{idx} ({ident}) references unknown or forward OutputUUID {ref_uuid}",
                )

            if action_uuid is not None:
                seen_uuids.add(action_uuid)

            if "WFControlFlowMode" in params:
                gid = params.get("GroupingIdentifier")
                self.assertIsInstance(gid, str)
                self.assertRegex(gid, UUID_RE)
                if mode == 0:
                    self.assertNotIn(gid, [g for g, _ in completed_groups])
                    stack.append({"group_id": gid, "ident": ident, "seen_otherwise": False})
                elif mode == 1:
                    self.assertTrue(stack)
                    top = stack[-1]
                    self.assertEqual(top["group_id"], gid)
                    self.assertEqual(top["ident"], ident)
                    self.assertEqual(ident, "is.workflow.actions.conditional")
                    self.assertFalse(top["seen_otherwise"])
                    top["seen_otherwise"] = True
                elif mode == 2:
                    self.assertTrue(stack)
                    top = stack.pop()
                    self.assertEqual(top["group_id"], gid)
                    self.assertEqual(top["ident"], ident)
                    completed_groups.append((gid, ident))
                else:
                    self.fail(f"Invalid WFControlFlowMode {mode} at action #{idx}")

        self.assertEqual(stack, [])
        self.assertEqual(len(completed_groups), 12)
        self.assertEqual(len({g for g, _ in completed_groups}), 12)
        alerts = [
            a["WFWorkflowActionParameters"].get("WFAlertActionMessage", "")
            for a in actions
            if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.alert"
        ]
        self.assertIn(sgen.ALERT_REQUEST_FAILED, alerts)

    def test_takescreenshot_is_first_before_ask_and_multipart_file_wrapping_is_exact(self) -> None:
        parsed = plistlib.loads(ssgen.generate_screenshot_shortcut_bytes())
        actions = parsed["WFWorkflowActions"]

        # Critical invariant: takescreenshot MUST be action #0 and strictly before any ask/alert
        self.assertEqual(actions[0]["WFWorkflowActionIdentifier"], "is.workflow.actions.takescreenshot")
        screenshot_uuid = actions[0]["WFWorkflowActionParameters"]["UUID"]

        ask_indices = [
            idx
            for idx, a in enumerate(actions)
            if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.ask"
        ]
        self.assertGreaterEqual(len(ask_indices), 1)
        self.assertLess(0, ask_indices[0])

        alert_indices = [
            idx
            for idx, a in enumerate(actions)
            if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.alert"
        ]
        self.assertGreaterEqual(len(alert_indices), 1)
        self.assertLess(0, alert_indices[0])

        by_ident: dict[str, list[dict[str, Any]]] = {}
        for action in actions:
            by_ident.setdefault(action["WFWorkflowActionIdentifier"], []).append(
                action["WFWorkflowActionParameters"]
            )

        # Config open check
        open_params = by_ident["is.workflow.actions.documentpicker.open"][0]
        self.assertEqual(open_params["WFGetFilePath"], sgen.CONFIG_FILENAME)
        self.assertFalse(open_params["WFFileErrorIfNotFound"])
        self.assertFalse(open_params["WFShowFilePicker"])

        # Extract config_dict url & reply_entry_id UUIDs
        dict_actions = by_ident["is.workflow.actions.detect.dictionary"]
        self.assertEqual(len(dict_actions), 2)
        config_dict_uuid = dict_actions[0]["UUID"]
        resp_dict_uuid = dict_actions[1]["UUID"]

        key_actions = by_ident["is.workflow.actions.getvalueforkey"]
        config_keys = [
            p["WFDictionaryKey"]
            for p in key_actions
            if p["WFInput"]["Value"]["OutputUUID"] == config_dict_uuid
        ]
        resp_keys = [
            p["WFDictionaryKey"]
            for p in key_actions
            if p["WFInput"]["Value"]["OutputUUID"] == resp_dict_uuid
        ]
        self.assertEqual(config_keys, ["url", "base_url", "authorization", "shortcuts_token"])
        self.assertEqual(resp_keys, ["display_reply", "menu_items", "reply_entry_id", "web_url"])
        key_uuids = {p["WFDictionaryKey"]: p["UUID"] for p in key_actions}

        # Every single downloadurl MUST target config_dict['url'] (never a dynamic URL)
        dl_actions = by_ident["is.workflow.actions.downloadurl"]
        self.assertEqual(len(dl_actions), 5)
        for idx_dl, dl in enumerate(dl_actions):
            self.assertEqual(dl["WFHTTPMethod"], "POST")
            self.assertTrue(dl["ShowHeaders"])
            self.assertEqual(
                dl["WFURL"]["Value"]["attachmentsByRange"]["{0, 1}"]["OutputUUID"],
                key_uuids["url"],
                f"downloadurl #{idx_dl} must target config_dict['url']",
            )
            hdrs = {
                item["WFKey"]["Value"]["string"]: item["WFValue"]["Value"]["attachmentsByRange"]["{0, 1}"]["OutputUUID"]
                for item in dl["WFHTTPHeaders"]["Value"]["WFDictionaryFieldValueItems"]
            }
            self.assertEqual(hdrs["Authorization"], key_uuids["authorization"])
            self.assertEqual(hdrs["X-Shortcuts-Token"], key_uuids["shortcuts_token"])

        # First downloadurl is multipart/form-data uploading screenshot + optional message
        init_dl = dl_actions[0]
        self.assertEqual(init_dl["WFHTTPBodyType"], "Form")
        form_items = {
            item["WFKey"]["Value"]["string"]: item
            for item in init_dl["WFFormValues"]["Value"]["WFDictionaryFieldValueItems"]
        }
        self.assertEqual(set(form_items.keys()), {"file", "message", "wait"})
        self.assertEqual(form_items["file"]["WFItemType"], 5)
        self.assertEqual(
            form_items["file"]["WFValue"]["WFSerializationType"],
            "WFTokenAttachmentParameterState",
        )
        self.assertEqual(
            form_items["file"]["WFValue"]["Value"]["WFSerializationType"],
            "WFTextTokenAttachment",
        )
        self.assertEqual(
            form_items["file"]["WFValue"]["Value"]["Value"]["OutputUUID"],
            screenshot_uuid,
        )
        self.assertEqual(form_items["message"]["WFItemType"], 0)
        self.assertEqual(
            form_items["message"]["WFValue"]["Value"]["attachmentsByRange"]["{0, 1}"]["OutputUUID"],
            actions[ask_indices[0]]["WFWorkflowActionParameters"]["UUID"],
        )
        self.assertEqual(form_items["wait"]["WFValue"]["Value"]["string"], "true")

        # Wait-more JSON POST uses wait_only="true" & after=reply_entry_id
        json_dls = [d for d in dl_actions if d["WFHTTPBodyType"] == "JSON"]
        self.assertEqual(len(json_dls), 3)
        wait_fields = {
            item["WFKey"]["Value"]["string"]: item["WFValue"]["Value"]
            for item in json_dls[0]["WFJSONValues"]["Value"]["WFDictionaryFieldValueItems"]
        }
        self.assertEqual(set(wait_fields.keys()), {"wait_only", "after"})
        self.assertEqual(wait_fields["wait_only"]["string"], "true")
        self.assertEqual(
            wait_fields["after"]["attachmentsByRange"]["{0, 1}"]["OutputUUID"],
            key_uuids["reply_entry_id"],
        )

    def test_contains_zero_hardcoded_tokens_or_urls(self) -> None:
        raw = ssgen.generate_screenshot_shortcut_bytes()
        parsed = plistlib.loads(raw)
        joined = "\n".join(_walk_strings(parsed))
        raw_latin1 = raw.decode("latin-1")
        for pat in (r"https?://", r"Bearer\s+[A-Za-z0-9._-]{4,}", r"/api/send", r"collie_[a-f0-9]{16,}"):
            self.assertIsNone(re.search(pat, joined, re.IGNORECASE))
            self.assertIsNone(re.search(pat, raw_latin1, re.IGNORECASE))

    def test_cli_generates_valid_shortcut_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            out_file = Path(tmpdir) / "collie-screenshot-unsigned.shortcut"
            proc = subprocess.run(
                [sys.executable, str(REPO_ROOT / "scripts" / "generate_screenshot_shortcut.py"), "-o", str(out_file)],
                check=True,
                capture_output=True,
                text=True,
            )
            self.assertIn("collie-screenshot-unsigned.shortcut", proc.stdout)
            self.assertTrue(out_file.is_file())
            parsed = plistlib.loads(out_file.read_bytes())
            self.assertEqual(
                parsed["WFWorkflowActions"][0]["WFWorkflowActionIdentifier"],
                "is.workflow.actions.takescreenshot",
            )


if __name__ == "__main__":
    unittest.main()

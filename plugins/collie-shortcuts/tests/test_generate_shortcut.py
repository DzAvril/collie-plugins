from __future__ import annotations

import plistlib
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scripts import generate_shortcut as gen

UUID_RE = re.compile(
    r"^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$"
)

ALLOWED_ACTION_IDENTIFIERS = {
    "is.workflow.actions.alert",
    "is.workflow.actions.ask",
    "is.workflow.actions.choosefromlist",
    "is.workflow.actions.choosefrommenu",
    "is.workflow.actions.conditional",
    "is.workflow.actions.detect.dictionary",
    "is.workflow.actions.documentpicker.open",
    "is.workflow.actions.documentpicker.save",
    "is.workflow.actions.downloadurl",
    "is.workflow.actions.exit",
    "is.workflow.actions.getclipboard",
    "is.workflow.actions.gettext",
    "is.workflow.actions.getvalueforkey",
    "is.workflow.actions.getvariable",
    "is.workflow.actions.notification",
    "is.workflow.actions.openurl",
    "is.workflow.actions.repeat.count",
    "is.workflow.actions.selectphoto",
    "is.workflow.actions.setclipboard",
    "is.workflow.actions.setitemname",
    "is.workflow.actions.setvariable",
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


class GenerateShortcutTests(unittest.TestCase):
    def test_binary_plist_parses_cleanly_and_is_reproducible(self) -> None:
        raw1 = gen.generate_shortcut_bytes()
        raw2 = gen.generate_shortcut_bytes()
        self.assertEqual(raw1, raw2)
        self.assertTrue(raw1.startswith(b"bplist00"))

        parsed = plistlib.loads(raw1)
        self.assertIsInstance(parsed, dict)
        self.assertIn("WFWorkflowActions", parsed)
        self.assertIn("WFWorkflowIcon", parsed)
        self.assertIn("WFWorkflowIconImageData", parsed["WFWorkflowIcon"])
        self.assertIsInstance(parsed["WFWorkflowIcon"]["WFWorkflowIconImageData"], bytes)
        self.assertIn("WFWorkflowTypes", parsed)
        self.assertEqual(parsed["WFWorkflowMinimumClientVersion"], 900)
        self.assertEqual(parsed["WFWorkflowMinimumClientVersionString"], "900")
        self.assertIn("ActionExtension", parsed["WFWorkflowTypes"])
        self.assertIn("NCWidget", parsed["WFWorkflowTypes"])

    def test_all_actions_have_valid_identifiers_unique_uuids_and_valid_references(self) -> None:
        parsed = plistlib.loads(gen.generate_shortcut_bytes())
        actions = parsed["WFWorkflowActions"]
        self.assertGreaterEqual(len(actions), 15)

        seen_uuids: set[str] = set()
        for idx, action in enumerate(actions):
            ident = action.get("WFWorkflowActionIdentifier")
            params = action.get("WFWorkflowActionParameters")
            self.assertIn(ident, ALLOWED_ACTION_IDENTIFIERS, f"Action #{idx} has unexpected identifier: {ident}")
            self.assertIsInstance(params, dict)

            # Control-flow Start (0) and Otherwise (1) nodes omit UUID in native
            # Apple Shortcuts plists; all other actions (including End If) have UUID.
            is_cf_open_or_else = params.get("WFControlFlowMode") in (0, 1)
            action_uuid = params.get("UUID")
            if is_cf_open_or_else:
                self.assertIsNone(
                    action_uuid,
                    f"Action #{idx} ({ident}) mode {params.get('WFControlFlowMode')} should not have UUID",
                )
            else:
                self.assertIsInstance(action_uuid, str, f"Action #{idx} missing UUID")
                self.assertRegex(action_uuid, UUID_RE, f"Action #{idx} invalid UUID: {action_uuid}")
                self.assertNotIn(action_uuid, seen_uuids, f"Duplicate action UUID: {action_uuid}")

            # Every referenced OutputUUID must come from an earlier action.
            for ref_uuid in _walk_output_uuids(params):
                self.assertRegex(ref_uuid, UUID_RE)
                self.assertIn(
                    ref_uuid,
                    seen_uuids,
                    f"Action #{idx} ({ident}) references unknown or forward OutputUUID {ref_uuid}",
                )

            if action_uuid is not None:
                seen_uuids.add(action_uuid)

    def test_nested_control_flow_modes_and_group_uuids_match_strictly(self) -> None:
        parsed = plistlib.loads(gen.generate_shortcut_bytes())
        actions = parsed["WFWorkflowActions"]

        # Stack items: dict with group_id, ident, seen_items/otherwise, expected_menu_items
        stack: list[dict[str, Any]] = []
        completed_groups: list[tuple[str, str]] = []

        for idx, action in enumerate(actions):
            ident = action["WFWorkflowActionIdentifier"]
            params = action["WFWorkflowActionParameters"]
            if "WFControlFlowMode" not in params:
                continue

            mode = params["WFControlFlowMode"]
            group_id = params.get("GroupingIdentifier")
            self.assertIsInstance(group_id, str, f"Control flow action #{idx} missing GroupingIdentifier")
            self.assertRegex(group_id, UUID_RE, f"Invalid GroupingIdentifier: {group_id}")

            if mode == 0:
                self.assertNotIn(group_id, [g for g, _ in completed_groups])
                frame: dict[str, Any] = {
                    "group_id": group_id,
                    "ident": ident,
                    "seen_middle": [],
                    "expected_menu_items": None,
                }
                if ident == "is.workflow.actions.repeat.count":
                    self.assertIsInstance(params.get("WFRepeatCount"), int)
                    self.assertGreater(params["WFRepeatCount"], 0)
                elif ident == "is.workflow.actions.choosefrommenu":
                    items = params.get("WFMenuItems")
                    self.assertIsInstance(items, list)
                    self.assertGreaterEqual(len(items), 2)
                    frame["expected_menu_items"] = list(items)
                stack.append(frame)
            elif mode == 1:
                self.assertTrue(stack, f"Unexpected middle control-flow at action #{idx}")
                top = stack[-1]
                self.assertEqual(top["group_id"], group_id, f"Middle group mismatch at action #{idx}")
                self.assertEqual(top["ident"], ident, f"Middle identifier mismatch at action #{idx}")
                if ident == "is.workflow.actions.conditional":
                    self.assertEqual(top["seen_middle"], [], f"Duplicate Otherwise for group {group_id}")
                    top["seen_middle"].append("otherwise")
                elif ident == "is.workflow.actions.choosefrommenu":
                    title = params.get("WFMenuItemTitle")
                    self.assertIsInstance(title, str, f"Menu item at #{idx} missing WFMenuItemTitle")
                    top["seen_middle"].append(title)
                else:
                    self.fail(f"Unexpected WFControlFlowMode=1 for {ident} at action #{idx}")
            elif mode == 2:
                self.assertTrue(stack, f"Unexpected End control-flow at action #{idx}")
                top = stack.pop()
                self.assertEqual(top["group_id"], group_id, f"End group mismatch at action #{idx}")
                self.assertEqual(top["ident"], ident, f"End identifier mismatch at action #{idx}")
                if ident == "is.workflow.actions.choosefrommenu":
                    self.assertEqual(
                        top["seen_middle"],
                        top["expected_menu_items"],
                        "Menu item titles must match WFMenuItems in exact order",
                    )
                elif ident == "is.workflow.actions.repeat.count":
                    self.assertEqual(top["seen_middle"], [])
                completed_groups.append((group_id, ident))
            else:
                self.fail(f"Invalid WFControlFlowMode {mode} at action #{idx}")

        self.assertEqual(stack, [], "Unclosed WFControlFlowMode block(s)")
        # Expected 15 nested control-flow blocks in the unified all-in-one shortcut
        self.assertEqual(len(completed_groups), 15)
        self.assertEqual(len({g for g, _ in completed_groups}), 15)

    def test_workflow_logic_matches_spec(self) -> None:
        parsed = plistlib.loads(gen.generate_shortcut_bytes())
        actions = parsed["WFWorkflowActions"]
        by_ident: dict[str, list[dict[str, Any]]] = {}
        for action in actions:
            by_ident.setdefault(action["WFWorkflowActionIdentifier"], []).append(
                action["WFWorkflowActionParameters"]
            )

        # Clipboard -> Text coercion -> If contains "collie_shortcuts_v1"
        self.assertEqual(actions[0]["WFWorkflowActionIdentifier"], "is.workflow.actions.getclipboard")
        self.assertEqual(actions[1]["WFWorkflowActionIdentifier"], "is.workflow.actions.gettext")
        self.assertEqual(actions[2]["WFWorkflowActionIdentifier"], "is.workflow.actions.conditional")
        if_cb_params = actions[2]["WFWorkflowActionParameters"]
        self.assertEqual(if_cb_params["WFCondition"], gen.WF_CONDITION_CONTAINS)
        self.assertEqual(if_cb_params["WFConditionalActionString"], gen.CONFIG_MARKER)
        self.assertEqual(
            if_cb_params["WFInput"]["Variable"]["Value"]["Aggrandizements"],
            [
                {
                    "CoercionItemClass": "WFStringContentItem",
                    "Type": "WFCoercionVariableAggrandizement",
                }
            ],
        )

        # Set Name before Save File so iOS does not append ".txt" to ".json"
        setname_params = by_ident["is.workflow.actions.setitemname"][0]
        self.assertEqual(setname_params["WFName"], "collie-shortcuts-config.json")
        self.assertTrue(setname_params["WFDontIncludeFileExtension"])

        # Save config: no prompt, overwrite, uses renamed item's exact name in Shortcuts/
        save_params = by_ident["is.workflow.actions.documentpicker.save"][0]
        self.assertFalse(save_params["WFAskWhereToSave"])
        self.assertTrue(save_params["WFSaveFileOverwrite"])
        self.assertNotIn("WFFileDestinationPath", save_params)
        self.assertEqual(
            save_params["WFInput"],
            {
                "Value": {
                    "OutputName": "Renamed Item",
                    "OutputUUID": setname_params["UUID"],
                    "Type": "ActionOutput",
                },
                "WFSerializationType": "WFTextTokenAttachment",
            },
        )

        # Clear clipboard right after saving config and before alert/exit
        empty_text_params = by_ident["is.workflow.actions.gettext"][1]
        self.assertEqual(empty_text_params["WFTextActionText"], "")

        setcb_params = by_ident["is.workflow.actions.setclipboard"][0]
        self.assertEqual(
            setcb_params["WFInput"],
            {
                "Value": {
                    "OutputName": "Text",
                    "OutputUUID": empty_text_params["UUID"],
                    "Type": "ActionOutput",
                },
                "WFSerializationType": "WFTextTokenAttachment",
            },
        )

        # Verify exact action sequence in the save-config branch (before Otherwise)
        otherwise_idx = next(
            i
            for i, a in enumerate(actions)
            if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.conditional"
            and a["WFWorkflowActionParameters"].get("WFControlFlowMode") == 1
        )
        save_branch_idents = [a["WFWorkflowActionIdentifier"] for a in actions[3:otherwise_idx]]
        self.assertEqual(
            save_branch_idents,
            [
                "is.workflow.actions.setitemname",
                "is.workflow.actions.documentpicker.save",
                "is.workflow.actions.gettext",
                "is.workflow.actions.setclipboard",
                "is.workflow.actions.alert",
                "is.workflow.actions.exit",
            ],
        )
        alert_saved_params = actions[otherwise_idx - 2]["WFWorkflowActionParameters"]
        self.assertEqual(
            alert_saved_params["WFAlertActionMessage"],
            "Collie 配置已保存 ✓，已自动清空剪贴板，再次运行即可发消息",
        )

        # Open config: no picker, no error if not found
        open_params = by_ident["is.workflow.actions.documentpicker.open"][0]
        self.assertFalse(open_params["WFShowFilePicker"])
        self.assertFalse(open_params["WFFileErrorIfNotFound"])
        self.assertEqual(open_params["WFGetFilePath"], "collie-shortcuts-config.json")

        # Dictionary keys: config dict (url, base_url, authorization, shortcuts_token)
        # + API response dict (display_reply, menu_items, reply_entry_id, web_url)
        dict_actions = by_ident["is.workflow.actions.detect.dictionary"]
        self.assertEqual(len(dict_actions), 2)
        config_dict_uuid = dict_actions[0]["UUID"]
        resp_dict_uuid = dict_actions[1]["UUID"]

        key_actions = by_ident["is.workflow.actions.getvalueforkey"]
        config_key_actions = [
            p for p in key_actions if p["WFInput"]["Value"]["OutputUUID"] == config_dict_uuid
        ]
        resp_key_actions = [
            p for p in key_actions if p["WFInput"]["Value"]["OutputUUID"] == resp_dict_uuid
        ]
        self.assertEqual(
            [p["WFDictionaryKey"] for p in config_key_actions],
            ["url", "base_url", "authorization", "shortcuts_token"],
        )
        self.assertEqual(
            [p["WFDictionaryKey"] for p in resp_key_actions],
            ["display_reply", "menu_items", "reply_entry_id", "web_url"],
        )
        key_uuids = {p["WFDictionaryKey"]: p["UUID"] for p in key_actions}

        # Share Sheet enabled on unified shortcut
        self.assertTrue(parsed["WFWorkflowHasShortcutInputVariables"])
        self.assertIn("ActionExtension", parsed["WFWorkflowTypes"])
        self.assertEqual(
            parsed["WFWorkflowInputContentItemClasses"],
            ["WFImageContentItem", "WFPhotoMediaContentItem", "WFGenericFileContentItem"],
        )

        # Download URL actions: 2 multipart Form uploads (Share Sheet + in-loop photo)
        # + 4 JSON POSTs (initial text, /api/wait, loop text, dynamic option with reply_to)
        dl_actions = by_ident["is.workflow.actions.downloadurl"]
        self.assertEqual(len(dl_actions), 6)
        form_dls = [d for d in dl_actions if d["WFHTTPBodyType"] == "Form"]
        json_dls = [d for d in dl_actions if d["WFHTTPBodyType"] == "JSON"]
        self.assertEqual(len(form_dls), 2)
        self.assertEqual(len(json_dls), 4)

        # Every multipart Form upload MUST use WFTokenAttachmentParameterState for WFItemType=5
        for dl in form_dls:
            self.assertEqual(dl["WFHTTPMethod"], "POST")
            self.assertTrue(dl["ShowHeaders"])
            form_items = {
                item["WFKey"]["Value"]["string"]: item
                for item in dl["WFFormValues"]["Value"]["WFDictionaryFieldValueItems"]
            }
            self.assertEqual(set(form_items.keys()), {"file", "text", "wait"})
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
                form_items["file"]["WFValue"]["Value"]["Value"]["Type"],
                "ActionOutput",
            )
            self.assertEqual(form_items["wait"]["WFValue"]["Value"]["string"], "true")

        # Every single downloadurl action MUST target config_dict["url"] (never a dynamic URL from resp_dict,
        # which triggers iOS Shortcuts "此操作无法在当前用户界面中运行。" in Compact UI / Siri / Home Screen).
        for idx_dl, dl in enumerate(dl_actions):
            self.assertEqual(
                dl["WFURL"]["Value"]["attachmentsByRange"]["{0, 1}"]["OutputUUID"],
                key_uuids["url"],
                f"downloadurl #{idx_dl} must target config_dict['url']",
            )

        # Wait-more JSON POST targets config_dict["url"] (/api/send) with wait_only="true" & after=reply_entry_id
        wait_dl = json_dls[1]
        self.assertEqual(
            wait_dl["WFURL"]["Value"]["attachmentsByRange"]["{0, 1}"]["OutputUUID"],
            key_uuids["url"],
        )
        wait_fields = {
            item["WFKey"]["Value"]["string"]: item["WFValue"]["Value"]
            for item in wait_dl["WFJSONValues"]["Value"]["WFDictionaryFieldValueItems"]
        }
        self.assertEqual(set(wait_fields.keys()), {"wait_only", "after"})
        self.assertEqual(wait_fields["wait_only"]["string"], "true")
        self.assertEqual(
            wait_fields["after"]["attachmentsByRange"]["{0, 1}"]["OutputUUID"],
            key_uuids["reply_entry_id"],
        )

        # Dynamic option JSON POST includes text, reply_to (referencing reply_entry_id), and wait="true"
        opt_dl = json_dls[3]
        opt_fields = {
            item["WFKey"]["Value"]["string"]: item["WFValue"]["Value"]
            for item in opt_dl["WFJSONValues"]["Value"]["WFDictionaryFieldValueItems"]
        }
        self.assertEqual(set(opt_fields.keys()), {"text", "reply_to", "wait"})
        self.assertEqual(
            opt_fields["reply_to"]["attachmentsByRange"]["{0, 1}"]["OutputUUID"],
            key_uuids["reply_entry_id"],
        )
        self.assertEqual(opt_fields["wait"]["string"], "true")

        # Repeat loop (20 rounds) + Choose from List (dynamic menu_items + display_reply prompt)
        repeat_actions = by_ident["is.workflow.actions.repeat.count"]
        self.assertEqual(len(repeat_actions), 2)
        self.assertEqual(repeat_actions[0]["WFRepeatCount"], gen.CHAT_MAX_ROUNDS)

        cfl_actions = by_ident["is.workflow.actions.choosefromlist"]
        self.assertEqual(len(cfl_actions), 1)
        self.assertEqual(
            cfl_actions[0]["WFInput"]["Value"]["OutputUUID"],
            key_uuids["menu_items"],
        )
        self.assertEqual(
            cfl_actions[0]["WFChooseFromListActionPrompt"]["Value"]["attachmentsByRange"]["{0, 1}"]["OutputUUID"],
            key_uuids["display_reply"],
        )
        self.assertFalse(cfl_actions[0]["WFChooseFromListActionSelectMultiple"])

        # All 5 fixed menu options handled via WFCondition == EQUALS (4)
        eq_strings = [
            a["WFWorkflowActionParameters"]["WFConditionalActionString"]
            for a in actions
            if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.conditional"
            and a["WFWorkflowActionParameters"].get("WFCondition") == gen.WF_CONDITION_EQUALS
        ]
        self.assertEqual(
            eq_strings,
            [gen.OPT_CLOSE, gen.OPT_OPEN_WEB, gen.OPT_WAIT_MORE, gen.OPT_CONTINUE, gen.OPT_SEND_IMAGE],
        )

        # In-loop Select Photos + Open URLs (base_url primary, web_url fallback)
        self.assertEqual(len(by_ident["is.workflow.actions.selectphoto"]), 1)
        open_url_actions = by_ident["is.workflow.actions.openurl"]
        self.assertEqual(len(open_url_actions), 2)
        self.assertEqual(open_url_actions[0]["WFInput"]["Value"]["OutputUUID"], key_uuids["base_url"])
        self.assertEqual(open_url_actions[1]["WFInput"]["Value"]["OutputUUID"], key_uuids["web_url"])

    def test_contains_zero_hardcoded_tokens_or_urls(self) -> None:
        raw = gen.generate_shortcut_bytes()
        parsed = plistlib.loads(raw)
        all_strings = _walk_strings(parsed)
        joined = "\n".join(all_strings)
        raw_latin1 = raw.decode("latin-1")

        forbidden_patterns = [
            r"https?://",
            r"Bearer\s+[A-Za-z0-9._-]{4,}",
            r"collie\.example\.com",
            r"/api/send",
            r"/plugins/collie-shortcuts",
            r"collie_[a-f0-9]{16,}",
            r"sk-[a-zA-Z0-9]{10,}",
        ]
        for pat in forbidden_patterns:
            self.assertIsNone(
                re.search(pat, joined, re.IGNORECASE),
                f"Generated shortcut strings must not contain hardcoded URL/token matching {pat!r}",
            )
            self.assertIsNone(
                re.search(pat, raw_latin1, re.IGNORECASE),
                f"Generated shortcut binary bytes must not contain hardcoded URL/token matching {pat!r}",
            )

    def test_cli_generates_valid_shortcut_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            out_file = Path(tmpdir) / "collie-send-unsigned.shortcut"
            proc = subprocess.run(
                [sys.executable, str(REPO_ROOT / "scripts" / "generate_shortcut.py"), "-o", str(out_file)],
                check=True,
                capture_output=True,
                text=True,
            )
            self.assertIn("collie-send-unsigned.shortcut", proc.stdout)
            self.assertTrue(out_file.is_file())
            parsed = plistlib.loads(out_file.read_bytes())
            self.assertEqual(len(parsed["WFWorkflowActions"]), 91)
            alerts = [
                a["WFWorkflowActionParameters"].get("WFAlertActionMessage", "")
                for a in parsed["WFWorkflowActions"]
                if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.alert"
            ]
            self.assertIn(gen.ALERT_REQUEST_FAILED, alerts)

    def test_share_image_shortcut_plist_structure_and_logic(self) -> None:
        raw1 = gen.generate_share_image_shortcut_bytes()
        raw2 = gen.generate_share_image_shortcut_bytes()
        self.assertEqual(raw1, raw2)
        self.assertTrue(raw1.startswith(b"bplist00"))

        parsed = plistlib.loads(raw1)
        self.assertTrue(parsed["WFWorkflowHasShortcutInputVariables"])
        self.assertIn("ActionExtension", parsed["WFWorkflowTypes"])
        self.assertEqual(
            parsed["WFWorkflowInputContentItemClasses"],
            ["WFImageContentItem", "WFPhotoMediaContentItem", "WFGenericFileContentItem"],
        )

        actions = parsed["WFWorkflowActions"]
        self.assertEqual(len(actions), 46)

        # Strict action ID whitelist, UUID uniqueness, backward references, and control-flow matching
        seen_uuids: set[str] = set()
        stack: list[dict[str, Any]] = []
        completed_groups: list[tuple[str, str]] = []

        for idx, action in enumerate(actions):
            ident = action.get("WFWorkflowActionIdentifier")
            params = action.get("WFWorkflowActionParameters")
            self.assertIn(ident, ALLOWED_ACTION_IDENTIFIERS, f"Image action #{idx} invalid ident: {ident}")
            self.assertIsInstance(params, dict)

            is_cf_open_or_else = params.get("WFControlFlowMode") in (0, 1)
            action_uuid = params.get("UUID")
            if is_cf_open_or_else:
                self.assertIsNone(action_uuid, f"Image action #{idx} mode {params.get('WFControlFlowMode')} should omit UUID")
            else:
                self.assertIsInstance(action_uuid, str, f"Image action #{idx} missing UUID")
                self.assertRegex(action_uuid, UUID_RE)
                self.assertNotIn(action_uuid, seen_uuids)

            for ref_uuid in _walk_output_uuids(params):
                self.assertRegex(ref_uuid, UUID_RE)
                self.assertIn(ref_uuid, seen_uuids, f"Image action #{idx} forward/unknown OutputUUID {ref_uuid}")

            if action_uuid is not None:
                seen_uuids.add(action_uuid)

            if "WFControlFlowMode" in params:
                mode = params["WFControlFlowMode"]
                group_id = params.get("GroupingIdentifier")
                self.assertRegex(group_id, UUID_RE)
                if mode == 0:
                    self.assertNotIn(group_id, [g for g, _ in completed_groups])
                    frame: dict[str, Any] = {
                        "group_id": group_id,
                        "ident": ident,
                        "seen_middle": [],
                        "expected_menu_items": list(params["WFMenuItems"]) if ident == "is.workflow.actions.choosefrommenu" else None,
                    }
                    stack.append(frame)
                elif mode == 1:
                    top = stack[-1]
                    self.assertEqual(top["group_id"], group_id)
                    self.assertEqual(top["ident"], ident)
                    if ident == "is.workflow.actions.conditional":
                        self.assertEqual(top["seen_middle"], [])
                        top["seen_middle"].append("otherwise")
                    elif ident == "is.workflow.actions.choosefrommenu":
                        top["seen_middle"].append(params["WFMenuItemTitle"])
                elif mode == 2:
                    top = stack.pop()
                    self.assertEqual(top["group_id"], group_id)
                    self.assertEqual(top["ident"], ident)
                    if ident == "is.workflow.actions.choosefrommenu":
                        self.assertEqual(top["seen_middle"], top["expected_menu_items"])
                    completed_groups.append((group_id, ident))

        self.assertEqual(stack, [])
        self.assertEqual(len(completed_groups), 6)
        self.assertEqual(len({g for g, _ in completed_groups}), 6)

        by_ident: dict[str, list[dict[str, Any]]] = {}
        for action in actions:
            by_ident.setdefault(action["WFWorkflowActionIdentifier"], []).append(
                action["WFWorkflowActionParameters"]
            )

        # Shared config filename + Select Photos fallback + ExtensionInput
        self.assertEqual(by_ident["is.workflow.actions.documentpicker.open"][0]["WFGetFilePath"], gen.CONFIG_FILENAME)
        self.assertFalse(by_ident["is.workflow.actions.selectphoto"][0]["WFSelectMultiplePhotos"])
        self.assertEqual(
            by_ident["is.workflow.actions.getvariable"][0]["WFVariable"]["Value"]["Type"],
            "ExtensionInput",
        )

        # Multipart Form upload with file (WFItemType=5), text (WFItemType=0), wait="true"
        dl = by_ident["is.workflow.actions.downloadurl"][0]
        self.assertEqual(dl["WFHTTPMethod"], "POST")
        self.assertEqual(dl["WFHTTPBodyType"], "Form")
        form_items = {
            item["WFKey"]["Value"]["string"]: item
            for item in dl["WFFormValues"]["Value"]["WFDictionaryFieldValueItems"]
        }
        self.assertEqual(set(form_items.keys()), {"file", "text", "wait"})
        self.assertEqual(form_items["file"]["WFItemType"], 5)
        self.assertEqual(form_items["file"]["WFValue"]["WFSerializationType"], "WFTokenAttachmentParameterState")
        self.assertEqual(form_items["file"]["WFValue"]["Value"]["WFSerializationType"], "WFTextTokenAttachment")
        self.assertEqual(form_items["text"]["WFItemType"], 0)
        self.assertEqual(form_items["wait"]["WFItemType"], 0)
        self.assertEqual(form_items["wait"]["WFValue"]["Value"]["string"], "true")

        # Reply menu has 2 options: 打开 Collie 网页, 关闭
        menu_actions = by_ident["is.workflow.actions.choosefrommenu"]
        self.assertEqual(menu_actions[0]["WFMenuItems"], [gen.MENU_OPT_OPEN_WEB, gen.MENU_OPT_CLOSE])

        # Zero hardcoded URLs or tokens
        all_strings = "\n".join(_walk_strings(parsed))
        self.assertNotRegex(all_strings, r"https?://|Bearer\s+[A-Za-z0-9._-]{4,}|collie\.example\.com")

        # CLI --kind image generates the exact same bytes
        with tempfile.TemporaryDirectory() as tmpdir:
            out_file = Path(tmpdir) / "collie-share-image-unsigned.shortcut"
            proc = subprocess.run(
                [sys.executable, str(REPO_ROOT / "scripts" / "generate_shortcut.py"), "--kind", "image", "-o", str(out_file)],
                check=True,
                capture_output=True,
                text=True,
            )
            self.assertIn("collie-share-image-unsigned.shortcut", proc.stdout)
            self.assertEqual(out_file.read_bytes(), raw1)


if __name__ == "__main__":
    unittest.main()

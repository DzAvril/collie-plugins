#!/usr/bin/env python3
"""Zero-dependency generator for the unsigned Apple Shortcuts workflow plist
("问 Collie" / collie-siri-unsigned.shortcut).

Generates a standard binary plist (.shortcut) with zero hardcoded tokens or URLs,
sharing the exact same iCloud config file (`Shortcuts/collie-shortcuts-config.json`)
as "发给 Collie", capturing hands-free Chinese voice input via `Dictate Text`
(`is.workflow.actions.dictatetext`, stopping after pause), posting directly to
`config_dict['url']` (`/api/send`) with `wait="true"` and `source="siri"`, and
speaking the Markdown-stripped `display_reply` aloud via
`is.workflow.actions.speaktext` (`WFText`).

Sign on macOS via:
    shortcuts sign --mode anyone \
        -i collie-siri-unsigned.shortcut \
        -o static/collie-siri.shortcut
"""

from __future__ import annotations

import argparse
import base64
import hashlib
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
from typing import Any
import uuid

SHORTCUT_NAME = "问 Collie"
CONFIG_FILENAME = "collie-shortcuts-config.json"
CONFIG_MARKER = "collie_shortcuts_v1"

DICTATE_LANGUAGE = "zh-CN"
DICTATE_STOP_LISTENING = "After Pause"
ALERT_CONFIG_SAVED = "Collie 配置已保存 ✓，已自动清空剪贴板，再次运行即可语音问 Collie"
SPEAK_CONFIG_MISSING = "请先在 Collie 侧边栏复制配置后再使用语音问答"
SPEAK_REQUEST_FAILED = "请求失败，可能 Token 无效或网络异常，请检查 Collie 配置"

_UUID_NAMESPACE = uuid.UUID("8f4e21a9-5c63-4d17-a2b8-7e9f0c3a1d54")

# WFCondition integer codes in Apple Shortcuts.
WF_CONDITION_CONTAINS = 99
WF_CONDITION_DOES_NOT_HAVE_ANY_VALUE = 101

# WFControlFlowMode integer codes.
WF_CONTROL_FLOW_START = 0
WF_CONTROL_FLOW_OTHERWISE = 1
WF_CONTROL_FLOW_END = 2


def _stable_uuid(label: str) -> str:
    return str(uuid.uuid5(_UUID_NAMESPACE, f"collie-siri-shortcut:v1:{label}")).upper()


def _action_output_attachment(output_uuid: str, output_name: str) -> dict[str, Any]:
    return {
        "Value": {
            "OutputName": output_name,
            "OutputUUID": output_uuid,
            "Type": "ActionOutput",
        },
        "WFSerializationType": "WFTextTokenAttachment",
    }


def _conditional_input(
    output_uuid: str,
    output_name: str,
    *,
    coerce_to_string: bool = False,
) -> dict[str, Any]:
    attachment = _action_output_attachment(output_uuid, output_name)
    if coerce_to_string:
        attachment["Value"]["Aggrandizements"] = [
            {
                "CoercionItemClass": "WFStringContentItem",
                "Type": "WFCoercionVariableAggrandizement",
            }
        ]
    return {
        "Type": "Variable",
        "Variable": attachment,
    }


def _literal_token_string(text: str) -> dict[str, Any]:
    return {
        "Value": {
            "attachmentsByRange": {},
            "string": text,
        },
        "WFSerializationType": "WFTextTokenString",
    }


def _action_token_string(output_uuid: str, output_name: str) -> dict[str, Any]:
    return {
        "Value": {
            "attachmentsByRange": {
                "{0, 1}": {
                    "OutputName": output_name,
                    "OutputUUID": output_uuid,
                    "Type": "ActionOutput",
                },
            },
            "string": "\ufffc",
        },
        "WFSerializationType": "WFTextTokenString",
    }


def _dict_field_value(items: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "Value": {
            "WFDictionaryFieldValueItems": items,
        },
        "WFSerializationType": "WFDictionaryFieldValue",
    }


def _dict_text_item(key: str, value_uuid: str, value_output_name: str) -> dict[str, Any]:
    return {
        "WFItemType": 0,
        "WFKey": _literal_token_string(key),
        "WFValue": _action_token_string(value_uuid, value_output_name),
    }


def _dict_literal_text_item(key: str, value: str) -> dict[str, Any]:
    return {
        "WFItemType": 0,
        "WFKey": _literal_token_string(key),
        "WFValue": _literal_token_string(value),
    }


def _make_action(identifier: str, params: dict[str, Any]) -> dict[str, Any]:
    return {
        "WFWorkflowActionIdentifier": identifier,
        "WFWorkflowActionParameters": params,
    }


def build_siri_shortcut_plist() -> dict[str, Any]:
    """Build the Apple Shortcuts workflow dictionary for '问 Collie'."""
    uuid_clipboard = _stable_uuid("action:getclipboard")
    uuid_clipboard_text = _stable_uuid("action:clipboard_text")
    uuid_named_config = _stable_uuid("action:named_config")
    uuid_save_config = _stable_uuid("action:save_config")
    uuid_empty_text = _stable_uuid("action:empty_text")
    uuid_clear_clipboard = _stable_uuid("action:clear_clipboard")
    uuid_alert_saved = _stable_uuid("action:alert_saved")
    uuid_exit_saved = _stable_uuid("action:exit_saved")
    uuid_get_file = _stable_uuid("action:get_file")
    uuid_speak_missing = _stable_uuid("action:speak_missing")
    uuid_exit_missing = _stable_uuid("action:exit_missing")
    uuid_config_dict = _stable_uuid("action:config_dict")
    uuid_val_url = _stable_uuid("action:val_url")
    uuid_val_auth = _stable_uuid("action:val_authorization")
    uuid_val_token = _stable_uuid("action:val_shortcuts_token")
    uuid_dictate = _stable_uuid("action:dictate_prompt")
    uuid_exit_dictate_empty = _stable_uuid("action:exit_dictate_empty")
    uuid_endif_dictate_empty = _stable_uuid("action:endif_dictate_empty")
    uuid_post_siri = _stable_uuid("action:post_siri")
    uuid_resp_dict = _stable_uuid("action:resp_dict")
    uuid_val_reply = _stable_uuid("action:val_display_reply")
    uuid_speak_error = _stable_uuid("action:speak_error")
    uuid_speak_reply = _stable_uuid("action:speak_reply")
    uuid_endif_reply_empty = _stable_uuid("action:endif_reply_empty")
    uuid_endif_config = _stable_uuid("action:endif_config")
    uuid_endif_clipboard = _stable_uuid("action:endif_clipboard")

    group_clipboard_if = _stable_uuid("group:clipboard_if")
    group_config_if = _stable_uuid("group:config_if")
    group_dictate_empty_if = _stable_uuid("group:dictate_empty_if")
    group_reply_empty_if = _stable_uuid("group:reply_empty_if")

    actions: list[dict[str, Any]] = [
        # 1. Get Clipboard (supports zero-manual-entry config bootstrap)
        _make_action(
            "is.workflow.actions.getclipboard",
            {
                "UUID": uuid_clipboard,
            },
        ),
        # 2. Convert Clipboard to plain Text
        _make_action(
            "is.workflow.actions.gettext",
            {
                "UUID": uuid_clipboard_text,
                "WFTextActionText": _action_token_string(uuid_clipboard, "Clipboard"),
            },
        ),
        # 3. If Text contains "collie_shortcuts_v1" -> save shared config & exit
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_clipboard_if,
                "WFCondition": WF_CONDITION_CONTAINS,
                "WFConditionalActionString": CONFIG_MARKER,
                "WFControlFlowMode": WF_CONTROL_FLOW_START,
                "WFInput": _conditional_input(
                    uuid_clipboard_text,
                    "Text",
                    coerce_to_string=True,
                ),
            },
        ),
        _make_action(
            "is.workflow.actions.setitemname",
            {
                "UUID": uuid_named_config,
                "WFDontIncludeFileExtension": True,
                "WFInput": _action_output_attachment(uuid_clipboard_text, "Text"),
                "WFName": CONFIG_FILENAME,
            },
        ),
        _make_action(
            "is.workflow.actions.documentpicker.save",
            {
                "UUID": uuid_save_config,
                "WFAskWhereToSave": False,
                "WFInput": _action_output_attachment(uuid_named_config, "Renamed Item"),
                "WFSaveFileOverwrite": True,
            },
        ),
        _make_action(
            "is.workflow.actions.gettext",
            {
                "UUID": uuid_empty_text,
                "WFTextActionText": "",
            },
        ),
        _make_action(
            "is.workflow.actions.setclipboard",
            {
                "UUID": uuid_clear_clipboard,
                "WFInput": _action_output_attachment(uuid_empty_text, "Text"),
            },
        ),
        _make_action(
            "is.workflow.actions.alert",
            {
                "UUID": uuid_alert_saved,
                "WFAlertActionCancelButtonShown": False,
                "WFAlertActionMessage": ALERT_CONFIG_SAVED,
                "WFAlertActionTitle": SHORTCUT_NAME,
            },
        ),
        _make_action(
            "is.workflow.actions.exit",
            {
                "UUID": uuid_exit_saved,
            },
        ),
        # Otherwise: read existing shared iCloud config
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_clipboard_if,
                "WFControlFlowMode": WF_CONTROL_FLOW_OTHERWISE,
            },
        ),
        _make_action(
            "is.workflow.actions.documentpicker.open",
            {
                "UUID": uuid_get_file,
                "WFFileErrorIfNotFound": False,
                "WFGetFilePath": CONFIG_FILENAME,
                "WFShowFilePicker": False,
            },
        ),
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_config_if,
                "WFCondition": WF_CONDITION_DOES_NOT_HAVE_ANY_VALUE,
                "WFControlFlowMode": WF_CONTROL_FLOW_START,
                "WFInput": _conditional_input(uuid_get_file, "File"),
            },
        ),
        _make_action(
            "is.workflow.actions.speaktext",
            {
                "UUID": uuid_speak_missing,
                "WFSpeakTextWait": True,
                "WFText": SPEAK_CONFIG_MISSING,
            },
        ),
        _make_action(
            "is.workflow.actions.exit",
            {
                "UUID": uuid_exit_missing,
            },
        ),
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_config_if,
                "WFControlFlowMode": WF_CONTROL_FLOW_OTHERWISE,
            },
        ),
        _make_action(
            "is.workflow.actions.detect.dictionary",
            {
                "UUID": uuid_config_dict,
                "WFInput": _action_output_attachment(uuid_get_file, "File"),
            },
        ),
        _make_action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": uuid_val_url,
                "WFDictionaryKey": "url",
                "WFGetDictionaryValueType": "Value",
                "WFInput": _action_output_attachment(uuid_config_dict, "Dictionary"),
            },
        ),
        _make_action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": uuid_val_auth,
                "WFDictionaryKey": "authorization",
                "WFGetDictionaryValueType": "Value",
                "WFInput": _action_output_attachment(uuid_config_dict, "Dictionary"),
            },
        ),
        _make_action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": uuid_val_token,
                "WFDictionaryKey": "shortcuts_token",
                "WFGetDictionaryValueType": "Value",
                "WFInput": _action_output_attachment(uuid_config_dict, "Dictionary"),
            },
        ),
        # Dictate Text (immediately opens mic hands-free, stops after pause)
        _make_action(
            "is.workflow.actions.dictatetext",
            {
                "UUID": uuid_dictate,
                "WFDictateTextStopListening": DICTATE_STOP_LISTENING,
                "WFSpeechLanguage": DICTATE_LANGUAGE,
            },
        ),
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_dictate_empty_if,
                "WFCondition": WF_CONDITION_DOES_NOT_HAVE_ANY_VALUE,
                "WFControlFlowMode": WF_CONTROL_FLOW_START,
                "WFInput": _conditional_input(uuid_dictate, "Dictated Text"),
            },
        ),
        _make_action(
            "is.workflow.actions.exit",
            {
                "UUID": uuid_exit_dictate_empty,
            },
        ),
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_dictate_empty_if,
                "UUID": uuid_endif_dictate_empty,
                "WFControlFlowMode": WF_CONTROL_FLOW_END,
            },
        ),
        # POST JSON directly to config_dict['url'] (/api/send) with wait=true & source=siri
        _make_action(
            "is.workflow.actions.downloadurl",
            {
                "ShowHeaders": True,
                "UUID": uuid_post_siri,
                "WFHTTPBodyType": "JSON",
                "WFHTTPHeaders": _dict_field_value(
                    [
                        _dict_text_item("Authorization", uuid_val_auth, "Dictionary Value"),
                        _dict_text_item("X-Shortcuts-Token", uuid_val_token, "Dictionary Value"),
                    ]
                ),
                "WFHTTPMethod": "POST",
                "WFJSONValues": _dict_field_value(
                    [
                        _dict_text_item("text", uuid_dictate, "Dictated Text"),
                        _dict_literal_text_item("wait", "true"),
                        _dict_literal_text_item("source", "siri"),
                    ]
                ),
                "WFURL": _action_token_string(uuid_val_url, "Dictionary Value"),
            },
        ),
        _make_action(
            "is.workflow.actions.detect.dictionary",
            {
                "UUID": uuid_resp_dict,
                "WFInput": _action_output_attachment(uuid_post_siri, "Contents of URL"),
            },
        ),
        _make_action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": uuid_val_reply,
                "WFDictionaryKey": "display_reply",
                "WFGetDictionaryValueType": "Value",
                "WFInput": _action_output_attachment(uuid_resp_dict, "Dictionary"),
            },
        ),
        # Speak explicit error when display_reply is missing (e.g. HTTP 401 / non-JSON)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_reply_empty_if,
                "WFCondition": WF_CONDITION_DOES_NOT_HAVE_ANY_VALUE,
                "WFControlFlowMode": WF_CONTROL_FLOW_START,
                "WFInput": _conditional_input(uuid_val_reply, "Dictionary Value"),
            },
        ),
        _make_action(
            "is.workflow.actions.speaktext",
            {
                "UUID": uuid_speak_error,
                "WFSpeakTextWait": True,
                "WFText": SPEAK_REQUEST_FAILED,
            },
        ),
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_reply_empty_if,
                "WFControlFlowMode": WF_CONTROL_FLOW_OTHERWISE,
            },
        ),
        # Speak the Markdown-stripped display_reply aloud using default Siri voice
        _make_action(
            "is.workflow.actions.speaktext",
            {
                "UUID": uuid_speak_reply,
                "WFSpeakTextWait": True,
                "WFText": _action_token_string(uuid_val_reply, "Dictionary Value"),
            },
        ),
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_reply_empty_if,
                "UUID": uuid_endif_reply_empty,
                "WFControlFlowMode": WF_CONTROL_FLOW_END,
            },
        ),
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_config_if,
                "UUID": uuid_endif_config,
                "WFControlFlowMode": WF_CONTROL_FLOW_END,
            },
        ),
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_clipboard_if,
                "UUID": uuid_endif_clipboard,
                "WFControlFlowMode": WF_CONTROL_FLOW_END,
            },
        ),
    ]

    return {
        "WFQuickActionSurfaces": [],
        "WFWorkflowActions": actions,
        "WFWorkflowClientVersion": "1146.16",
        "WFWorkflowHasOutputFallback": False,
        "WFWorkflowHasShortcutInputVariables": False,
        "WFWorkflowIcon": {
            "WFWorkflowIconGlyphNumber": 59771,
            "WFWorkflowIconImageData": b"",
            "WFWorkflowIconStartColor": 4282601983,
        },
        "WFWorkflowImportQuestions": [],
        "WFWorkflowInputContentItemClasses": [],
        "WFWorkflowMinimumClientVersion": 900,
        "WFWorkflowMinimumClientVersionString": "900",
        "WFWorkflowOutputContentItemClasses": [],
        "WFWorkflowTypes": ["NCWidget", "WatchKit"],
    }


def generate_siri_shortcut_bytes() -> bytes:
    """Serialize the Siri workflow dictionary as a binary Apple plist."""
    return plistlib.dumps(build_siri_shortcut_plist(), fmt=plistlib.FMT_BINARY)


def write_siri_shortcut(output_path: str | Path) -> Path:
    """Write the binary plist .shortcut file to output_path and verify with plistlib.loads."""
    raw = generate_siri_shortcut_bytes()
    parsed = plistlib.loads(raw)
    if not isinstance(parsed, dict) or not parsed.get("WFWorkflowActions"):
        raise ValueError("Generated plist failed integrity check")
    path = Path(output_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(raw)
    return path


def sign_shortcut_macos(unsigned_path: Path, signed_path: Path) -> Path:
    shortcuts_bin = shutil.which("shortcuts")
    if not shortcuts_bin:
        raise RuntimeError("macOS `shortcuts` CLI not found in PATH; run this on macOS 12+ to sign.")
    signed_path.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        [shortcuts_bin, "sign", "--mode", "anyone", "-i", str(unsigned_path), "-o", str(signed_path)],
        check=True,
    )
    return signed_path


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Generate unsigned Apple Shortcuts binary plist for '问 Collie'."
    )
    parser.add_argument(
        "-o",
        "--output",
        default="collie-siri-unsigned.shortcut",
        help="Output path for the unsigned .shortcut binary plist",
    )
    parser.add_argument(
        "--sign-out",
        default=None,
        help="Optional macOS signed output path; invokes `shortcuts sign --mode anyone`.",
    )
    parser.add_argument(
        "--base64",
        action="store_true",
        help="Print base64 of the final artifact.",
    )
    args = parser.parse_args(argv)

    unsigned_path = write_siri_shortcut(args.output)
    final_path = unsigned_path
    if args.sign_out:
        final_path = sign_shortcut_macos(unsigned_path, Path(args.sign_out))

    raw = final_path.read_bytes()
    if args.base64:
        sys.stdout.write(base64.b64encode(raw).decode("ascii") + "\n")
    else:
        sha = hashlib.sha256(raw).hexdigest()
        print(f"Generated {final_path} ({len(raw)} bytes, sha256={sha})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

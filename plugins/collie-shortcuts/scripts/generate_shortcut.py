#!/usr/bin/env python3
"""Zero-dependency generator for the unsigned Apple Shortcuts workflow plist
("发给 Collie" / collie-send-unsigned.shortcut).

Generates a standard binary plist (.shortcut) with zero hardcoded tokens or URLs,
ready to be signed on macOS via:

    shortcuts sign --mode anyone \
        -i /tmp/collie-send-unsigned.shortcut \
        -o /tmp/collie-send.shortcut

Usage:
    python3 scripts/generate_shortcut.py
    python3 scripts/generate_shortcut.py -o /tmp/collie-send-unsigned.shortcut
    python3 scripts/generate_shortcut.py -o /tmp/collie-send-unsigned.shortcut \
        --sign-out /tmp/collie-send.shortcut --base64
"""

from __future__ import annotations

import argparse
import base64
import plistlib
import shutil
import subprocess
import sys
import uuid
from pathlib import Path
from typing import Any

SHORTCUT_NAME = "发给 Collie"
IMAGE_SHORTCUT_NAME = "发图给 Collie"
CONFIG_FILENAME = "collie-shortcuts-config.json"
CONFIG_MARKER = "collie_shortcuts_v1"

ALERT_CONFIG_SAVED = "Collie 配置已保存 ✓，已自动清空剪贴板，再次运行即可发消息"
ALERT_CONFIG_MISSING = "请先在 Collie 插件页点『一键复制配置』后再运行本快捷指令"
ALERT_REQUEST_FAILED = "请求失败：可能 Token 无效或已过期，请在 Collie 侧边栏重新复制配置"
PROMPT_MESSAGE = "发给 Collie"
PROMPT_IMAGE_CAPTION = "附言（可选，直接点完成发纯图）"

CHAT_MAX_ROUNDS = 20
OPT_WAIT_MORE = "🔄 等待后续回复"
OPT_CONTINUE = "💬 继续输入"
OPT_SEND_IMAGE = "🖼️ 发送图片"
OPT_OPEN_WEB = "🌐 打开 Collie 网页"
OPT_CLOSE = "✕ 关闭"
FIXED_MENU_ITEMS = [OPT_WAIT_MORE, OPT_CONTINUE, OPT_SEND_IMAGE, OPT_OPEN_WEB, OPT_CLOSE]
MENU_OPT_CONTINUE = OPT_CONTINUE
MENU_OPT_OPEN_WEB = OPT_OPEN_WEB
MENU_OPT_CLOSE = OPT_CLOSE
MENU_ITEMS = [MENU_OPT_CONTINUE, MENU_OPT_OPEN_WEB, MENU_OPT_CLOSE]
IMAGE_MENU_ITEMS = [MENU_OPT_OPEN_WEB, MENU_OPT_CLOSE]

# Share Sheet input classes specifically for the image sharing shortcut.
IMAGE_WORKFLOW_INPUT_CLASSES = [
    "WFImageContentItem",
    "WFPhotoMediaContentItem",
    "WFGenericFileContentItem",
]

# Deterministic UUIDv5 namespace so generated plists are reproducible.
_UUID_NAMESPACE = uuid.UUID("7f3b8c2a-5d41-4c9e-9a12-6e4b8c3f1d20")

# Standard iOS Shortcuts content item classes for Share Sheet / general input.
WORKFLOW_INPUT_CLASSES = [
    "WFAppContentItem",
    "WFAppStoreAppContentItem",
    "WFArticleContentItem",
    "WFContactContentItem",
    "WFDateContentItem",
    "WFEmailAddressContentItem",
    "WFFolderContentItem",
    "WFGenericFileContentItem",
    "WFImageContentItem",
    "WFiTunesProductContentItem",
    "WFLocationContentItem",
    "WFDCMapsLinkContentItem",
    "WFAVAssetContentItem",
    "WFPDFContentItem",
    "WFPhoneNumberContentItem",
    "WFRichTextContentItem",
    "WFSafariWebPageContentItem",
    "WFStringContentItem",
    "WFURLContentItem",
]

# WFCondition integer codes in Apple Shortcuts.
WF_CONDITION_EQUALS = 4
WF_CONDITION_CONTAINS = 99
WF_CONDITION_HAS_ANY_VALUE = 100
WF_CONDITION_DOES_NOT_HAVE_ANY_VALUE = 101

# WFControlFlowMode integer codes.
WF_CONTROL_FLOW_START = 0
WF_CONTROL_FLOW_OTHERWISE = 1
WF_CONTROL_FLOW_END = 2


def _stable_uuid(label: str) -> str:
    return str(uuid.uuid5(_UUID_NAMESPACE, f"collie-shortcuts:v1:{label}")).upper()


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
                }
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


def _dict_file_item(key: str, value_uuid: str, value_output_name: str) -> dict[str, Any]:
    return {
        "WFItemType": 5,
        "WFKey": _literal_token_string(key),
        "WFValue": {
            "Value": _action_output_attachment(value_uuid, value_output_name),
            "WFSerializationType": "WFTokenAttachmentParameterState",
        },
    }


def _extension_input_attachment() -> dict[str, Any]:
    return {
        "Value": {
            "Type": "ExtensionInput",
        },
        "WFSerializationType": "WFTextTokenAttachment",
    }


def _extension_conditional_input() -> dict[str, Any]:
    return {
        "Type": "Variable",
        "Variable": _extension_input_attachment(),
    }


def _named_variable_attachment(var_name: str) -> dict[str, Any]:
    return {
        "Value": {
            "Type": "Variable",
            "VariableName": var_name,
        },
        "WFSerializationType": "WFTextTokenAttachment",
    }


def _make_action(identifier: str, params: dict[str, Any]) -> dict[str, Any]:
    return {
        "WFWorkflowActionIdentifier": identifier,
        "WFWorkflowActionParameters": params,
    }


def build_shortcut_plist() -> dict[str, Any]:
    """Build the Apple Shortcuts workflow dictionary for '发给 Collie'."""
    # Action UUIDs (control-flow If/Otherwise nodes omit UUID in native Shortcuts;
    # End If carries the UUID representing the conditional block's output).
    uuid_clipboard = _stable_uuid("action:getclipboard")
    uuid_clipboard_text = _stable_uuid("action:clipboard_text")
    uuid_named_config = _stable_uuid("action:named_config")
    uuid_save_config = _stable_uuid("action:save_config")
    uuid_empty_text = _stable_uuid("action:empty_text")
    uuid_clear_clipboard = _stable_uuid("action:clear_clipboard")
    uuid_alert_saved = _stable_uuid("action:alert_saved")
    uuid_exit_saved = _stable_uuid("action:exit_saved")
    uuid_get_file = _stable_uuid("action:get_file")
    uuid_alert_missing = _stable_uuid("action:alert_missing")
    uuid_exit_missing = _stable_uuid("action:exit_missing")
    uuid_config_dict = _stable_uuid("action:config_dict")
    uuid_val_url = _stable_uuid("action:val_url")
    uuid_val_base_url = _stable_uuid("action:val_base_url")
    uuid_val_auth = _stable_uuid("action:val_authorization")
    uuid_val_token = _stable_uuid("action:val_shortcuts_token")

    # Initial send (Share Sheet image vs direct text input)
    uuid_init_shared = _stable_uuid("v080:action:init_shared")
    uuid_init_caption = _stable_uuid("v080:action:init_caption")
    uuid_init_img_dl = _stable_uuid("v080:action:init_img_dl")
    uuid_set_resp_init_img = _stable_uuid("v080:action:set_resp_init_img")
    uuid_init_ask = _stable_uuid("v080:action:init_ask")
    uuid_exit_init_empty = _stable_uuid("v080:action:exit_init_empty")
    uuid_endif_init_empty = _stable_uuid("v080:action:endif_init_empty")
    uuid_init_txt_dl = _stable_uuid("v080:action:init_txt_dl")
    uuid_set_resp_init_txt = _stable_uuid("v080:action:set_resp_init_txt")
    uuid_endif_init_input = _stable_uuid("v080:action:endif_init_input")

    # Multi-turn loop actions
    uuid_get_resp = _stable_uuid("v080:action:get_resp")
    uuid_resp_dict = _stable_uuid("v080:action:resp_dict")
    uuid_val_reply = _stable_uuid("v080:action:val_display_reply")
    uuid_alert_reply_empty = _stable_uuid("v096:action:alert_reply_empty")
    uuid_exit_reply_empty = _stable_uuid("v096:action:exit_reply_empty")
    uuid_endif_reply_empty = _stable_uuid("v096:action:endif_reply_empty")
    uuid_val_menu_items = _stable_uuid("v080:action:val_menu_items")
    uuid_val_reply_id = _stable_uuid("v080:action:val_reply_entry_id")
    uuid_val_web_url = _stable_uuid("v080:action:val_web_url")
    uuid_choice = _stable_uuid("v080:action:choose_from_list")
    uuid_exit_choice_empty = _stable_uuid("v080:action:exit_choice_empty")
    uuid_endif_choice_empty = _stable_uuid("v080:action:endif_choice_empty")
    uuid_choice_text = _stable_uuid("v080:action:choice_text")
    uuid_exit_close = _stable_uuid("v080:action:exit_close")
    uuid_open_base_url = _stable_uuid("v080:action:open_base_url")
    uuid_open_web_url = _stable_uuid("v080:action:open_web_url")
    uuid_endif_open_url = _stable_uuid("v080:action:endif_open_url")
    uuid_exit_after_open = _stable_uuid("v080:action:exit_after_open")
    uuid_loop_wait_dl = _stable_uuid("v082:action:loop_wait_dl")
    uuid_set_resp_loop_wait = _stable_uuid("v082:action:set_resp_loop_wait")
    uuid_endif_choice_wait = _stable_uuid("v082:action:endif_choice_wait")
    uuid_loop_ask = _stable_uuid("v080:action:loop_ask")
    uuid_exit_loop_empty = _stable_uuid("v080:action:exit_loop_empty")
    uuid_endif_loop_empty = _stable_uuid("v080:action:endif_loop_empty")
    uuid_loop_txt_dl = _stable_uuid("v080:action:loop_txt_dl")
    uuid_set_resp_loop_txt = _stable_uuid("v080:action:set_resp_loop_txt")
    uuid_loop_photo = _stable_uuid("v080:action:loop_photo")
    uuid_exit_loop_photo_empty = _stable_uuid("v080:action:exit_loop_photo_empty")
    uuid_endif_loop_photo_empty = _stable_uuid("v080:action:endif_loop_photo_empty")
    uuid_loop_caption = _stable_uuid("v080:action:loop_caption")
    uuid_loop_img_dl = _stable_uuid("v080:action:loop_img_dl")
    uuid_set_resp_loop_img = _stable_uuid("v080:action:set_resp_loop_img")
    uuid_loop_opt_dl = _stable_uuid("v080:action:loop_opt_dl")
    uuid_set_resp_loop_opt = _stable_uuid("v080:action:set_resp_loop_opt")
    uuid_endif_choice_img = _stable_uuid("v080:action:endif_choice_img")
    uuid_endif_choice_txt = _stable_uuid("v080:action:endif_choice_txt")
    uuid_endif_choice_web = _stable_uuid("v080:action:endif_choice_web")
    uuid_endif_choice_close = _stable_uuid("v080:action:endif_choice_close")
    uuid_end_repeat = _stable_uuid("v080:action:end_repeat")
    uuid_endif_config = _stable_uuid("action:endif_config")
    uuid_endif_clipboard = _stable_uuid("action:endif_clipboard")

    # Control-flow GroupingIdentifier UUIDs
    group_clipboard_if = _stable_uuid("group:clipboard_if")
    group_config_if = _stable_uuid("group:config_if")
    group_init_input_if = _stable_uuid("v080:group:init_input_if")
    group_init_empty_if = _stable_uuid("v080:group:init_empty_if")
    group_chat_repeat = _stable_uuid("v080:group:chat_repeat")
    group_reply_empty_if = _stable_uuid("v096:group:reply_empty_if")
    group_choice_empty_if = _stable_uuid("v080:group:choice_empty_if")
    group_choice_close_if = _stable_uuid("v080:group:choice_close_if")
    group_choice_web_if = _stable_uuid("v080:group:choice_web_if")
    group_open_url_if = _stable_uuid("v080:group:open_url_if")
    group_choice_wait_if = _stable_uuid("v082:group:choice_wait_if")
    group_choice_txt_if = _stable_uuid("v080:group:choice_txt_if")
    group_loop_empty_if = _stable_uuid("v080:group:loop_empty_if")
    group_choice_img_if = _stable_uuid("v080:group:choice_img_if")
    group_loop_photo_empty_if = _stable_uuid("v080:group:loop_photo_empty_if")

    def _auth_headers() -> dict[str, Any]:
        return _dict_field_value(
            [
                _dict_text_item("Authorization", uuid_val_auth, "Dictionary Value"),
                _dict_text_item("X-Shortcuts-Token", uuid_val_token, "Dictionary Value"),
            ]
        )

    actions: list[dict[str, Any]] = [
        # 1. Get Clipboard
        _make_action(
            "is.workflow.actions.getclipboard",
            {
                "UUID": uuid_clipboard,
            },
        ),
        # 2. Convert Clipboard to plain Text so `If contains` always evaluates as string
        _make_action(
            "is.workflow.actions.gettext",
            {
                "UUID": uuid_clipboard_text,
                "WFTextActionText": _action_token_string(uuid_clipboard, "Clipboard"),
            },
        ),
        # 3. If Text contains "collie_shortcuts_v1"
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
        # 4. Set Name to exact "collie-shortcuts-config.json" without auto-appending ".txt"
        _make_action(
            "is.workflow.actions.setitemname",
            {
                "UUID": uuid_named_config,
                "WFDontIncludeFileExtension": True,
                "WFInput": _action_output_attachment(uuid_clipboard_text, "Text"),
                "WFName": CONFIG_FILENAME,
            },
        ),
        # 5. Save Renamed Item directly into iCloud Drive/Shortcuts/ (uses item's exact name)
        _make_action(
            "is.workflow.actions.documentpicker.save",
            {
                "UUID": uuid_save_config,
                "WFAskWhereToSave": False,
                "WFInput": _action_output_attachment(uuid_named_config, "Renamed Item"),
                "WFSaveFileOverwrite": True,
            },
        ),
        # 4. Empty Text (used to clear clipboard so next run won't re-trigger config save)
        _make_action(
            "is.workflow.actions.gettext",
            {
                "UUID": uuid_empty_text,
                "WFTextActionText": "",
            },
        ),
        # 5. Copy empty text to Clipboard
        _make_action(
            "is.workflow.actions.setclipboard",
            {
                "UUID": uuid_clear_clipboard,
                "WFInput": _action_output_attachment(uuid_empty_text, "Text"),
            },
        ),
        # 6. Show Alert: config saved
        _make_action(
            "is.workflow.actions.alert",
            {
                "UUID": uuid_alert_saved,
                "WFAlertActionCancelButtonShown": False,
                "WFAlertActionMessage": ALERT_CONFIG_SAVED,
                "WFAlertActionTitle": SHORTCUT_NAME,
            },
        ),
        # 7. Stop This Shortcut
        _make_action(
            "is.workflow.actions.exit",
            {
                "UUID": uuid_exit_saved,
            },
        ),
        # 8. Otherwise (clipboard is not config JSON)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_clipboard_if,
                "WFControlFlowMode": WF_CONTROL_FLOW_OTHERWISE,
            },
        ),
        # 9. Get File collie-shortcuts-config.json (no error if not found)
        _make_action(
            "is.workflow.actions.documentpicker.open",
            {
                "UUID": uuid_get_file,
                "WFFileErrorIfNotFound": False,
                "WFGetFilePath": CONFIG_FILENAME,
                "WFShowFilePicker": False,
            },
        ),
        # 10. If File does not have any value
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_config_if,
                "WFCondition": WF_CONDITION_DOES_NOT_HAVE_ANY_VALUE,
                "WFControlFlowMode": WF_CONTROL_FLOW_START,
                "WFInput": _conditional_input(uuid_get_file, "File"),
            },
        ),
        # 11. Show Alert: config missing
        _make_action(
            "is.workflow.actions.alert",
            {
                "UUID": uuid_alert_missing,
                "WFAlertActionCancelButtonShown": False,
                "WFAlertActionMessage": ALERT_CONFIG_MISSING,
                "WFAlertActionTitle": SHORTCUT_NAME,
            },
        ),
        # 12. Stop This Shortcut
        _make_action(
            "is.workflow.actions.exit",
            {
                "UUID": uuid_exit_missing,
            },
        ),
        # 13. Otherwise (config file exists)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_config_if,
                "WFControlFlowMode": WF_CONTROL_FLOW_OTHERWISE,
            },
        ),
        # 14. Get Dictionary from Input (config file)
        _make_action(
            "is.workflow.actions.detect.dictionary",
            {
                "UUID": uuid_config_dict,
                "WFInput": _action_output_attachment(uuid_get_file, "File"),
            },
        ),
        # 17. Get Dictionary Value: url
        _make_action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": uuid_val_url,
                "WFDictionaryKey": "url",
                "WFGetDictionaryValueType": "Value",
                "WFInput": _action_output_attachment(uuid_config_dict, "Dictionary"),
            },
        ),
        # 18. Get Dictionary Value: base_url (optional for v0.4.x backward compat)
        _make_action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": uuid_val_base_url,
                "WFDictionaryKey": "base_url",
                "WFGetDictionaryValueType": "Value",
                "WFInput": _action_output_attachment(uuid_config_dict, "Dictionary"),
            },
        ),
        # 19. Get Dictionary Value: authorization
        _make_action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": uuid_val_auth,
                "WFDictionaryKey": "authorization",
                "WFGetDictionaryValueType": "Value",
                "WFInput": _action_output_attachment(uuid_config_dict, "Dictionary"),
            },
        ),
        # 20. Get Dictionary Value: shortcuts_token
        _make_action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": uuid_val_token,
                "WFDictionaryKey": "shortcuts_token",
                "WFGetDictionaryValueType": "Value",
                "WFInput": _action_output_attachment(uuid_config_dict, "Dictionary"),
            },
        ),
        # 21. Initial branch: If ShortcutInput has any value -> Share Sheet image upload
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_init_input_if,
                "WFCondition": WF_CONDITION_HAS_ANY_VALUE,
                "WFControlFlowMode": WF_CONTROL_FLOW_START,
                "WFInput": _extension_conditional_input(),
            },
        ),
        # 22. Get Variable: ShortcutInput (ExtensionInput)
        _make_action(
            "is.workflow.actions.getvariable",
            {
                "UUID": uuid_init_shared,
                "WFVariable": _extension_input_attachment(),
            },
        ),
        # 23. Ask for optional caption
        _make_action(
            "is.workflow.actions.ask",
            {
                "UUID": uuid_init_caption,
                "WFAskActionDefaultAnswer": "",
                "WFAskActionPrompt": PROMPT_IMAGE_CAPTION,
                "WFInputType": "Text",
            },
        ),
        # 24. Upload shared image via multipart Form (WFItemType=5 -> WFTokenAttachmentParameterState)
        _make_action(
            "is.workflow.actions.downloadurl",
            {
                "ShowHeaders": True,
                "UUID": uuid_init_img_dl,
                "WFHTTPBodyType": "Form",
                "WFFormValues": _dict_field_value(
                    [
                        _dict_file_item("file", uuid_init_shared, "Shortcut Input"),
                        _dict_text_item("text", uuid_init_caption, "Provided Input"),
                        _dict_literal_text_item("wait", "true"),
                    ]
                ),
                "WFHTTPHeaders": _auth_headers(),
                "WFHTTPMethod": "POST",
                "WFURL": _action_token_string(uuid_val_url, "Dictionary Value"),
            },
        ),
        # 25. Set Variable `resp` = upload response
        _make_action(
            "is.workflow.actions.setvariable",
            {
                "UUID": uuid_set_resp_init_img,
                "WFInput": _action_output_attachment(uuid_init_img_dl, "Contents of URL"),
                "WFVariableName": "resp",
            },
        ),
        # 26. Otherwise (direct launch from icon / Siri -> text input)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_init_input_if,
                "WFControlFlowMode": WF_CONTROL_FLOW_OTHERWISE,
            },
        ),
        # 27. Ask for Input (Text): "发给 Collie"
        _make_action(
            "is.workflow.actions.ask",
            {
                "UUID": uuid_init_ask,
                "WFAskActionPrompt": PROMPT_MESSAGE,
                "WFInputType": "Text",
            },
        ),
        # 28. Guard: if initial text input is empty -> exit
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_init_empty_if,
                "WFCondition": WF_CONDITION_DOES_NOT_HAVE_ANY_VALUE,
                "WFControlFlowMode": WF_CONTROL_FLOW_START,
                "WFInput": _conditional_input(uuid_init_ask, "Provided Input"),
            },
        ),
        # 29. Exit (empty initial input)
        _make_action(
            "is.workflow.actions.exit",
            {
                "UUID": uuid_exit_init_empty,
            },
        ),
        # 30. End If (empty initial input)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_init_empty_if,
                "UUID": uuid_endif_init_empty,
                "WFControlFlowMode": WF_CONTROL_FLOW_END,
            },
        ),
        # 31. POST text + wait="true"
        _make_action(
            "is.workflow.actions.downloadurl",
            {
                "ShowHeaders": True,
                "UUID": uuid_init_txt_dl,
                "WFHTTPBodyType": "JSON",
                "WFHTTPHeaders": _auth_headers(),
                "WFHTTPMethod": "POST",
                "WFJSONValues": _dict_field_value(
                    [
                        _dict_text_item("text", uuid_init_ask, "Provided Input"),
                        _dict_literal_text_item("wait", "true"),
                    ]
                ),
                "WFURL": _action_token_string(uuid_val_url, "Dictionary Value"),
            },
        ),
        # 32. Set Variable `resp` = text response
        _make_action(
            "is.workflow.actions.setvariable",
            {
                "UUID": uuid_set_resp_init_txt,
                "WFInput": _action_output_attachment(uuid_init_txt_dl, "Contents of URL"),
                "WFVariableName": "resp",
            },
        ),
        # 33. End If (initial Share Sheet vs direct text)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_init_input_if,
                "UUID": uuid_endif_init_input,
                "WFControlFlowMode": WF_CONTROL_FLOW_END,
            },
        ),
        # 34. Repeat up to 20 rounds for dynamic multi-turn interaction
        _make_action(
            "is.workflow.actions.repeat.count",
            {
                "GroupingIdentifier": group_chat_repeat,
                "WFControlFlowMode": WF_CONTROL_FLOW_START,
                "WFRepeatCount": CHAT_MAX_ROUNDS,
            },
        ),
        # 35. Get Variable `resp`
        _make_action(
            "is.workflow.actions.getvariable",
            {
                "UUID": uuid_get_resp,
                "WFVariable": _named_variable_attachment("resp"),
            },
        ),
        # 36. Get Dictionary from Input (`resp` JSON)
        _make_action(
            "is.workflow.actions.detect.dictionary",
            {
                "UUID": uuid_resp_dict,
                "WFInput": _action_output_attachment(uuid_get_resp, "resp"),
            },
        ),
        # 37. Get Dictionary Value: display_reply
        _make_action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": uuid_val_reply,
                "WFDictionaryKey": "display_reply",
                "WFGetDictionaryValueType": "Value",
                "WFInput": _action_output_attachment(uuid_resp_dict, "Dictionary"),
            },
        ),
        # 37b. If display_reply does not have any value (e.g. HTTP 401 / non-JSON) -> alert & exit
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
            "is.workflow.actions.alert",
            {
                "UUID": uuid_alert_reply_empty,
                "WFAlertActionCancelButtonShown": False,
                "WFAlertActionMessage": ALERT_REQUEST_FAILED,
                "WFAlertActionTitle": SHORTCUT_NAME,
            },
        ),
        _make_action(
            "is.workflow.actions.exit",
            {
                "UUID": uuid_exit_reply_empty,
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
        # 38. Get Dictionary Value: menu_items (dynamic Collie options + 4 fixed actions)
        _make_action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": uuid_val_menu_items,
                "WFDictionaryKey": "menu_items",
                "WFGetDictionaryValueType": "Value",
                "WFInput": _action_output_attachment(uuid_resp_dict, "Dictionary"),
            },
        ),
        # 39. Get Dictionary Value: reply_entry_id
        _make_action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": uuid_val_reply_id,
                "WFDictionaryKey": "reply_entry_id",
                "WFGetDictionaryValueType": "Value",
                "WFInput": _action_output_attachment(uuid_resp_dict, "Dictionary"),
            },
        ),
        # 40. Get Dictionary Value: web_url
        _make_action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": uuid_val_web_url,
                "WFDictionaryKey": "web_url",
                "WFGetDictionaryValueType": "Value",
                "WFInput": _action_output_attachment(uuid_resp_dict, "Dictionary"),
            },
        ),
        # 41. Choose from List: prompt=display_reply, input=menu_items
        _make_action(
            "is.workflow.actions.choosefromlist",
            {
                "UUID": uuid_choice,
                "WFChooseFromListActionPrompt": _action_token_string(uuid_val_reply, "Dictionary Value"),
                "WFChooseFromListActionSelectMultiple": False,
                "WFInput": _action_output_attachment(uuid_val_menu_items, "Dictionary Value"),
            },
        ),
        # 42. If Chosen Item does not have any value (user tapped Cancel) -> exit
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_empty_if,
                "WFCondition": WF_CONDITION_DOES_NOT_HAVE_ANY_VALUE,
                "WFControlFlowMode": WF_CONTROL_FLOW_START,
                "WFInput": _conditional_input(uuid_choice, "Chosen Item"),
            },
        ),
        # 43. Exit (cancelled list)
        _make_action(
            "is.workflow.actions.exit",
            {
                "UUID": uuid_exit_choice_empty,
            },
        ),
        # 44. End If (cancelled list)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_empty_if,
                "UUID": uuid_endif_choice_empty,
                "WFControlFlowMode": WF_CONTROL_FLOW_END,
            },
        ),
        # 45. Convert Chosen Item to plain Text for strict string equality comparisons
        _make_action(
            "is.workflow.actions.gettext",
            {
                "UUID": uuid_choice_text,
                "WFTextActionText": _action_token_string(uuid_choice, "Chosen Item"),
            },
        ),
        # 46. If choice == "✕ 关闭" -> exit
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_close_if,
                "WFCondition": WF_CONDITION_EQUALS,
                "WFConditionalActionString": OPT_CLOSE,
                "WFControlFlowMode": WF_CONTROL_FLOW_START,
                "WFInput": _conditional_input(uuid_choice_text, "Text", coerce_to_string=True),
            },
        ),
        # 47. Exit (close)
        _make_action(
            "is.workflow.actions.exit",
            {
                "UUID": uuid_exit_close,
            },
        ),
        # 48. Otherwise (not close)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_close_if,
                "WFControlFlowMode": WF_CONTROL_FLOW_OTHERWISE,
            },
        ),
        # 49. If choice == "🌐 打开 Collie 网页" -> open URL & exit
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_web_if,
                "WFCondition": WF_CONDITION_EQUALS,
                "WFConditionalActionString": OPT_OPEN_WEB,
                "WFControlFlowMode": WF_CONTROL_FLOW_START,
                "WFInput": _conditional_input(uuid_choice_text, "Text", coerce_to_string=True),
            },
        ),
        # 50. If base_url has any value -> open base_url, else open web_url
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_open_url_if,
                "WFCondition": WF_CONDITION_HAS_ANY_VALUE,
                "WFControlFlowMode": WF_CONTROL_FLOW_START,
                "WFInput": _conditional_input(uuid_val_base_url, "Dictionary Value"),
            },
        ),
        # 51. Open URLs: base_url
        _make_action(
            "is.workflow.actions.openurl",
            {
                "UUID": uuid_open_base_url,
                "WFInput": _action_output_attachment(uuid_val_base_url, "Dictionary Value"),
            },
        ),
        # 52. Otherwise
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_open_url_if,
                "WFControlFlowMode": WF_CONTROL_FLOW_OTHERWISE,
            },
        ),
        # 53. Open URLs: web_url
        _make_action(
            "is.workflow.actions.openurl",
            {
                "UUID": uuid_open_web_url,
                "WFInput": _action_output_attachment(uuid_val_web_url, "Dictionary Value"),
            },
        ),
        # 54. End If (open_url fallback)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_open_url_if,
                "UUID": uuid_endif_open_url,
                "WFControlFlowMode": WF_CONTROL_FLOW_END,
            },
        ),
        # 55. Exit after opening web
        _make_action(
            "is.workflow.actions.exit",
            {
                "UUID": uuid_exit_after_open,
            },
        ),
        # 56. Otherwise (not open web)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_web_if,
                "WFControlFlowMode": WF_CONTROL_FLOW_OTHERWISE,
            },
        ),
        # 56b. If choice == "🔄 等待后续回复" -> POST config url (/api/send) with wait_only="true" & after=reply_entry_id -> update resp
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_wait_if,
                "WFCondition": WF_CONDITION_EQUALS,
                "WFConditionalActionString": OPT_WAIT_MORE,
                "WFControlFlowMode": WF_CONTROL_FLOW_START,
                "WFInput": _conditional_input(uuid_choice_text, "Text", coerce_to_string=True),
            },
        ),
        # 56c. POST config url (/api/send) with wait_only="true" & after=reply_entry_id
        # (Reuses config_dict["url"] so iOS Shortcuts never needs to authorize a dynamic URL from resp_dict)
        _make_action(
            "is.workflow.actions.downloadurl",
            {
                "ShowHeaders": True,
                "UUID": uuid_loop_wait_dl,
                "WFHTTPBodyType": "JSON",
                "WFHTTPHeaders": _auth_headers(),
                "WFHTTPMethod": "POST",
                "WFJSONValues": _dict_field_value(
                    [
                        _dict_literal_text_item("wait_only", "true"),
                        _dict_text_item("after", uuid_val_reply_id, "Dictionary Value"),
                    ]
                ),
                "WFURL": _action_token_string(uuid_val_url, "Dictionary Value"),
            },
        ),
        # 56d. Set Variable `resp` = next reply from /api/wait
        _make_action(
            "is.workflow.actions.setvariable",
            {
                "UUID": uuid_set_resp_loop_wait,
                "WFInput": _action_output_attachment(uuid_loop_wait_dl, "Contents of URL"),
                "WFVariableName": "resp",
            },
        ),
        # 56e. Otherwise (not wait more)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_wait_if,
                "WFControlFlowMode": WF_CONTROL_FLOW_OTHERWISE,
            },
        ),
        # 57. If choice == "💬 继续输入" -> ask text -> POST -> update resp
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_txt_if,
                "WFCondition": WF_CONDITION_EQUALS,
                "WFConditionalActionString": OPT_CONTINUE,
                "WFControlFlowMode": WF_CONTROL_FLOW_START,
                "WFInput": _conditional_input(uuid_choice_text, "Text", coerce_to_string=True),
            },
        ),
        # 58. Ask for Input (Text)
        _make_action(
            "is.workflow.actions.ask",
            {
                "UUID": uuid_loop_ask,
                "WFAskActionPrompt": PROMPT_MESSAGE,
                "WFInputType": "Text",
            },
        ),
        # 59. Guard: if empty -> exit
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_loop_empty_if,
                "WFCondition": WF_CONDITION_DOES_NOT_HAVE_ANY_VALUE,
                "WFControlFlowMode": WF_CONTROL_FLOW_START,
                "WFInput": _conditional_input(uuid_loop_ask, "Provided Input"),
            },
        ),
        # 60. Exit (empty loop input)
        _make_action(
            "is.workflow.actions.exit",
            {
                "UUID": uuid_exit_loop_empty,
            },
        ),
        # 61. End If (empty loop input)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_loop_empty_if,
                "UUID": uuid_endif_loop_empty,
                "WFControlFlowMode": WF_CONTROL_FLOW_END,
            },
        ),
        # 62. POST text + wait="true"
        _make_action(
            "is.workflow.actions.downloadurl",
            {
                "ShowHeaders": True,
                "UUID": uuid_loop_txt_dl,
                "WFHTTPBodyType": "JSON",
                "WFHTTPHeaders": _auth_headers(),
                "WFHTTPMethod": "POST",
                "WFJSONValues": _dict_field_value(
                    [
                        _dict_text_item("text", uuid_loop_ask, "Provided Input"),
                        _dict_literal_text_item("wait", "true"),
                    ]
                ),
                "WFURL": _action_token_string(uuid_val_url, "Dictionary Value"),
            },
        ),
        # 63. Set Variable `resp` = next reply
        _make_action(
            "is.workflow.actions.setvariable",
            {
                "UUID": uuid_set_resp_loop_txt,
                "WFInput": _action_output_attachment(uuid_loop_txt_dl, "Contents of URL"),
                "WFVariableName": "resp",
            },
        ),
        # 64. Otherwise (not continue text)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_txt_if,
                "WFControlFlowMode": WF_CONTROL_FLOW_OTHERWISE,
            },
        ),
        # 65. If choice == "🖼️ 发送图片" -> Select Photos -> optional caption -> multipart upload -> update resp
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_img_if,
                "WFCondition": WF_CONDITION_EQUALS,
                "WFConditionalActionString": OPT_SEND_IMAGE,
                "WFControlFlowMode": WF_CONTROL_FLOW_START,
                "WFInput": _conditional_input(uuid_choice_text, "Text", coerce_to_string=True),
            },
        ),
        # 66. Select Photos
        _make_action(
            "is.workflow.actions.selectphoto",
            {
                "UUID": uuid_loop_photo,
                "WFSelectMultiplePhotos": False,
            },
        ),
        # 67. Guard: if no photo selected -> exit
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_loop_photo_empty_if,
                "WFCondition": WF_CONDITION_DOES_NOT_HAVE_ANY_VALUE,
                "WFControlFlowMode": WF_CONTROL_FLOW_START,
                "WFInput": _conditional_input(uuid_loop_photo, "Photos"),
            },
        ),
        # 68. Exit (no photo)
        _make_action(
            "is.workflow.actions.exit",
            {
                "UUID": uuid_exit_loop_photo_empty,
            },
        ),
        # 69. End If (no photo)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_loop_photo_empty_if,
                "UUID": uuid_endif_loop_photo_empty,
                "WFControlFlowMode": WF_CONTROL_FLOW_END,
            },
        ),
        # 70. Ask for optional caption
        _make_action(
            "is.workflow.actions.ask",
            {
                "UUID": uuid_loop_caption,
                "WFAskActionDefaultAnswer": "",
                "WFAskActionPrompt": PROMPT_IMAGE_CAPTION,
                "WFInputType": "Text",
            },
        ),
        # 71. Upload selected photo via multipart Form (WFTokenAttachmentParameterState)
        _make_action(
            "is.workflow.actions.downloadurl",
            {
                "ShowHeaders": True,
                "UUID": uuid_loop_img_dl,
                "WFHTTPBodyType": "Form",
                "WFFormValues": _dict_field_value(
                    [
                        _dict_file_item("file", uuid_loop_photo, "Photos"),
                        _dict_text_item("text", uuid_loop_caption, "Provided Input"),
                        _dict_literal_text_item("wait", "true"),
                    ]
                ),
                "WFHTTPHeaders": _auth_headers(),
                "WFHTTPMethod": "POST",
                "WFURL": _action_token_string(uuid_val_url, "Dictionary Value"),
            },
        ),
        # 72. Set Variable `resp` = upload response
        _make_action(
            "is.workflow.actions.setvariable",
            {
                "UUID": uuid_set_resp_loop_img,
                "WFInput": _action_output_attachment(uuid_loop_img_dl, "Contents of URL"),
                "WFVariableName": "resp",
            },
        ),
        # 73. Otherwise (dynamic Collie `--opt` / `--suggest` option picked!)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_img_if,
                "WFControlFlowMode": WF_CONTROL_FLOW_OTHERWISE,
            },
        ),
        # 74. POST selected option + reply_to=reply_entry_id + wait="true"
        _make_action(
            "is.workflow.actions.downloadurl",
            {
                "ShowHeaders": True,
                "UUID": uuid_loop_opt_dl,
                "WFHTTPBodyType": "JSON",
                "WFHTTPHeaders": _auth_headers(),
                "WFHTTPMethod": "POST",
                "WFJSONValues": _dict_field_value(
                    [
                        _dict_text_item("text", uuid_choice_text, "Text"),
                        _dict_text_item("reply_to", uuid_val_reply_id, "Dictionary Value"),
                        _dict_literal_text_item("wait", "true"),
                    ]
                ),
                "WFURL": _action_token_string(uuid_val_url, "Dictionary Value"),
            },
        ),
        # 75. Set Variable `resp` = next reply after option selection
        _make_action(
            "is.workflow.actions.setvariable",
            {
                "UUID": uuid_set_resp_loop_opt,
                "WFInput": _action_output_attachment(uuid_loop_opt_dl, "Contents of URL"),
                "WFVariableName": "resp",
            },
        ),
        # 76. End If (image vs dynamic option)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_img_if,
                "UUID": uuid_endif_choice_img,
                "WFControlFlowMode": WF_CONTROL_FLOW_END,
            },
        ),
        # 77. End If (continue text)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_txt_if,
                "UUID": uuid_endif_choice_txt,
                "WFControlFlowMode": WF_CONTROL_FLOW_END,
            },
        ),
        # 77b. End If (wait more)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_wait_if,
                "UUID": uuid_endif_choice_wait,
                "WFControlFlowMode": WF_CONTROL_FLOW_END,
            },
        ),
        # 78. End If (open web)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_web_if,
                "UUID": uuid_endif_choice_web,
                "WFControlFlowMode": WF_CONTROL_FLOW_END,
            },
        ),
        # 79. End If (close)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_close_if,
                "UUID": uuid_endif_choice_close,
                "WFControlFlowMode": WF_CONTROL_FLOW_END,
            },
        ),
        # 80. End Repeat
        _make_action(
            "is.workflow.actions.repeat.count",
            {
                "GroupingIdentifier": group_chat_repeat,
                "UUID": uuid_end_repeat,
                "WFControlFlowMode": WF_CONTROL_FLOW_END,
            },
        ),
        # 81. End If (inner: config file check)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_config_if,
                "UUID": uuid_endif_config,
                "WFControlFlowMode": WF_CONTROL_FLOW_END,
            },
        ),
        # 82. End If (outer: clipboard check)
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
        "WFWorkflowHasShortcutInputVariables": True,
        "WFWorkflowIcon": {
            "WFWorkflowIconGlyphNumber": 59771,
            "WFWorkflowIconImageData": b"",
            "WFWorkflowIconStartColor": 431817727,
        },
        "WFWorkflowImportQuestions": [],
        "WFWorkflowInputContentItemClasses": list(IMAGE_WORKFLOW_INPUT_CLASSES),
        "WFWorkflowMinimumClientVersion": 900,
        "WFWorkflowMinimumClientVersionString": "900",
        "WFWorkflowOutputContentItemClasses": [],
        "WFWorkflowTypes": ["ActionExtension", "NCWidget", "WatchKit"],
    }


def generate_shortcut_bytes() -> bytes:
    """Serialize the text/chat workflow dictionary as a binary Apple plist."""
    return plistlib.dumps(build_shortcut_plist(), fmt=plistlib.FMT_BINARY)


def build_share_image_shortcut_plist() -> dict[str, Any]:
    """Build the Apple Shortcuts workflow dictionary for '发图给 Collie'.

    Supports both Share Sheet (Photos / Screenshot -> Share -> 发图给 Collie)
    and direct tap (automatically prompts Select Photos when ShortcutInput is empty).
    Reuses the exact same iCloud Drive/Shortcuts/collie-shortcuts-config.json file.
    """
    uuid_clipboard = _stable_uuid("image:action:getclipboard")
    uuid_clipboard_text = _stable_uuid("image:action:clipboard_text")
    uuid_named_config = _stable_uuid("image:action:named_config")
    uuid_save_config = _stable_uuid("image:action:save_config")
    uuid_empty_text = _stable_uuid("image:action:empty_text")
    uuid_clear_clipboard = _stable_uuid("image:action:clear_clipboard")
    uuid_alert_saved = _stable_uuid("image:action:alert_saved")
    uuid_exit_saved = _stable_uuid("image:action:exit_saved")
    uuid_get_file = _stable_uuid("image:action:get_file")
    uuid_alert_missing = _stable_uuid("image:action:alert_missing")
    uuid_exit_missing = _stable_uuid("image:action:exit_missing")
    uuid_config_dict = _stable_uuid("image:action:config_dict")
    uuid_val_url = _stable_uuid("image:action:val_url")
    uuid_val_base_url = _stable_uuid("image:action:val_base_url")
    uuid_val_auth = _stable_uuid("image:action:val_authorization")
    uuid_val_token = _stable_uuid("image:action:val_shortcuts_token")
    uuid_select_photo = _stable_uuid("image:action:select_photo")
    uuid_shared_input = _stable_uuid("image:action:shared_input")
    uuid_endif_image = _stable_uuid("image:action:endif_image")
    uuid_exit_empty_image = _stable_uuid("image:action:exit_empty_image")
    uuid_endif_empty_image = _stable_uuid("image:action:endif_empty_image")
    uuid_ask_caption = _stable_uuid("image:action:ask_caption")
    uuid_download_url = _stable_uuid("image:action:download_url")
    uuid_resp_dict = _stable_uuid("image:action:resp_dict")
    uuid_val_reply = _stable_uuid("image:action:val_display_reply")
    uuid_val_web_url = _stable_uuid("image:action:val_web_url")
    uuid_open_base_url = _stable_uuid("image:action:open_base_url")
    uuid_open_web_url = _stable_uuid("image:action:open_web_url")
    uuid_endif_open_url = _stable_uuid("image:action:endif_open_url")
    uuid_exit_after_open = _stable_uuid("image:action:exit_after_open")
    uuid_exit_close = _stable_uuid("image:action:exit_close")
    uuid_end_menu = _stable_uuid("image:action:end_menu")
    uuid_endif_config = _stable_uuid("image:action:endif_config")
    uuid_endif_clipboard = _stable_uuid("image:action:endif_clipboard")

    group_clipboard_if = _stable_uuid("image:group:clipboard_if")
    group_config_if = _stable_uuid("image:group:config_if")
    group_image_if = _stable_uuid("image:group:image_if")
    group_empty_image_if = _stable_uuid("image:group:empty_image_if")
    group_reply_menu = _stable_uuid("image:group:reply_menu")
    group_open_url_if = _stable_uuid("image:group:open_url_if")

    actions: list[dict[str, Any]] = [
        # 1. Get Clipboard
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
        # 3. If Text contains "collie_shortcuts_v1" -> save shared config & clear clipboard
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
        # 4. Set Name to exact "collie-shortcuts-config.json"
        _make_action(
            "is.workflow.actions.setitemname",
            {
                "UUID": uuid_named_config,
                "WFDontIncludeFileExtension": True,
                "WFInput": _action_output_attachment(uuid_clipboard_text, "Text"),
                "WFName": CONFIG_FILENAME,
            },
        ),
        # 5. Save Renamed Item directly into iCloud Drive/Shortcuts/
        _make_action(
            "is.workflow.actions.documentpicker.save",
            {
                "UUID": uuid_save_config,
                "WFAskWhereToSave": False,
                "WFInput": _action_output_attachment(uuid_named_config, "Renamed Item"),
                "WFSaveFileOverwrite": True,
            },
        ),
        # 6. Empty Text
        _make_action(
            "is.workflow.actions.gettext",
            {
                "UUID": uuid_empty_text,
                "WFTextActionText": "",
            },
        ),
        # 7. Clear Clipboard
        _make_action(
            "is.workflow.actions.setclipboard",
            {
                "UUID": uuid_clear_clipboard,
                "WFInput": _action_output_attachment(uuid_empty_text, "Text"),
            },
        ),
        # 8. Show Alert: config saved
        _make_action(
            "is.workflow.actions.alert",
            {
                "UUID": uuid_alert_saved,
                "WFAlertActionCancelButtonShown": False,
                "WFAlertActionMessage": ALERT_CONFIG_SAVED,
                "WFAlertActionTitle": IMAGE_SHORTCUT_NAME,
            },
        ),
        # 9. Stop This Shortcut
        _make_action(
            "is.workflow.actions.exit",
            {
                "UUID": uuid_exit_saved,
            },
        ),
        # 10. Otherwise (clipboard is not config JSON)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_clipboard_if,
                "WFControlFlowMode": WF_CONTROL_FLOW_OTHERWISE,
            },
        ),
        # 11. Get File collie-shortcuts-config.json (shared with text shortcut)
        _make_action(
            "is.workflow.actions.documentpicker.open",
            {
                "UUID": uuid_get_file,
                "WFFileErrorIfNotFound": False,
                "WFGetFilePath": CONFIG_FILENAME,
                "WFShowFilePicker": False,
            },
        ),
        # 12. If File does not have any value -> alert missing config
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_config_if,
                "WFCondition": WF_CONDITION_DOES_NOT_HAVE_ANY_VALUE,
                "WFControlFlowMode": WF_CONTROL_FLOW_START,
                "WFInput": _conditional_input(uuid_get_file, "File"),
            },
        ),
        # 13. Show Alert: config missing
        _make_action(
            "is.workflow.actions.alert",
            {
                "UUID": uuid_alert_missing,
                "WFAlertActionCancelButtonShown": False,
                "WFAlertActionMessage": ALERT_CONFIG_MISSING,
                "WFAlertActionTitle": IMAGE_SHORTCUT_NAME,
            },
        ),
        # 14. Stop This Shortcut
        _make_action(
            "is.workflow.actions.exit",
            {
                "UUID": uuid_exit_missing,
            },
        ),
        # 15. Otherwise (config file exists)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_config_if,
                "WFControlFlowMode": WF_CONTROL_FLOW_OTHERWISE,
            },
        ),
        # 16. Get Dictionary from Input (config file)
        _make_action(
            "is.workflow.actions.detect.dictionary",
            {
                "UUID": uuid_config_dict,
                "WFInput": _action_output_attachment(uuid_get_file, "File"),
            },
        ),
        # 17. Get Dictionary Value: url
        _make_action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": uuid_val_url,
                "WFDictionaryKey": "url",
                "WFGetDictionaryValueType": "Value",
                "WFInput": _action_output_attachment(uuid_config_dict, "Dictionary"),
            },
        ),
        # 18. Get Dictionary Value: base_url
        _make_action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": uuid_val_base_url,
                "WFDictionaryKey": "base_url",
                "WFGetDictionaryValueType": "Value",
                "WFInput": _action_output_attachment(uuid_config_dict, "Dictionary"),
            },
        ),
        # 19. Get Dictionary Value: authorization
        _make_action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": uuid_val_auth,
                "WFDictionaryKey": "authorization",
                "WFGetDictionaryValueType": "Value",
                "WFInput": _action_output_attachment(uuid_config_dict, "Dictionary"),
            },
        ),
        # 20. Get Dictionary Value: shortcuts_token
        _make_action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": uuid_val_token,
                "WFDictionaryKey": "shortcuts_token",
                "WFGetDictionaryValueType": "Value",
                "WFInput": _action_output_attachment(uuid_config_dict, "Dictionary"),
            },
        ),
        # 21. If Shortcut Input does not have any value -> Select Photo; else use Shortcut Input
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_image_if,
                "WFCondition": WF_CONDITION_DOES_NOT_HAVE_ANY_VALUE,
                "WFControlFlowMode": WF_CONTROL_FLOW_START,
                "WFInput": _extension_conditional_input(),
            },
        ),
        # 22. Select Photos (single photo when launched directly from home screen / app)
        _make_action(
            "is.workflow.actions.selectphoto",
            {
                "UUID": uuid_select_photo,
                "WFSelectMultiplePhotos": False,
            },
        ),
        # 23. Otherwise (launched from Share Sheet with image/file input)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_image_if,
                "WFControlFlowMode": WF_CONTROL_FLOW_OTHERWISE,
            },
        ),
        # 24. Get Variable: Shortcut Input (ExtensionInput)
        _make_action(
            "is.workflow.actions.getvariable",
            {
                "UUID": uuid_shared_input,
                "WFVariable": _extension_input_attachment(),
            },
        ),
        # 25. End If (image source -> outputs selected or shared image)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_image_if,
                "UUID": uuid_endif_image,
                "WFControlFlowMode": WF_CONTROL_FLOW_END,
            },
        ),
        # 26. Guard: if no image selected -> exit gracefully
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_empty_image_if,
                "WFCondition": WF_CONDITION_DOES_NOT_HAVE_ANY_VALUE,
                "WFControlFlowMode": WF_CONTROL_FLOW_START,
                "WFInput": _conditional_input(uuid_endif_image, "If Result"),
            },
        ),
        # 27. Stop This Shortcut (no image)
        _make_action(
            "is.workflow.actions.exit",
            {
                "UUID": uuid_exit_empty_image,
            },
        ),
        # 28. End If (empty image guard)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_empty_image_if,
                "UUID": uuid_endif_empty_image,
                "WFControlFlowMode": WF_CONTROL_FLOW_END,
            },
        ),
        # 29. Ask for optional caption (default empty -> tap Done sends pure image)
        _make_action(
            "is.workflow.actions.ask",
            {
                "UUID": uuid_ask_caption,
                "WFAskActionDefaultAnswer": "",
                "WFAskActionPrompt": PROMPT_IMAGE_CAPTION,
                "WFInputType": "Text",
            },
        ),
        # 30. Get Contents of URL (POST multipart/form-data with file, text & wait="true")
        _make_action(
            "is.workflow.actions.downloadurl",
            {
                "ShowHeaders": True,
                "UUID": uuid_download_url,
                "WFHTTPBodyType": "Form",
                "WFFormValues": _dict_field_value(
                    [
                        _dict_file_item("file", uuid_endif_image, "If Result"),
                        _dict_text_item("text", uuid_ask_caption, "Provided Input"),
                        _dict_literal_text_item("wait", "true"),
                    ]
                ),
                "WFHTTPHeaders": _dict_field_value(
                    [
                        _dict_text_item("Authorization", uuid_val_auth, "Dictionary Value"),
                        _dict_text_item("X-Shortcuts-Token", uuid_val_token, "Dictionary Value"),
                    ]
                ),
                "WFHTTPMethod": "POST",
                "WFURL": _action_token_string(uuid_val_url, "Dictionary Value"),
            },
        ),
        # 31. Get Dictionary from Input (API response JSON)
        _make_action(
            "is.workflow.actions.detect.dictionary",
            {
                "UUID": uuid_resp_dict,
                "WFInput": _action_output_attachment(uuid_download_url, "Contents of URL"),
            },
        ),
        # 32. Get Dictionary Value: display_reply
        _make_action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": uuid_val_reply,
                "WFDictionaryKey": "display_reply",
                "WFGetDictionaryValueType": "Value",
                "WFInput": _action_output_attachment(uuid_resp_dict, "Dictionary"),
            },
        ),
        # 33. Get Dictionary Value: web_url
        _make_action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": uuid_val_web_url,
                "WFDictionaryKey": "web_url",
                "WFGetDictionaryValueType": "Value",
                "WFInput": _action_output_attachment(uuid_resp_dict, "Dictionary"),
            },
        ),
        # 34. Choose from Menu: show Collie reply + Open Collie Web / Close
        _make_action(
            "is.workflow.actions.choosefrommenu",
            {
                "GroupingIdentifier": group_reply_menu,
                "WFControlFlowMode": WF_CONTROL_FLOW_START,
                "WFMenuItems": list(IMAGE_MENU_ITEMS),
                "WFMenuPrompt": _action_token_string(uuid_val_reply, "Dictionary Value"),
            },
        ),
        # 35. Menu Item 1: "打开 Collie 网页"
        _make_action(
            "is.workflow.actions.choosefrommenu",
            {
                "GroupingIdentifier": group_reply_menu,
                "WFControlFlowMode": WF_CONTROL_FLOW_OTHERWISE,
                "WFMenuItemTitle": MENU_OPT_OPEN_WEB,
            },
        ),
        # 36. If base_url has any value -> open base_url, else open web_url
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_open_url_if,
                "WFCondition": WF_CONDITION_HAS_ANY_VALUE,
                "WFControlFlowMode": WF_CONTROL_FLOW_START,
                "WFInput": _conditional_input(uuid_val_base_url, "Dictionary Value"),
            },
        ),
        # 37. Open URLs: base_url
        _make_action(
            "is.workflow.actions.openurl",
            {
                "UUID": uuid_open_base_url,
                "WFInput": _action_output_attachment(uuid_val_base_url, "Dictionary Value"),
            },
        ),
        # 38. Otherwise
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_open_url_if,
                "WFControlFlowMode": WF_CONTROL_FLOW_OTHERWISE,
            },
        ),
        # 39. Open URLs: web_url
        _make_action(
            "is.workflow.actions.openurl",
            {
                "UUID": uuid_open_web_url,
                "WFInput": _action_output_attachment(uuid_val_web_url, "Dictionary Value"),
            },
        ),
        # 40. End If (open_url fallback)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_open_url_if,
                "UUID": uuid_endif_open_url,
                "WFControlFlowMode": WF_CONTROL_FLOW_END,
            },
        ),
        # 41. Stop This Shortcut after opening web
        _make_action(
            "is.workflow.actions.exit",
            {
                "UUID": uuid_exit_after_open,
            },
        ),
        # 42. Menu Item 2: "关闭"
        _make_action(
            "is.workflow.actions.choosefrommenu",
            {
                "GroupingIdentifier": group_reply_menu,
                "WFControlFlowMode": WF_CONTROL_FLOW_OTHERWISE,
                "WFMenuItemTitle": MENU_OPT_CLOSE,
            },
        ),
        # 43. Stop This Shortcut (close)
        _make_action(
            "is.workflow.actions.exit",
            {
                "UUID": uuid_exit_close,
            },
        ),
        # 44. End Menu
        _make_action(
            "is.workflow.actions.choosefrommenu",
            {
                "GroupingIdentifier": group_reply_menu,
                "UUID": uuid_end_menu,
                "WFControlFlowMode": WF_CONTROL_FLOW_END,
            },
        ),
        # 45. End If (inner: config file check)
        _make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_config_if,
                "UUID": uuid_endif_config,
                "WFControlFlowMode": WF_CONTROL_FLOW_END,
            },
        ),
        # 46. End If (outer: clipboard check)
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
        "WFWorkflowHasShortcutInputVariables": True,
        "WFWorkflowIcon": {
            "WFWorkflowIconGlyphNumber": 59784,
            "WFWorkflowIconImageData": b"",
            "WFWorkflowIconStartColor": 4282601983,
        },
        "WFWorkflowImportQuestions": [],
        "WFWorkflowInputContentItemClasses": list(IMAGE_WORKFLOW_INPUT_CLASSES),
        "WFWorkflowMinimumClientVersion": 900,
        "WFWorkflowMinimumClientVersionString": "900",
        "WFWorkflowOutputContentItemClasses": [],
        "WFWorkflowTypes": ["ActionExtension", "NCWidget", "WatchKit"],
    }


def generate_share_image_shortcut_bytes() -> bytes:
    """Serialize the share-image workflow dictionary as a binary Apple plist."""
    return plistlib.dumps(build_share_image_shortcut_plist(), fmt=plistlib.FMT_BINARY)


def write_share_image_shortcut(output_path: str | Path) -> Path:
    """Write the binary plist collie-share-image .shortcut file to output_path."""
    path = Path(output_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(generate_share_image_shortcut_bytes())
    return path


def write_shortcut(output_path: str | Path) -> Path:
    """Write the binary plist .shortcut file to output_path."""
    path = Path(output_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(generate_shortcut_bytes())
    return path


def sign_shortcut_macos(unsigned_path: Path, signed_path: Path) -> Path:
    """Sign an unsigned .shortcut file using macOS `shortcuts sign --mode anyone`."""
    shortcuts_bin = shutil.which("shortcuts")
    if not shortcuts_bin:
        raise RuntimeError(
            "macOS `shortcuts` CLI not found in PATH; run this on macOS 12+ to sign."
        )
    signed_path.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        [
            shortcuts_bin,
            "sign",
            "--mode",
            "anyone",
            "-i",
            str(unsigned_path),
            "-o",
            str(signed_path),
        ],
        check=True,
    )
    return signed_path


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Generate unsigned Apple Shortcuts binary plist for '发给 Collie'."
    )
    parser.add_argument(
        "--kind",
        choices=("text", "image"),
        default="text",
        help="Which shortcut to generate: 'text' (发给 Collie) or 'image' (发图给 Collie). Default: text.",
    )
    parser.add_argument(
        "-o",
        "--output",
        default=None,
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
        help="Print base64 of the final artifact (signed file if --sign-out is set, else unsigned).",
    )
    args = parser.parse_args(argv)

    default_out = (
        "collie-share-image-unsigned.shortcut"
        if args.kind == "image"
        else "collie-send-unsigned.shortcut"
    )
    out_path = args.output or default_out
    unsigned_path = (
        write_share_image_shortcut(out_path)
        if args.kind == "image"
        else write_shortcut(out_path)
    )
    final_path = unsigned_path

    if args.sign_out:
        final_path = sign_shortcut_macos(unsigned_path, Path(args.sign_out))

    if args.base64:
        sys.stdout.write(base64.b64encode(final_path.read_bytes()).decode("ascii") + "\n")
    else:
        print(f"Generated {final_path} ({final_path.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

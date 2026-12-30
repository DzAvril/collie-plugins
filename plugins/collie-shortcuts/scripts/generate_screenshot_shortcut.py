#!/usr/bin/env python3
"""Zero-dependency generator for the unsigned Apple Shortcuts workflow plist
("截屏发给 Collie" / collie-screenshot-unsigned.shortcut).

Designed for iOS Back Tap (轻点背面三下) and instant capture:
  1. Immediately runs `is.workflow.actions.takescreenshot` as the very first
     action so no prompt or banner obscures the screen before capture.
  2. Reads shared iCloud config `Shortcuts/collie-shortcuts-config.json`
     (alerts the user to run "发给 Collie" once if missing).
  3. Prompts for an optional caption (empty input sends the screenshot directly).
  4. Uploads screenshot (`file`, WFItemType=5 double-wrapped) + caption (`message`)
     + `wait="true"` via multipart/form-data POST to `config_dict['url']` (`/api/send`).
  5. Enters the same multi-turn interactive reply loop as "发给 Collie"
     (dynamic `--opt`/`--suggest` items, 🔄 等待后续回复 via `wait_only=true`,
     💬 继续输入, 🖼️ 发送图片, 🌐 打开 Collie 网页, ✕ 关闭).

Sign on macOS via:
    shortcuts sign --mode anyone \
        -i collie-screenshot-unsigned.shortcut \
        -o static/collie-screenshot.shortcut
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

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scripts import generate_shortcut as base

SHORTCUT_NAME = "截屏发给 Collie"
CONFIG_FILENAME = base.CONFIG_FILENAME
ALERT_CONFIG_MISSING = "未找到 Collie 配置，请先运行一次「发给 Collie」保存配置后再使用"
PROMPT_SCREENSHOT_CAPTION = "附带文字说明（留空直接发截图）"

_UUID_NAMESPACE = uuid.UUID("c2e4a719-8b53-4d62-a1f0-5e9c3b84d217")


def _stable_uuid(label: str) -> str:
    return str(uuid.uuid5(_UUID_NAMESPACE, f"collie-screenshot-shortcut:v1:{label}")).upper()


def build_screenshot_shortcut_plist() -> dict[str, Any]:
    """Build the Apple Shortcuts workflow dictionary for '截屏发给 Collie'."""
    # Step 1: Immediate screenshot before any UI prompt
    uuid_screenshot = _stable_uuid("action:takescreenshot")

    # Step 2: Load shared iCloud config
    uuid_get_file = _stable_uuid("action:get_file")
    uuid_alert_missing = _stable_uuid("action:alert_missing")
    uuid_exit_missing = _stable_uuid("action:exit_missing")
    uuid_config_dict = _stable_uuid("action:config_dict")
    uuid_val_url = _stable_uuid("action:val_url")
    uuid_val_base_url = _stable_uuid("action:val_base_url")
    uuid_val_auth = _stable_uuid("action:val_authorization")
    uuid_val_token = _stable_uuid("action:val_shortcuts_token")

    # Step 3 & 4: Optional caption + multipart upload
    uuid_ask_caption = _stable_uuid("action:ask_caption")
    uuid_upload_dl = _stable_uuid("action:upload_dl")
    uuid_set_resp_init = _stable_uuid("action:set_resp_init")

    # Step 5: Multi-turn reply loop (reusing collie-send UX)
    uuid_get_resp = _stable_uuid("action:get_resp")
    uuid_resp_dict = _stable_uuid("action:resp_dict")
    uuid_val_reply = _stable_uuid("action:val_display_reply")
    uuid_alert_reply_empty = _stable_uuid("v096:action:alert_reply_empty")
    uuid_exit_reply_empty = _stable_uuid("v096:action:exit_reply_empty")
    uuid_endif_reply_empty = _stable_uuid("v096:action:endif_reply_empty")
    uuid_val_menu_items = _stable_uuid("action:val_menu_items")
    uuid_val_reply_id = _stable_uuid("action:val_reply_entry_id")
    uuid_val_web_url = _stable_uuid("action:val_web_url")
    uuid_choice = _stable_uuid("action:choose_from_list")
    uuid_exit_choice_empty = _stable_uuid("action:exit_choice_empty")
    uuid_endif_choice_empty = _stable_uuid("action:endif_choice_empty")
    uuid_choice_text = _stable_uuid("action:choice_text")
    uuid_exit_close = _stable_uuid("action:exit_close")
    uuid_open_base_url = _stable_uuid("action:open_base_url")
    uuid_open_web_url = _stable_uuid("action:open_web_url")
    uuid_endif_open_url = _stable_uuid("action:endif_open_url")
    uuid_exit_after_open = _stable_uuid("action:exit_after_open")
    uuid_loop_wait_dl = _stable_uuid("action:loop_wait_dl")
    uuid_set_resp_loop_wait = _stable_uuid("action:set_resp_loop_wait")
    uuid_endif_choice_wait = _stable_uuid("action:endif_choice_wait")
    uuid_loop_ask = _stable_uuid("action:loop_ask")
    uuid_exit_loop_empty = _stable_uuid("action:exit_loop_empty")
    uuid_endif_loop_empty = _stable_uuid("action:endif_loop_empty")
    uuid_loop_txt_dl = _stable_uuid("action:loop_txt_dl")
    uuid_set_resp_loop_txt = _stable_uuid("action:set_resp_loop_txt")
    uuid_loop_photo = _stable_uuid("action:loop_photo")
    uuid_exit_loop_photo_empty = _stable_uuid("action:exit_loop_photo_empty")
    uuid_endif_loop_photo_empty = _stable_uuid("action:endif_loop_photo_empty")
    uuid_loop_caption = _stable_uuid("action:loop_caption")
    uuid_loop_img_dl = _stable_uuid("action:loop_img_dl")
    uuid_set_resp_loop_img = _stable_uuid("action:set_resp_loop_img")
    uuid_loop_opt_dl = _stable_uuid("action:loop_opt_dl")
    uuid_set_resp_loop_opt = _stable_uuid("action:set_resp_loop_opt")
    uuid_endif_choice_img = _stable_uuid("action:endif_choice_img")
    uuid_endif_choice_txt = _stable_uuid("action:endif_choice_txt")
    uuid_endif_choice_web = _stable_uuid("action:endif_choice_web")
    uuid_endif_choice_close = _stable_uuid("action:endif_choice_close")
    uuid_end_repeat = _stable_uuid("action:end_repeat")
    uuid_endif_config = _stable_uuid("action:endif_config")

    # Control-flow GroupingIdentifier UUIDs
    group_config_if = _stable_uuid("group:config_if")
    group_chat_repeat = _stable_uuid("group:chat_repeat")
    group_reply_empty_if = _stable_uuid("v096:group:reply_empty_if")
    group_choice_empty_if = _stable_uuid("group:choice_empty_if")
    group_choice_close_if = _stable_uuid("group:choice_close_if")
    group_choice_web_if = _stable_uuid("group:choice_web_if")
    group_open_url_if = _stable_uuid("group:open_url_if")
    group_choice_wait_if = _stable_uuid("group:choice_wait_if")
    group_choice_txt_if = _stable_uuid("group:choice_txt_if")
    group_loop_empty_if = _stable_uuid("group:loop_empty_if")
    group_choice_img_if = _stable_uuid("group:choice_img_if")
    group_loop_photo_empty_if = _stable_uuid("group:loop_photo_empty_if")

    def _auth_headers() -> dict[str, Any]:
        return base._dict_field_value(
            [
                base._dict_text_item("Authorization", uuid_val_auth, "Dictionary Value"),
                base._dict_text_item("X-Shortcuts-Token", uuid_val_token, "Dictionary Value"),
            ]
        )

    actions: list[dict[str, Any]] = [
        # 1. Take Screenshot immediately (MUST be first so Back Tap captures clean screen)
        base._make_action(
            "is.workflow.actions.takescreenshot",
            {
                "UUID": uuid_screenshot,
            },
        ),
        # 2. Get shared config file Shortcuts/collie-shortcuts-config.json (no error if not found)
        base._make_action(
            "is.workflow.actions.documentpicker.open",
            {
                "UUID": uuid_get_file,
                "WFFileErrorIfNotFound": False,
                "WFGetFilePath": CONFIG_FILENAME,
                "WFShowFilePicker": False,
            },
        ),
        # 3. If File does not have any value -> alert user to run "发给 Collie" once & exit
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_config_if,
                "WFCondition": base.WF_CONDITION_DOES_NOT_HAVE_ANY_VALUE,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_START,
                "WFInput": base._conditional_input(uuid_get_file, "File"),
            },
        ),
        # 4. Show Alert: config missing
        base._make_action(
            "is.workflow.actions.alert",
            {
                "UUID": uuid_alert_missing,
                "WFAlertActionCancelButtonShown": False,
                "WFAlertActionMessage": ALERT_CONFIG_MISSING,
                "WFAlertActionTitle": SHORTCUT_NAME,
            },
        ),
        # 5. Stop This Shortcut
        base._make_action(
            "is.workflow.actions.exit",
            {
                "UUID": uuid_exit_missing,
            },
        ),
        # 6. Otherwise (config file exists)
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_config_if,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_OTHERWISE,
            },
        ),
        # 7. Get Dictionary from Input (config file)
        base._make_action(
            "is.workflow.actions.detect.dictionary",
            {
                "UUID": uuid_config_dict,
                "WFInput": base._action_output_attachment(uuid_get_file, "File"),
            },
        ),
        # 8. Get Dictionary Value: url
        base._make_action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": uuid_val_url,
                "WFDictionaryKey": "url",
                "WFGetDictionaryValueType": "Value",
                "WFInput": base._action_output_attachment(uuid_config_dict, "Dictionary"),
            },
        ),
        # 9. Get Dictionary Value: base_url
        base._make_action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": uuid_val_base_url,
                "WFDictionaryKey": "base_url",
                "WFGetDictionaryValueType": "Value",
                "WFInput": base._action_output_attachment(uuid_config_dict, "Dictionary"),
            },
        ),
        # 10. Get Dictionary Value: authorization
        base._make_action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": uuid_val_auth,
                "WFDictionaryKey": "authorization",
                "WFGetDictionaryValueType": "Value",
                "WFInput": base._action_output_attachment(uuid_config_dict, "Dictionary"),
            },
        ),
        # 11. Get Dictionary Value: shortcuts_token
        base._make_action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": uuid_val_token,
                "WFDictionaryKey": "shortcuts_token",
                "WFGetDictionaryValueType": "Value",
                "WFInput": base._action_output_attachment(uuid_config_dict, "Dictionary"),
            },
        ),
        # 12. Ask for optional caption (empty allowed -> tap Done sends screenshot directly)
        base._make_action(
            "is.workflow.actions.ask",
            {
                "UUID": uuid_ask_caption,
                "WFAskActionDefaultAnswer": "",
                "WFAskActionPrompt": PROMPT_SCREENSHOT_CAPTION,
                "WFInputType": "Text",
            },
        ),
        # 13. Upload screenshot via multipart/form-data to config_dict['url']
        base._make_action(
            "is.workflow.actions.downloadurl",
            {
                "ShowHeaders": True,
                "UUID": uuid_upload_dl,
                "WFHTTPBodyType": "Form",
                "WFFormValues": base._dict_field_value(
                    [
                        base._dict_file_item("file", uuid_screenshot, "Screenshot"),
                        base._dict_text_item("message", uuid_ask_caption, "Provided Input"),
                        base._dict_literal_text_item("wait", "true"),
                    ]
                ),
                "WFHTTPHeaders": _auth_headers(),
                "WFHTTPMethod": "POST",
                "WFURL": base._action_token_string(uuid_val_url, "Dictionary Value"),
            },
        ),
        # 14. Set Variable `resp` = upload response
        base._make_action(
            "is.workflow.actions.setvariable",
            {
                "UUID": uuid_set_resp_init,
                "WFInput": base._action_output_attachment(uuid_upload_dl, "Contents of URL"),
                "WFVariableName": "resp",
            },
        ),
        # 15. Repeat up to 20 rounds for dynamic multi-turn interaction
        base._make_action(
            "is.workflow.actions.repeat.count",
            {
                "GroupingIdentifier": group_chat_repeat,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_START,
                "WFRepeatCount": base.CHAT_MAX_ROUNDS,
            },
        ),
        # 16. Get Variable `resp`
        base._make_action(
            "is.workflow.actions.getvariable",
            {
                "UUID": uuid_get_resp,
                "WFVariable": base._named_variable_attachment("resp"),
            },
        ),
        # 17. Get Dictionary from Input (`resp` JSON)
        base._make_action(
            "is.workflow.actions.detect.dictionary",
            {
                "UUID": uuid_resp_dict,
                "WFInput": base._action_output_attachment(uuid_get_resp, "resp"),
            },
        ),
        # 18. Get Dictionary Value: display_reply
        base._make_action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": uuid_val_reply,
                "WFDictionaryKey": "display_reply",
                "WFGetDictionaryValueType": "Value",
                "WFInput": base._action_output_attachment(uuid_resp_dict, "Dictionary"),
            },
        ),
        # 18b. If display_reply does not have any value (e.g. HTTP 401 / non-JSON) -> alert & exit
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_reply_empty_if,
                "WFCondition": base.WF_CONDITION_DOES_NOT_HAVE_ANY_VALUE,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_START,
                "WFInput": base._conditional_input(uuid_val_reply, "Dictionary Value"),
            },
        ),
        base._make_action(
            "is.workflow.actions.alert",
            {
                "UUID": uuid_alert_reply_empty,
                "WFAlertActionCancelButtonShown": False,
                "WFAlertActionMessage": base.ALERT_REQUEST_FAILED,
                "WFAlertActionTitle": SHORTCUT_NAME,
            },
        ),
        base._make_action(
            "is.workflow.actions.exit",
            {
                "UUID": uuid_exit_reply_empty,
            },
        ),
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_reply_empty_if,
                "UUID": uuid_endif_reply_empty,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_END,
            },
        ),
        # 19. Get Dictionary Value: menu_items
        base._make_action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": uuid_val_menu_items,
                "WFDictionaryKey": "menu_items",
                "WFGetDictionaryValueType": "Value",
                "WFInput": base._action_output_attachment(uuid_resp_dict, "Dictionary"),
            },
        ),
        # 20. Get Dictionary Value: reply_entry_id
        base._make_action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": uuid_val_reply_id,
                "WFDictionaryKey": "reply_entry_id",
                "WFGetDictionaryValueType": "Value",
                "WFInput": base._action_output_attachment(uuid_resp_dict, "Dictionary"),
            },
        ),
        # 21. Get Dictionary Value: web_url
        base._make_action(
            "is.workflow.actions.getvalueforkey",
            {
                "UUID": uuid_val_web_url,
                "WFDictionaryKey": "web_url",
                "WFGetDictionaryValueType": "Value",
                "WFInput": base._action_output_attachment(uuid_resp_dict, "Dictionary"),
            },
        ),
        # 22. Choose from List: prompt=display_reply, input=menu_items
        base._make_action(
            "is.workflow.actions.choosefromlist",
            {
                "UUID": uuid_choice,
                "WFChooseFromListActionPrompt": base._action_token_string(uuid_val_reply, "Dictionary Value"),
                "WFChooseFromListActionSelectMultiple": False,
                "WFInput": base._action_output_attachment(uuid_val_menu_items, "Dictionary Value"),
            },
        ),
        # 23. If Chosen Item does not have any value (Cancel) -> exit
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_empty_if,
                "WFCondition": base.WF_CONDITION_DOES_NOT_HAVE_ANY_VALUE,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_START,
                "WFInput": base._conditional_input(uuid_choice, "Chosen Item"),
            },
        ),
        base._make_action(
            "is.workflow.actions.exit",
            {
                "UUID": uuid_exit_choice_empty,
            },
        ),
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_empty_if,
                "UUID": uuid_endif_choice_empty,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_END,
            },
        ),
        # 26. Convert Chosen Item to plain Text for strict string equality comparisons
        base._make_action(
            "is.workflow.actions.gettext",
            {
                "UUID": uuid_choice_text,
                "WFTextActionText": base._action_token_string(uuid_choice, "Chosen Item"),
            },
        ),
        # 27. If choice == "✕ 关闭" -> exit
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_close_if,
                "WFCondition": base.WF_CONDITION_EQUALS,
                "WFConditionalActionString": base.OPT_CLOSE,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_START,
                "WFInput": base._conditional_input(uuid_choice_text, "Text", coerce_to_string=True),
            },
        ),
        base._make_action(
            "is.workflow.actions.exit",
            {
                "UUID": uuid_exit_close,
            },
        ),
        # 29. Otherwise (not close)
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_close_if,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_OTHERWISE,
            },
        ),
        # 30. If choice == "🌐 打开 Collie 网页" -> open URL & exit
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_web_if,
                "WFCondition": base.WF_CONDITION_EQUALS,
                "WFConditionalActionString": base.OPT_OPEN_WEB,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_START,
                "WFInput": base._conditional_input(uuid_choice_text, "Text", coerce_to_string=True),
            },
        ),
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_open_url_if,
                "WFCondition": base.WF_CONDITION_HAS_ANY_VALUE,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_START,
                "WFInput": base._conditional_input(uuid_val_base_url, "Dictionary Value"),
            },
        ),
        base._make_action(
            "is.workflow.actions.openurl",
            {
                "UUID": uuid_open_base_url,
                "WFInput": base._action_output_attachment(uuid_val_base_url, "Dictionary Value"),
            },
        ),
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_open_url_if,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_OTHERWISE,
            },
        ),
        base._make_action(
            "is.workflow.actions.openurl",
            {
                "UUID": uuid_open_web_url,
                "WFInput": base._action_output_attachment(uuid_val_web_url, "Dictionary Value"),
            },
        ),
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_open_url_if,
                "UUID": uuid_endif_open_url,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_END,
            },
        ),
        base._make_action(
            "is.workflow.actions.exit",
            {
                "UUID": uuid_exit_after_open,
            },
        ),
        # 37. Otherwise (not open web)
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_web_if,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_OTHERWISE,
            },
        ),
        # 38. If choice == "🔄 等待后续回复" -> POST config_dict['url'] with wait_only="true" & after=reply_entry_id
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_wait_if,
                "WFCondition": base.WF_CONDITION_EQUALS,
                "WFConditionalActionString": base.OPT_WAIT_MORE,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_START,
                "WFInput": base._conditional_input(uuid_choice_text, "Text", coerce_to_string=True),
            },
        ),
        base._make_action(
            "is.workflow.actions.downloadurl",
            {
                "ShowHeaders": True,
                "UUID": uuid_loop_wait_dl,
                "WFHTTPBodyType": "JSON",
                "WFHTTPHeaders": _auth_headers(),
                "WFHTTPMethod": "POST",
                "WFJSONValues": base._dict_field_value(
                    [
                        base._dict_literal_text_item("wait_only", "true"),
                        base._dict_text_item("after", uuid_val_reply_id, "Dictionary Value"),
                    ]
                ),
                "WFURL": base._action_token_string(uuid_val_url, "Dictionary Value"),
            },
        ),
        base._make_action(
            "is.workflow.actions.setvariable",
            {
                "UUID": uuid_set_resp_loop_wait,
                "WFInput": base._action_output_attachment(uuid_loop_wait_dl, "Contents of URL"),
                "WFVariableName": "resp",
            },
        ),
        # 41. Otherwise (not wait more)
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_wait_if,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_OTHERWISE,
            },
        ),
        # 42. If choice == "💬 继续输入" -> ask text -> POST -> update resp
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_txt_if,
                "WFCondition": base.WF_CONDITION_EQUALS,
                "WFConditionalActionString": base.OPT_CONTINUE,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_START,
                "WFInput": base._conditional_input(uuid_choice_text, "Text", coerce_to_string=True),
            },
        ),
        base._make_action(
            "is.workflow.actions.ask",
            {
                "UUID": uuid_loop_ask,
                "WFAskActionPrompt": base.PROMPT_MESSAGE,
                "WFInputType": "Text",
            },
        ),
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_loop_empty_if,
                "WFCondition": base.WF_CONDITION_DOES_NOT_HAVE_ANY_VALUE,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_START,
                "WFInput": base._conditional_input(uuid_loop_ask, "Provided Input"),
            },
        ),
        base._make_action(
            "is.workflow.actions.exit",
            {
                "UUID": uuid_exit_loop_empty,
            },
        ),
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_loop_empty_if,
                "UUID": uuid_endif_loop_empty,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_END,
            },
        ),
        base._make_action(
            "is.workflow.actions.downloadurl",
            {
                "ShowHeaders": True,
                "UUID": uuid_loop_txt_dl,
                "WFHTTPBodyType": "JSON",
                "WFHTTPHeaders": _auth_headers(),
                "WFHTTPMethod": "POST",
                "WFJSONValues": base._dict_field_value(
                    [
                        base._dict_text_item("text", uuid_loop_ask, "Provided Input"),
                        base._dict_literal_text_item("wait", "true"),
                    ]
                ),
                "WFURL": base._action_token_string(uuid_val_url, "Dictionary Value"),
            },
        ),
        base._make_action(
            "is.workflow.actions.setvariable",
            {
                "UUID": uuid_set_resp_loop_txt,
                "WFInput": base._action_output_attachment(uuid_loop_txt_dl, "Contents of URL"),
                "WFVariableName": "resp",
            },
        ),
        # 49. Otherwise (not continue text)
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_txt_if,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_OTHERWISE,
            },
        ),
        # 50. If choice == "🖼️ 发送图片" -> Select Photos -> optional caption -> multipart upload -> update resp
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_img_if,
                "WFCondition": base.WF_CONDITION_EQUALS,
                "WFConditionalActionString": base.OPT_SEND_IMAGE,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_START,
                "WFInput": base._conditional_input(uuid_choice_text, "Text", coerce_to_string=True),
            },
        ),
        base._make_action(
            "is.workflow.actions.selectphoto",
            {
                "UUID": uuid_loop_photo,
                "WFSelectMultiplePhotos": False,
            },
        ),
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_loop_photo_empty_if,
                "WFCondition": base.WF_CONDITION_DOES_NOT_HAVE_ANY_VALUE,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_START,
                "WFInput": base._conditional_input(uuid_loop_photo, "Photos"),
            },
        ),
        base._make_action(
            "is.workflow.actions.exit",
            {
                "UUID": uuid_exit_loop_photo_empty,
            },
        ),
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_loop_photo_empty_if,
                "UUID": uuid_endif_loop_photo_empty,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_END,
            },
        ),
        base._make_action(
            "is.workflow.actions.ask",
            {
                "UUID": uuid_loop_caption,
                "WFAskActionDefaultAnswer": "",
                "WFAskActionPrompt": base.PROMPT_IMAGE_CAPTION,
                "WFInputType": "Text",
            },
        ),
        base._make_action(
            "is.workflow.actions.downloadurl",
            {
                "ShowHeaders": True,
                "UUID": uuid_loop_img_dl,
                "WFHTTPBodyType": "Form",
                "WFFormValues": base._dict_field_value(
                    [
                        base._dict_file_item("file", uuid_loop_photo, "Photos"),
                        base._dict_text_item("message", uuid_loop_caption, "Provided Input"),
                        base._dict_literal_text_item("wait", "true"),
                    ]
                ),
                "WFHTTPHeaders": _auth_headers(),
                "WFHTTPMethod": "POST",
                "WFURL": base._action_token_string(uuid_val_url, "Dictionary Value"),
            },
        ),
        base._make_action(
            "is.workflow.actions.setvariable",
            {
                "UUID": uuid_set_resp_loop_img,
                "WFInput": base._action_output_attachment(uuid_loop_img_dl, "Contents of URL"),
                "WFVariableName": "resp",
            },
        ),
        # 58. Otherwise (dynamic Collie `--opt` / `--suggest` option picked)
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_img_if,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_OTHERWISE,
            },
        ),
        base._make_action(
            "is.workflow.actions.downloadurl",
            {
                "ShowHeaders": True,
                "UUID": uuid_loop_opt_dl,
                "WFHTTPBodyType": "JSON",
                "WFHTTPHeaders": _auth_headers(),
                "WFHTTPMethod": "POST",
                "WFJSONValues": base._dict_field_value(
                    [
                        base._dict_text_item("text", uuid_choice_text, "Text"),
                        base._dict_text_item("reply_to", uuid_val_reply_id, "Dictionary Value"),
                        base._dict_literal_text_item("wait", "true"),
                    ]
                ),
                "WFURL": base._action_token_string(uuid_val_url, "Dictionary Value"),
            },
        ),
        base._make_action(
            "is.workflow.actions.setvariable",
            {
                "UUID": uuid_set_resp_loop_opt,
                "WFInput": base._action_output_attachment(uuid_loop_opt_dl, "Contents of URL"),
                "WFVariableName": "resp",
            },
        ),
        # Close nested control-flow blocks
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_img_if,
                "UUID": uuid_endif_choice_img,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_END,
            },
        ),
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_txt_if,
                "UUID": uuid_endif_choice_txt,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_END,
            },
        ),
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_wait_if,
                "UUID": uuid_endif_choice_wait,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_END,
            },
        ),
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_web_if,
                "UUID": uuid_endif_choice_web,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_END,
            },
        ),
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_choice_close_if,
                "UUID": uuid_endif_choice_close,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_END,
            },
        ),
        base._make_action(
            "is.workflow.actions.repeat.count",
            {
                "GroupingIdentifier": group_chat_repeat,
                "UUID": uuid_end_repeat,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_END,
            },
        ),
        base._make_action(
            "is.workflow.actions.conditional",
            {
                "GroupingIdentifier": group_config_if,
                "UUID": uuid_endif_config,
                "WFControlFlowMode": base.WF_CONTROL_FLOW_END,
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
            "WFWorkflowIconGlyphNumber": 59784,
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


def generate_screenshot_shortcut_bytes() -> bytes:
    """Serialize the screenshot workflow dictionary as a binary Apple plist."""
    return plistlib.dumps(build_screenshot_shortcut_plist(), fmt=plistlib.FMT_BINARY)


def write_screenshot_shortcut(output_path: str | Path) -> Path:
    """Write the binary plist .shortcut file to output_path and verify with plistlib.loads."""
    raw = generate_screenshot_shortcut_bytes()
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
        description="Generate unsigned Apple Shortcuts binary plist for '截屏发给 Collie'."
    )
    parser.add_argument(
        "-o",
        "--output",
        default="collie-screenshot-unsigned.shortcut",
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

    unsigned_path = write_screenshot_shortcut(args.output)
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

#!/usr/bin/env python3
"""Zero-dependency generator for the unsigned Apple Shortcuts workflow plist
("同步健康给 Collie" / collie-health-unsigned.shortcut).

Generates a standard binary plist (.shortcut) with zero hardcoded tokens or URLs,
sharing the exact same iCloud config file (`Shortcuts/collie-shortcuts-config.json`)
as "发给 Collie", and posting directly to `config_dict['url']` (`/api/send`)
with `action="health"` to avoid dynamic-URL permission prompts in iOS background
Personal Automations.

Sign on macOS via:
    shortcuts sign --mode anyone \
        -i collie-health-unsigned.shortcut \
        -o static/collie-health.shortcut
"""

from __future__ import annotations

import argparse
import base64
from dataclasses import dataclass
import hashlib
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
from typing import Any
import uuid

SHORTCUT_NAME = "同步健康给 Collie"
CONFIG_FILENAME = "collie-shortcuts-config.json"
CONFIG_MARKER = "collie_shortcuts_v1"

ALERT_CONFIG_SAVED = "Collie 配置已保存 ✓，已自动清空剪贴板，再次运行即可同步健康数据"
ALERT_CONFIG_MISSING = "请先在 Collie 插件页点『一键复制配置』后再运行本快捷指令"
ALERT_REQUEST_FAILED = "请求失败：可能 Token 无效或已过期，请在 Collie 侧边栏重新复制配置"

_UUID_NAMESPACE = uuid.UUID("3a91c4e8-7b22-4f10-9c35-8d6e1f2a4b90")

# WFCondition integer codes in Apple Shortcuts.
WF_CONDITION_CONTAINS = 99
WF_CONDITION_DOES_NOT_HAVE_ANY_VALUE = 101

# WFControlFlowMode integer codes.
WF_CONTROL_FLOW_START = 0
WF_CONTROL_FLOW_OTHERWISE = 1
WF_CONTROL_FLOW_END = 2

# Filter template operator & NSCalendarUnit codes.
WF_FILTER_OP_IS = 4
WF_FILTER_OP_IN_LAST = 1001
WF_FILTER_OP_IS_TODAY = 1002
NS_CALENDAR_UNIT_DAY = 16


@dataclass(frozen=True)
class HealthQuerySpec:
    field_key: str
    sample_type: str
    unit: str | None = None
    group_by: str | None = None
    lookback_days: int = 1  # `Start Date is in the last N day(s)` (Operator 1001)
    limit: int | None = None
    sort_order: str = "Latest First"
    property_name: str = "Value"
    extra_fields: tuple[tuple[str, str], ...] = ()


# 20 comprehensive Apple Health metrics supported by iOS Shortcuts `Find Health Samples`
# using exact official Apple ActionKit `WFHealthKitReadableSampleTypeToSampleTypeIdentifierDictionary` names.
#
# Critical WorkflowKit invariants (verified on real iOS HealthKit data):
# 1. iOS `WFHKSampleContentItem` (`Find Health Samples`) does NOT reliably bind dynamic ActionOutput
#    attachments inside `Operator 1003` (`is between`). Instead, ALL 20 queries use battle-tested
#    `Start Date is in the last N day(s)` (Operator 1001) and export `Start Date` alongside each
#    metric (`<field_key>_dates`, like `sleep_starts`) so the backend strictly filters to yesterday's
#    calendar date (`window="yesterday"`) without ever double-counting today.
# 2. `WFContentItemLimitNumber` limits RAW samples BEFORE `WFHKSampleFilteringGroupBy`!
#    Therefore cumulative `Group by = Day` metrics MUST NOT set `limit`.
# 3. `WFHKSampleFilteringGroupBy` SUMS samples even for discrete metrics like Heart Rate.
#    Therefore ALL discrete vitals/body metrics MUST omit `group_by` and use raw samples with `limit`.
# 4. High-frequency vitals (Heart Rate, HRV, SpO2, Respiratory Rate) sort `Oldest First` with
#    generous limits so today's samples never crowd out yesterday's samples in the `last 1 day` window.
# 5. Category sample `Sleep` uses `lookback_days=1` and exports Duration + Value + Start Date + End Date
#    so the backend clusters & selects the latest primary night.
HEALTH_QUERY_SPECS: tuple[HealthQuerySpec, ...] = (
    # Activity & Exercise (cumulative: last 1 day, Group by Day, NO raw sample limit; export Start Date)
    HealthQuerySpec("steps", "Steps", unit="count", group_by="Day", lookback_days=1, limit=None, extra_fields=(("steps_dates", "Start Date"),)),
    HealthQuerySpec("distance_km", "Walking + Running Distance", unit="km", group_by="Day", lookback_days=1, limit=None, extra_fields=(("distance_km_dates", "Start Date"),)),
    HealthQuerySpec("flights_climbed", "Flights Climbed", unit="count", group_by="Day", lookback_days=1, limit=None, extra_fields=(("flights_climbed_dates", "Start Date"),)),
    HealthQuerySpec("active_energy_kcal", "Active Calories", unit="kcal", group_by="Day", lookback_days=1, limit=None, extra_fields=(("active_energy_kcal_dates", "Start Date"),)),
    HealthQuerySpec("resting_energy_kcal", "Resting Calories", unit="kcal", group_by="Day", lookback_days=1, limit=None, extra_fields=(("resting_energy_kcal_dates", "Start Date"),)),
    HealthQuerySpec("exercise_minutes", "Exercise Time", unit="min", group_by="Day", lookback_days=1, limit=None, extra_fields=(("exercise_minutes_dates", "Start Date"),)),
    HealthQuerySpec("stand_minutes", "Stand Time", unit="min", group_by="Day", lookback_days=1, limit=None, extra_fields=(("stand_minutes_dates", "Start Date"),)),
    # Sleep (Category sample: starts last night -> lookback_days=1; backend clusters latest primary sleep session)
    HealthQuerySpec(
        "sleep_durations",
        "Sleep",
        unit=None,
        group_by=None,
        lookback_days=1,
        limit=100,
        property_name="Duration",
        extra_fields=(
            ("sleep_stages", "Value"),
            ("sleep_starts", "Start Date"),
            ("sleep_ends", "End Date"),
        ),
    ),
    # Cardio & Respiratory (discrete vitals: NO Group by; high-freq vitals sort Oldest First so today never crowds out yesterday)
    HealthQuerySpec("heart_rate_bpm", "Heart Rate", unit="count/min", group_by=None, lookback_days=1, limit=400, sort_order="Oldest First", extra_fields=(("heart_rate_bpm_dates", "Start Date"),)),
    HealthQuerySpec("resting_heart_rate_bpm", "Resting Heart Rate", unit="count/min", group_by=None, lookback_days=1, limit=5, extra_fields=(("resting_heart_rate_bpm_dates", "Start Date"),)),
    HealthQuerySpec("walking_heart_rate_bpm", "Walking Heart Rate Average", unit="count/min", group_by=None, lookback_days=1, limit=5, extra_fields=(("walking_heart_rate_bpm_dates", "Start Date"),)),
    HealthQuerySpec("hrv_ms", "Heart Rate Variability", unit="ms", group_by=None, lookback_days=1, limit=60, sort_order="Oldest First", extra_fields=(("hrv_ms_dates", "Start Date"),)),
    HealthQuerySpec("blood_oxygen_pct", "Oxygen Saturation", unit="%", group_by=None, lookback_days=1, limit=60, sort_order="Oldest First", extra_fields=(("blood_oxygen_pct_dates", "Start Date"),)),
    HealthQuerySpec("respiratory_rate", "Respiratory Rate", unit="count/min", group_by=None, lookback_days=1, limit=60, sort_order="Oldest First", extra_fields=(("respiratory_rate_dates", "Start Date"),)),
    # Body Measurements (last 7 days; backend picks latest reading <= yesterday)
    HealthQuerySpec("weight_kg", "Weight", unit="kg", group_by=None, lookback_days=7, limit=10, extra_fields=(("weight_kg_dates", "Start Date"),)),
    HealthQuerySpec("body_fat_pct", "Body Fat Percentage", unit="%", group_by=None, lookback_days=7, limit=10, extra_fields=(("body_fat_pct_dates", "Start Date"),)),
    HealthQuerySpec("bmi", "Body Mass Index", unit="count", group_by=None, lookback_days=7, limit=10, extra_fields=(("bmi_dates", "Start Date"),)),
    # Other (Mindful Session is a Category sample: extract Duration + Start Date)
    HealthQuerySpec(
        "mindful_durations",
        "Mindful Session",
        unit=None,
        group_by=None,
        lookback_days=1,
        limit=40,
        property_name="Duration",
        extra_fields=(("mindful_durations_dates", "Start Date"),),
    ),
    HealthQuerySpec("water_ml", "Water", unit="mL", group_by="Day", lookback_days=1, limit=None, extra_fields=(("water_ml_dates", "Start Date"),)),
    HealthQuerySpec("dietary_energy_kcal", "Dietary Calories", unit="kcal", group_by="Day", lookback_days=1, limit=None, extra_fields=(("dietary_energy_kcal_dates", "Start Date"),)),
)


def _stable_uuid(label: str) -> str:
    return str(uuid.uuid5(_UUID_NAMESPACE, f"collie-health-shortcut:v1:{label}")).upper()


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


def _action_token_string(
    output_uuid: str,
    output_name: str,
    *,
    property_name: str | None = None,
) -> dict[str, Any]:
    attachment: dict[str, Any] = {
        "OutputName": output_name,
        "OutputUUID": output_uuid,
        "Type": "ActionOutput",
    }
    if property_name:
        attachment["Aggrandizements"] = [
            {
                "PropertyName": property_name,
                "Type": "WFPropertyVariableAggrandizement",
            }
        ]
    return {
        "Value": {
            "attachmentsByRange": {
                "{0, 1}": attachment,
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


def _dict_text_item(
    key: str,
    value_uuid: str,
    value_output_name: str,
    *,
    property_name: str | None = None,
) -> dict[str, Any]:
    return {
        "WFItemType": 0,
        "WFKey": _literal_token_string(key),
        "WFValue": _action_token_string(value_uuid, value_output_name, property_name=property_name),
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


def _make_find_health_action(action_uuid: str, spec: HealthQuerySpec) -> dict[str, Any]:
    date_template: dict[str, Any] = {
        "Bounded": True,
        "Operator": WF_FILTER_OP_IN_LAST,
        "Property": "Start Date",
        "Removable": True,
        "Values": {
            "Number": str(spec.lookback_days),
            "Unit": NS_CALENDAR_UNIT_DAY,
        },
    }

    params: dict[str, Any] = {
        "UUID": action_uuid,
        "WFContentItemFilter": {
            "Value": {
                "WFActionParameterFilterPrefix": 1,
                "WFActionParameterFilterTemplates": [
                    {
                        "Operator": WF_FILTER_OP_IS,
                        "Property": "Type",
                        "Removable": False,
                        "Values": {
                            "Enumeration": {
                                "Value": spec.sample_type,
                                "WFSerializationType": "WFStringSubstitutableState",
                            }
                        },
                    },
                    date_template,
                ],
                "WFContentPredicateBoundedDate": False,
            },
            "WFSerializationType": "WFContentPredicateTableTemplate",
        },
        "WFContentItemSortOrder": spec.sort_order,
        "WFContentItemSortProperty": "Start Date",
    }
    if spec.limit is not None:
        params["WFContentItemLimitEnabled"] = True
        params["WFContentItemLimitNumber"] = spec.limit
    if spec.group_by:
        params["WFHKSampleFilteringGroupBy"] = spec.group_by
        params["WFHKSampleFilteringFillMissing"] = False
    if spec.unit:
        params["WFHKSampleFilteringUnit"] = spec.unit
    return _make_action("is.workflow.actions.filter.health.quantity", params)


def build_health_shortcut_plist() -> dict[str, Any]:
    """Build the Apple Shortcuts workflow dictionary for '同步健康给 Collie'."""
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
    uuid_val_auth = _stable_uuid("action:val_authorization")
    uuid_val_token = _stable_uuid("action:val_shortcuts_token")
    uuid_post_health = _stable_uuid("action:post_health")
    uuid_resp_dict = _stable_uuid("action:resp_dict")
    uuid_val_reply = _stable_uuid("action:val_display_reply")
    uuid_notify_error = _stable_uuid("action:notify_error")
    uuid_notify = _stable_uuid("action:notify")
    uuid_endif_reply_empty = _stable_uuid("action:endif_reply_empty")
    uuid_endif_config = _stable_uuid("action:endif_config")
    uuid_endif_clipboard = _stable_uuid("action:endif_clipboard")

    group_clipboard_if = _stable_uuid("group:clipboard_if")
    group_config_if = _stable_uuid("group:config_if")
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
            "is.workflow.actions.alert",
            {
                "UUID": uuid_alert_missing,
                "WFAlertActionCancelButtonShown": False,
                "WFAlertActionMessage": ALERT_CONFIG_MISSING,
                "WFAlertActionTitle": SHORTCUT_NAME,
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
    ]

    # Query all 20 Apple Health metrics and build JSON payload items
    json_items: list[dict[str, Any]] = [
        _dict_literal_text_item("action", "health"),
        _dict_literal_text_item("source", "ios_shortcuts"),
        _dict_literal_text_item("window", "yesterday"),
        _dict_literal_text_item("send_briefing", "true"),
    ]

    for spec in HEALTH_QUERY_SPECS:
        q_uuid = _stable_uuid(f"health:{spec.field_key}")
        actions.append(_make_find_health_action(q_uuid, spec))
        json_items.append(
            _dict_text_item(
                spec.field_key,
                q_uuid,
                "Health Samples",
                property_name=spec.property_name,
            )
        )
        for extra_key, extra_prop in spec.extra_fields:
            json_items.append(
                _dict_text_item(
                    extra_key,
                    q_uuid,
                    "Health Samples",
                    property_name=extra_prop,
                )
            )

    # POST JSON directly to config_dict['url'] (/api/send) with action="health"
    actions.extend(
        [
            _make_action(
                "is.workflow.actions.downloadurl",
                {
                    "ShowHeaders": True,
                    "UUID": uuid_post_health,
                    "WFHTTPBodyType": "JSON",
                    "WFHTTPHeaders": _dict_field_value(
                        [
                            _dict_text_item("Authorization", uuid_val_auth, "Dictionary Value"),
                            _dict_text_item("X-Shortcuts-Token", uuid_val_token, "Dictionary Value"),
                        ]
                    ),
                    "WFHTTPMethod": "POST",
                    "WFJSONValues": _dict_field_value(json_items),
                    "WFURL": _action_token_string(uuid_val_url, "Dictionary Value"),
                },
            ),
            _make_action(
                "is.workflow.actions.detect.dictionary",
                {
                    "UUID": uuid_resp_dict,
                    "WFInput": _action_output_attachment(uuid_post_health, "Contents of URL"),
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
            # Explicit error notification when display_reply is missing (e.g. HTTP 401/non-JSON)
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
                "is.workflow.actions.notification",
                {
                    "UUID": uuid_notify_error,
                    "WFNotificationActionBody": ALERT_REQUEST_FAILED,
                    "WFNotificationActionSound": True,
                    "WFNotificationActionTitle": SHORTCUT_NAME,
                },
            ),
            _make_action(
                "is.workflow.actions.conditional",
                {
                    "GroupingIdentifier": group_reply_empty_if,
                    "WFControlFlowMode": WF_CONTROL_FLOW_OTHERWISE,
                },
            ),
            # Non-blocking notification so background Personal Automations complete cleanly
            _make_action(
                "is.workflow.actions.notification",
                {
                    "UUID": uuid_notify,
                    "WFNotificationActionBody": _action_token_string(uuid_val_reply, "Dictionary Value"),
                    "WFNotificationActionSound": False,
                    "WFNotificationActionTitle": SHORTCUT_NAME,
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
    )

    return {
        "WFQuickActionSurfaces": [],
        "WFWorkflowActions": actions,
        "WFWorkflowClientVersion": "1146.16",
        "WFWorkflowHasOutputFallback": False,
        "WFWorkflowHasShortcutInputVariables": False,
        "WFWorkflowIcon": {
            "WFWorkflowIconGlyphNumber": 59757,
            "WFWorkflowIconImageData": b"",
            "WFWorkflowIconStartColor": 4251333119,
        },
        "WFWorkflowImportQuestions": [],
        "WFWorkflowInputContentItemClasses": [],
        "WFWorkflowMinimumClientVersion": 900,
        "WFWorkflowMinimumClientVersionString": "900",
        "WFWorkflowOutputContentItemClasses": [],
        "WFWorkflowTypes": ["NCWidget", "WatchKit"],
    }


def generate_health_shortcut_bytes() -> bytes:
    """Serialize the health workflow dictionary as a binary Apple plist."""
    return plistlib.dumps(build_health_shortcut_plist(), fmt=plistlib.FMT_BINARY)


def write_health_shortcut(output_path: str | Path) -> Path:
    """Write the binary plist .shortcut file to output_path and verify with plistlib.loads."""
    raw = generate_health_shortcut_bytes()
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
        description="Generate unsigned Apple Shortcuts binary plist for '同步健康给 Collie'."
    )
    parser.add_argument(
        "-o",
        "--output",
        default="collie-health-unsigned.shortcut",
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

    unsigned_path = write_health_shortcut(args.output)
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

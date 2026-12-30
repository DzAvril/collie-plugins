"""Strict binary plist structure tests for scripts/generate_health_shortcut.py."""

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

from scripts import generate_health_shortcut as hgen
from scripts import generate_shortcut as sgen

UUID_RE = re.compile(r"^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$")

ALLOWED_HEALTH_ACTION_IDENTIFIERS = {
    "is.workflow.actions.alert",
    "is.workflow.actions.conditional",
    "is.workflow.actions.detect.dictionary",
    "is.workflow.actions.documentpicker.open",
    "is.workflow.actions.documentpicker.save",
    "is.workflow.actions.downloadurl",
    "is.workflow.actions.exit",
    "is.workflow.actions.filter.health.quantity",
    "is.workflow.actions.getclipboard",
    "is.workflow.actions.gettext",
    "is.workflow.actions.getvalueforkey",
    "is.workflow.actions.notification",
    "is.workflow.actions.setclipboard",
    "is.workflow.actions.setitemname",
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


class GenerateHealthShortcutTests(unittest.TestCase):
    def test_binary_plist_reproducible_and_metadata_valid(self) -> None:
        raw1 = hgen.generate_health_shortcut_bytes()
        raw2 = hgen.generate_health_shortcut_bytes()
        self.assertEqual(raw1, raw2)
        self.assertTrue(raw1.startswith(b"bplist00"))

        parsed = plistlib.loads(raw1)
        self.assertEqual(parsed["WFWorkflowClientVersion"], "1146.16")
        self.assertEqual(parsed["WFWorkflowMinimumClientVersion"], 900)
        self.assertEqual(parsed["WFWorkflowMinimumClientVersionString"], "900")
        self.assertEqual(parsed["WFWorkflowIcon"]["WFWorkflowIconImageData"], b"")
        self.assertFalse(parsed["WFWorkflowHasShortcutInputVariables"])

    def test_shares_config_filename_and_marker_with_send_shortcut(self) -> None:
        self.assertEqual(hgen.CONFIG_FILENAME, sgen.CONFIG_FILENAME)
        self.assertEqual(hgen.CONFIG_MARKER, sgen.CONFIG_MARKER)

    def test_actions_uuids_references_and_control_flow_valid(self) -> None:
        parsed = plistlib.loads(hgen.generate_health_shortcut_bytes())
        actions = parsed["WFWorkflowActions"]

        seen_uuids: set[str] = set()
        cf_stack: list[tuple[str, int]] = []

        for idx, action in enumerate(actions):
            ident = action.get("WFWorkflowActionIdentifier")
            params = action.get("WFWorkflowActionParameters")
            self.assertIn(ident, ALLOWED_HEALTH_ACTION_IDENTIFIERS, f"Action #{idx} unexpected: {ident}")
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

    def test_covers_all_20_health_metrics_and_posts_to_config_url_with_action_health(self) -> None:
        parsed = plistlib.loads(hgen.generate_health_shortcut_bytes())
        actions = parsed["WFWorkflowActions"]

        # No adjustdate/format.date actions (iOS HealthKit Operator 1003 fails on ActionOutput attachments)
        self.assertEqual([a for a in actions if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.adjustdate"], [])
        self.assertEqual([a for a in actions if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.format.date"], [])

        health_actions = [a for a in actions if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.filter.health.quantity"]
        self.assertEqual(len(health_actions), 20)

        sample_types = set()
        discrete_vitals = {
            "Heart Rate",
            "Resting Heart Rate",
            "Walking Heart Rate Average",
            "Heart Rate Variability",
            "Oxygen Saturation",
            "Respiratory Rate",
        }
        oldest_first_vitals = {
            "Heart Rate",
            "Heart Rate Variability",
            "Oxygen Saturation",
            "Respiratory Rate",
        }
        body_types = {"Weight", "Body Fat Percentage", "Body Mass Index"}
        for act in health_actions:
            p = act["WFWorkflowActionParameters"]
            templates = p["WFContentItemFilter"]["Value"]["WFActionParameterFilterTemplates"]
            self.assertEqual(len(templates), 2)
            self.assertEqual(templates[0]["Property"], "Type")
            stype = templates[0]["Values"]["Enumeration"]["Value"]
            sample_types.add(stype)
            self.assertEqual(templates[1]["Property"], "Start Date")

            # ALL 20 metrics use verified Operator 1001 (`last N day(s)`, Unit=16)
            self.assertEqual(templates[1]["Operator"], 1001)
            expected_days = "7" if stype in body_types else "1"
            self.assertEqual(templates[1]["Values"], {"Number": expected_days, "Unit": 16})

            if stype in oldest_first_vitals:
                self.assertEqual(p["WFContentItemSortOrder"], "Oldest First")
            else:
                self.assertEqual(p["WFContentItemSortOrder"], "Latest First")

            if p.get("WFHKSampleFilteringGroupBy"):
                self.assertNotIn("WFContentItemLimitEnabled", p)
                self.assertNotIn("WFContentItemLimitNumber", p)
            else:
                self.assertTrue(p["WFContentItemLimitEnabled"])
                self.assertGreaterEqual(p["WFContentItemLimitNumber"], 1)
                if stype == "Heart Rate":
                    self.assertGreaterEqual(p["WFContentItemLimitNumber"], 400)

            # Discrete vitals MUST NOT use GroupBy (prevents iOS Shortcuts summing Heart Rate into 558 bpm!)
            if stype in discrete_vitals:
                self.assertNotIn("WFHKSampleFilteringGroupBy", p)

        official_sample_types = {
            "Steps",
            "Walking + Running Distance",
            "Flights Climbed",
            "Active Calories",
            "Resting Calories",
            "Exercise Time",
            "Stand Time",
            "Sleep",
            "Heart Rate",
            "Resting Heart Rate",
            "Walking Heart Rate Average",
            "Heart Rate Variability",
            "Oxygen Saturation",
            "Respiratory Rate",
            "Weight",
            "Body Fat Percentage",
            "Body Mass Index",
            "Mindful Session",
            "Water",
            "Dietary Calories",
        }
        forbidden_non_official_types = {
            "Active Energy",
            "Resting Energy",
            "Exercise Minutes",
            "Stand Minutes",
            "Blood Oxygen",
            "Mindful Minutes",
            "Dietary Energy",
        }

        spec_types = {spec.sample_type for spec in hgen.HEALTH_QUERY_SPECS}
        self.assertEqual(spec_types, official_sample_types)
        self.assertTrue(spec_types.isdisjoint(forbidden_non_official_types))
        self.assertEqual(sample_types, official_sample_types)
        self.assertTrue(sample_types.isdisjoint(forbidden_non_official_types))

        # Category samples (Sleep & Mindful Session) must omit Unit / GroupBy parameters and read Duration
        category_types = {"Sleep", "Mindful Session"}
        for act in health_actions:
            p = act["WFWorkflowActionParameters"]
            stype = p["WFContentItemFilter"]["Value"]["WFActionParameterFilterTemplates"][0]["Values"]["Enumeration"]["Value"]
            if stype in category_types:
                self.assertNotIn("WFHKSampleFilteringUnit", p)
                self.assertNotIn("WFHKSampleFilteringGroupBy", p)
                self.assertNotIn("WFHKSampleFilteringFillMissing", p)
                self.assertNotIn("WFHKQuantityUnit", p)
                self.assertNotIn("WFHKGroupingOption", p)

        for spec in hgen.HEALTH_QUERY_SPECS:
            if spec.sample_type in category_types:
                self.assertIsNone(spec.unit)
                self.assertIsNone(spec.group_by)
                self.assertEqual(spec.property_name, "Duration")

        # Verify POST action uses config_dict['url'] directly with action="health"
        dl_actions = [a for a in actions if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.downloadurl"]
        self.assertEqual(len(dl_actions), 1)
        dl_params = dl_actions[0]["WFWorkflowActionParameters"]
        self.assertEqual(dl_params["WFHTTPMethod"], "POST")
        self.assertEqual(dl_params["WFHTTPBodyType"], "JSON")
        json_items = dl_params["WFJSONValues"]["Value"]["WFDictionaryFieldValueItems"]
        keys = {item["WFKey"]["Value"]["string"]: item for item in json_items}
        self.assertEqual(keys["action"]["WFValue"]["Value"]["string"], "health")
        self.assertEqual(keys["window"]["WFValue"]["Value"]["string"], "yesterday")
        self.assertEqual(keys["send_briefing"]["WFValue"]["Value"]["string"], "true")
        self.assertIn("steps_dates", keys)
        self.assertIn("heart_rate_bpm_dates", keys)
        self.assertIn("weight_kg_dates", keys)
        self.assertIn("mindful_durations_dates", keys)
        self.assertIn("sleep_durations", keys)
        self.assertIn("sleep_stages", keys)
        self.assertIn("sleep_starts", keys)
        self.assertIn("sleep_ends", keys)
        self.assertIn("mindful_durations", keys)
        self.assertIn("steps", keys)
        self.assertIn("weight_kg", keys)

        # Verify mindful_durations attachment extracts Duration (not Quantity Value)
        mindful_att = keys["mindful_durations"]["WFValue"]["Value"]["attachmentsByRange"]["{0, 1}"]
        self.assertEqual(mindful_att["Aggrandizements"][0]["PropertyName"], "Duration")

        # Verify error notification fallback exists when display_reply is missing (e.g. HTTP 401)
        notifs = [
            a["WFWorkflowActionParameters"]
            for a in actions
            if a["WFWorkflowActionIdentifier"] == "is.workflow.actions.notification"
        ]
        self.assertEqual(len(notifs), 2)
        self.assertTrue(any(n.get("WFNotificationActionBody") == hgen.ALERT_REQUEST_FAILED and n.get("WFNotificationActionSound") is True for n in notifs))

        # Verify zero hardcoded tokens or URLs
        all_strings = _walk_strings(parsed)
        for s in all_strings:
            self.assertNotIn("http://", s)
            self.assertNotIn("https://", s)
            self.assertNotIn("Bearer ", s)

    def test_write_health_shortcut_cli_output(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "test-health.shortcut"
            written = hgen.write_health_shortcut(out)
            self.assertTrue(written.is_file())
            parsed = plistlib.loads(written.read_bytes())
            self.assertIn("WFWorkflowActions", parsed)


if __name__ == "__main__":
    unittest.main()

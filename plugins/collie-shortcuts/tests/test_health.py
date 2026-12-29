"""Unit and HTTP integration tests for Apple Health sync, storage, trends, and daily briefing."""

from __future__ import annotations

import http.client
import json
from pathlib import Path
import secrets
import tempfile
import threading
import unittest
from urllib.parse import urlencode

import health as health_mod
from server import ShortcutsHTTPServer
import service


class FakeHubClient:
    def __init__(self) -> None:
        self.healthy = True
        self.sent: list[dict] = []
        self.replies: list[dict] = []

    def check_health(self) -> bool:
        return self.healthy

    def send_message(self, text: str, *, topic: str = "", **kwargs) -> dict:
        self.sent.append({"text": text, "topic": topic, **kwargs})
        return {"entry_id": "e200", "client_msg_id": "msg_1", "raw": {"ok": True}}

    def post_reply(
        self,
        text: str,
        *,
        topic: str = "",
        thread: str = "chat:main",
        source_label: str = "Apple 健康",
    ) -> dict:
        self.replies.append(
            {
                "text": text,
                "topic": topic,
                "thread": thread,
                "source_label": source_label,
            }
        )
        return {"entry_id": f"e{300 + len(self.replies)}", "raw": {"ok": True}}


class HealthModuleTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.collie_dir = Path(self._tmp.name)
        service.initialize(self.collie_dir)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_parse_robust_formats_and_unit_normalization(self) -> None:
        payload = {
            "date": "2026-12-28",
            "steps": "4,200 步\n4,342",
            "distance_km": "1500 m\n2.5 km",
            "flights_climbed": "3\n5",
            "active_energy_kcal": "418.4 kJ\n320 kcal",
            "resting_energy_kcal": "1580",
            "exercise_minutes": "25 分钟\n15 min",
            "stand_minutes": "48",
            "sleep_durations": "01:30:00\n02:00:00\n04:00:00\n00:15:00\n00:20:00",
            "sleep_stages": "Deep\nREM\nCore\nAwake\nIn Bed",
            "heart_rate_bpm": "72\n60\n108\n80",
            "resting_heart_rate_bpm": "58\n60",
            "walking_heart_rate_bpm": "96 bpm",
            "hrv_ms": "52 ms\n48 ms",
            "blood_oxygen_pct": "0.98\n0.99",
            "respiratory_rate": "14.5\n15.5",
            "weight_kg": "137 斤",
            "body_fat_pct": "0.215",
            "bmi": "22.4",
            "mindful_durations": "600\n05:00",
            "water_ml": "1.2 L\n500 mL",
            "dietary_energy_kcal": "",
        }
        parsed = health_mod.parse_health_payload(payload)
        m = parsed["metrics"]
        d = parsed["details"]

        self.assertEqual(parsed["date"], "2026-12-28")
        self.assertEqual(m["steps"], 8542)
        self.assertAlmostEqual(m["distance_km"], 4.0, places=2)
        self.assertEqual(m["flights_climbed"], 8)
        self.assertEqual(m["active_energy_kcal"], 420)
        self.assertEqual(m["resting_energy_kcal"], 1580)
        self.assertEqual(m["exercise_minutes"], 40)
        self.assertEqual(m["stand_minutes"], 48)
        # Sleep: Deep 1.5h + REM 2.0h + Core 4.0h = 7.5h (Awake & In Bed excluded)
        self.assertAlmostEqual(m["sleep_hours"], 7.5, places=2)
        self.assertEqual(d["sleep_stages_hours"], {"deep": 1.5, "rem": 2.0, "core": 4.0})
        # Heart rate stats
        self.assertEqual(m["heart_rate_bpm"], 80)
        self.assertEqual(d["heart_rate_bpm"]["min"], 60)
        self.assertEqual(d["heart_rate_bpm"]["max"], 108)
        self.assertEqual(d["heart_rate_bpm"]["latest"], 72)
        self.assertEqual(m["resting_heart_rate_bpm"], 59)
        self.assertEqual(m["walking_heart_rate_bpm"], 96)
        self.assertEqual(m["hrv_ms"], 50)
        self.assertAlmostEqual(m["blood_oxygen_pct"], 98.5, places=1)
        self.assertAlmostEqual(m["respiratory_rate"], 15.0, places=1)
        # 137 斤 = 68.5 kg; 0.215 -> 21.5%
        self.assertAlmostEqual(m["weight_kg"], 68.5, places=1)
        self.assertAlmostEqual(m["body_fat_pct"], 21.5, places=1)
        self.assertAlmostEqual(m["bmi"], 22.4, places=1)
        # 600s (10 min) + 05:00 (5 min) = 15 min
        self.assertEqual(m["mindful_minutes"], 15)
        self.assertEqual(m["water_ml"], 1700)
        # Empty field omitted
        self.assertNotIn("dietary_energy_kcal", m)

    def test_sleep_interval_union_chinese_rem_and_heart_rate_sanity(self) -> None:
        # Overlapping multi-source sleep: Apple Watch (Deep + Core + 快速动眼睡眠)
        # + overlapping iPhone/3rd-party track (睡眠 + 卧床时间) for the exact same night.
        payload = {
            "date": "2026-12-28",
            "sleep_starts": "\n".join(
                [
                    "2026年12月27日 23:00",
                    "2026年12月28日 00:00",
                    "2026年12月28日 01:30",
                    "2026年12月28日 03:00",
                    "2026年12月28日 06:00",
                    "2026年12月27日 23:00",  # overlapping unspecified asleep track
                    "2026年12月27日 22:45",  # overlapping in-bed track
                ]
            ),
            "sleep_ends": "\n".join(
                [
                    "2026年12月28日 00:00",
                    "2026年12月28日 01:30",
                    "2026年12月28日 03:00",
                    "2026年12月28日 06:00",
                    "2026年12月28日 07:00",
                    "2026年12月28日 07:00",
                    "2026年12月28日 07:15",
                ]
            ),
            "sleep_durations": "3600\n5400\n5400\n10800\n3600\n28800\n30600",
            "sleep_stages": "核心睡眠\n深度睡眠\n快速动眼睡眠\n核心睡眠\n清醒\n睡眠\n卧床时间",
            # Heart rate with corrupted summed values (459, 1016) alongside real readings
            "heart_rate_bpm": "68\n72\n58\n1016\n459",
        }
        parsed = health_mod.parse_health_payload(payload)
        m = parsed["metrics"]
        d = parsed["details"]

        # Exact interval union from 23:00 to 07:00 = 8.0h (not 16h or 21.19h!)
        self.assertAlmostEqual(m["sleep_hours"], 8.0, places=2)
        self.assertEqual(d["sleep_stages_hours"], {"deep": 1.5, "rem": 1.5, "core": 4.0})
        # Corrupted summed HR values (>240) filtered out, keeping [68, 72, 58] -> avg 66
        self.assertEqual(m["heart_rate_bpm"], 66)
        self.assertEqual(d["heart_rate_bpm"]["min"], 58)
        self.assertEqual(d["heart_rate_bpm"]["max"], 72)
        self.assertEqual(d["heart_rate_bpm"]["samples"], 3)

        # Fallback without timestamps: detailed stages + overlapping unspecified `睡眠` must not double-count
        fallback_parsed = health_mod.parse_health_payload(
            {
                "date": "2026-12-28",
                "sleep_durations": "3816\n31644\n5400\n40824",
                "sleep_stages": "深度睡眠\n核心睡眠\n快速动眼睡眠\n睡眠",
            }
        )
        # 1.06 + 8.79 + 1.50 = 11.35h (unspecified 11.34h NOT added on top)
        self.assertAlmostEqual(fallback_parsed["metrics"]["sleep_hours"], 11.35, places=2)
        self.assertIn("rem", fallback_parsed["details"]["sleep_stages_hours"])

    def test_sleep_primary_session_clustering_excludes_previous_night_and_short_nap(self) -> None:
        # Modeled on the 2026-12-28 14:14 real bug where `Start Date is in the last 1 day`
        # returned TWO nights (~14.5h total) plus an optional short afternoon nap.
        payload = {
            "date": "2026-12-28",
            "sleep_starts": "\n".join(
                [
                    # Night 1 (yesterday morning, ~7.0h): 2026-12-27 00:00 -> 07:00
                    "2026年12月27日 00:00",
                    "2026年12月27日 00:30",
                    "2026年12月27日 02:00",
                    # Night 2 (last night, ~7.5h): 2026-12-27 23:30 -> 2026-12-28 07:00
                    "2026年12月27日 23:30",
                    "2026年12月28日 00:06",
                    "2026年12月28日 01:42",
                    # Short afternoon nap today (30 min): 2026-12-28 13:00 -> 13:30
                    "2026年12月28日 13:00",
                ]
            ),
            "sleep_ends": "\n".join(
                [
                    "2026年12月27日 00:30",
                    "2026年12月27日 02:00",
                    "2026年12月27日 07:00",
                    "2026年12月28日 00:06",
                    "2026年12月28日 01:42",
                    "2026年12月28日 07:00",
                    "2026年12月28日 13:30",
                ]
            ),
            "sleep_stages": "\n".join(
                [
                    "深度睡眠",
                    "快速动眼睡眠",
                    "核心睡眠",
                    "深度睡眠",
                    "快速动眼睡眠",
                    "核心睡眠",
                    "睡眠",
                ]
            ),
        }
        parsed = health_mod.parse_health_payload(payload)
        # Must select ONLY Night 2 (7.5h: deep 0.6h / rem 1.6h / core 5.3h),
        # dropping Night 1 (7.0h) and NOT replacing Night 2 with the 0.5h nap!
        self.assertAlmostEqual(parsed["metrics"]["sleep_hours"], 7.5, places=2)
        self.assertEqual(parsed["details"]["sleep_stages_hours"], {"deep": 0.6, "rem": 1.6, "core": 5.3})

    def test_health_alerts_trigger_and_silence_boundaries(self) -> None:
        # 1. All normal -> zero alerts & no "今日关注" section
        normal_rec = {
            "date": "2026-12-28",
            "metrics": {
                "sleep_hours": 7.5,
                "resting_heart_rate_bpm": 62,
                "hrv_ms": 48,
                "blood_oxygen_pct": 98.0,
                "steps": 5200,
            },
            "details": {},
        }
        alerts_none = health_mod.detect_health_alerts(self.collie_dir, normal_rec, {}, now_hour=20)
        self.assertEqual(alerts_none, [])
        md_none, _ = health_mod.format_daily_briefing(normal_rec, {}, alerts=alerts_none)
        self.assertNotIn("今日关注", md_none)

        # 2. No baseline fallback: sleep < 6.0, RHR > 80, HRV < 25, SpO2 < 95, steps < 3000 after 18:00
        warn_rec = {
            "date": "2026-12-28",
            "metrics": {
                "sleep_hours": 5.4,
                "resting_heart_rate_bpm": 84,
                "hrv_ms": 22,
                "blood_oxygen_pct": 93.8,
                "steps": 2100,
            },
            "details": {},
        }
        # Before 18:00 -> steps alert NOT triggered
        alerts_morning = health_mod.detect_health_alerts(self.collie_dir, warn_rec, {}, now_hour=10)
        self.assertEqual(len(alerts_morning), 4)
        self.assertFalse(any("活动偏少" in a for a in alerts_morning))

        # After 18:00 -> all 5 alerts triggered
        alerts_evening = health_mod.detect_health_alerts(self.collie_dir, warn_rec, {}, now_hour=19)
        self.assertEqual(len(alerts_evening), 5)
        self.assertTrue(any("睡眠偏少" in a for a in alerts_evening))
        self.assertTrue(any("静息心率偏高" in a for a in alerts_evening))
        self.assertTrue(any("HRV 偏低" in a for a in alerts_evening))
        self.assertTrue(any("血氧偏低" in a for a in alerts_evening))
        self.assertTrue(any("活动偏少" in a for a in alerts_evening))
        md_warn, _ = health_mod.format_daily_briefing(warn_rec, {}, alerts=alerts_evening)
        self.assertIn("**⚠️ 今日关注**", md_warn)

        # 3. 2 consecutive days sleep < 6.5h + >=3d baseline RHR +6 bpm & HRV -25%
        for d_str, sl, rhr, hrv in (
            ("2026-12-24", 7.2, 60, 50),
            ("2026-12-25", 7.0, 60, 50),
            ("2026-12-26", 6.8, 60, 50),
            ("2026-12-27", 6.2, 60, 50),
        ):
            parsed = health_mod.parse_health_payload(
                {"date": d_str, "sleep_hours": str(sl), "resting_heart_rate_bpm": str(rhr), "hrv_ms": str(hrv)}
            )
            health_mod.save_daily_record(self.collie_dir, parsed)

        today_rec = {
            "date": "2026-12-28",
            "metrics": {"sleep_hours": 6.3, "resting_heart_rate_bpm": 67, "hrv_ms": 36},
            "details": {},
        }
        trends = health_mod.compute_trends(self.collie_dir, "2026-12-28", today_rec["metrics"])
        alerts_base = health_mod.detect_health_alerts(self.collie_dir, today_rec, trends, now_hour=10)
        self.assertTrue(any("连续睡眠偏少" in a for a in alerts_base))
        self.assertTrue(any("静息心率升高" in a for a in alerts_base))
        self.assertTrue(any("HRV 明显下降" in a for a in alerts_base))

    def test_build_weekly_report_aggregation_and_markdown(self) -> None:
        # Empty directory returns clean empty report
        empty_rep = health_mod.build_weekly_report(
            health_mod.health_data_dir(self.collie_dir, create=True),
            days=7,
            end_date="2026-12-28",
        )
        self.assertEqual(empty_rep["synced_days"], 0)
        self.assertIn("暂无已同步的健康记录", empty_rep["markdown"])

        # Seed 4 days in the 7-day window (2026-12-22..2026-12-28)
        rows = [
            ("2026-12-25", 9000, 6.5, 450, 30, 7.0, 1.0, 1.5, 62, 46, 86.0, 23.8),
            ("2026-12-26", 6000, 4.2, 300, 15, 7.5, 1.2, 1.8, 60, 48, 85.8, 23.6),
            ("2026-12-27", 8500, 6.0, 420, 25, 8.0, 1.4, 2.0, 61, 50, 85.6, 23.5),
            ("2026-12-28", 10500, 7.3, 550, 40, 7.5, 1.2, 1.7, 58, 54, 85.2, 23.2),
        ]
        for d_str, st, dist, act, ex, sl, deep, rem, rhr, hrv, wt, bf in rows:
            parsed = {
                "date": d_str,
                "metrics": {
                    "steps": st,
                    "distance_km": dist,
                    "active_energy_kcal": act,
                    "exercise_minutes": ex,
                    "sleep_hours": sl,
                    "resting_heart_rate_bpm": rhr,
                    "hrv_ms": hrv,
                    "weight_kg": wt,
                    "body_fat_pct": bf,
                },
                "details": {"sleep_stages_hours": {"deep": deep, "rem": rem, "core": round(sl - deep - rem, 2)}},
            }
            health_mod.save_daily_record(self.collie_dir, parsed)

        rep = health_mod.build_weekly_report(
            health_mod.health_data_dir(self.collie_dir),
            days=7,
            end_date="2026-12-28",
        )
        self.assertEqual(rep["synced_days"], 4)
        self.assertEqual(rep["start_date"], "2026-12-22")
        self.assertEqual(rep["end_date"], "2026-12-28")
        self.assertEqual(rep["activity"]["avg_steps"], 8500)
        self.assertEqual(rep["activity"]["goal_reached_days"], 3)  # 9000, 8500, 10500 >= 8000
        self.assertAlmostEqual(rep["activity"]["total_distance_km"], 24.0, places=2)
        self.assertAlmostEqual(rep["sleep"]["avg_sleep_hours"], 7.5, places=2)
        self.assertAlmostEqual(rep["sleep"]["deep_pct"], 16.0, places=1)  # 4.8 / 30.0
        self.assertAlmostEqual(rep["sleep"]["rem_pct"], 23.3, places=1)  # 7.0 / 30.0
        self.assertAlmostEqual(rep["cardio"]["avg_resting_heart_rate_bpm"], 60.2, places=1)
        self.assertAlmostEqual(rep["cardio"]["rhr_trend_bpm"], -4.0, places=1)
        self.assertAlmostEqual(rep["cardio"]["hrv_trend_ms"], 8.0, places=1)
        self.assertAlmostEqual(rep["body"]["latest_weight_kg"], 85.2, places=1)
        self.assertAlmostEqual(rep["body"]["weight_change_kg"], -0.8, places=1)
        self.assertAlmostEqual(rep["body"]["body_fat_change_pct"], -0.6, places=1)
        self.assertIn("近 7 日健康周报", rep["markdown"])
        self.assertIn("4/7 天", rep["markdown"])
        self.assertIn("8,500 步", rep["markdown"])
        self.assertIn("-0.8 kg", rep["markdown"])

    def test_idempotent_storage_and_trends_and_briefing(self) -> None:
        # Day 1 (yesterday)
        day1 = health_mod.parse_health_payload(
            {
                "date": "2026-12-27",
                "steps": "7000",
                "sleep_hours": "7.0",
                "weight_kg": "68.7",
                "resting_heart_rate_bpm": "60",
            }
        )
        health_mod.save_daily_record(self.collie_dir, day1)

        # Day 2 (today) - first sync
        day2_first = health_mod.parse_health_payload(
            {
                "date": "2026-12-28",
                "steps": "8200",
                "sleep_hours": "7.5",
                "weight_kg": "68.5",
                "resting_heart_rate_bpm": "58",
            }
        )
        rec1 = health_mod.save_daily_record(self.collie_dir, day2_first)
        self.assertEqual(rec1["sync_count"], 1)

        # Day 2 (today) - re-run same day overwrites idempotently
        day2_second = health_mod.parse_health_payload(
            {
                "date": "2026-12-28",
                "steps": "8500",
                "sleep_hours": "7.5",
                "weight_kg": "68.5",
                "resting_heart_rate_bpm": "58",
            }
        )
        rec2 = health_mod.save_daily_record(self.collie_dir, day2_second)
        self.assertEqual(rec2["sync_count"], 2)
        self.assertEqual(rec2["metrics"]["steps"], 8500)

        # history.jsonl must have exactly 2 lines (one per date, no duplicate for 2026-12-28)
        hist_path = health_mod.health_data_dir(self.collie_dir) / "history.jsonl"
        lines = [ln for ln in hist_path.read_text(encoding="utf-8").splitlines() if ln.strip()]
        self.assertEqual(len(lines), 2)
        self.assertEqual(json.loads(lines[-1])["metrics"]["steps"], 8500)

        # Compute trends vs yesterday
        trends = health_mod.compute_trends(self.collie_dir, "2026-12-28", rec2["metrics"])
        self.assertEqual(trends["steps"]["delta_yesterday"], 1500)
        self.assertAlmostEqual(trends["sleep_hours"]["delta_yesterday"], 0.5, places=2)
        self.assertAlmostEqual(trends["weight_kg"]["delta_yesterday"], -0.2, places=1)
        self.assertEqual(trends["resting_heart_rate_bpm"]["delta_yesterday"], -2)

        # Briefing formatting: non-empty groups included, empty 'other' group omitted
        md, plain = health_mod.format_daily_briefing(rec2, trends)
        self.assertIn("每日健康简报（2026-12-28）", md)
        self.assertNotIn("统计口径：昨日全天活动/体征 + 昨夜睡眠", md)
        self.assertIn("活动与运动", md)
        self.assertIn("8,500 步", md)
        self.assertIn("较昨日 +1,500 步", md)
        self.assertIn("睡眠", md)
        self.assertIn("心脏与呼吸", md)
        self.assertIn("身体指标", md)
        self.assertNotIn("🌿 其他", md)
        self.assertIn("8,500 步", plain)

    def test_yesterday_window_date_attribution_briefing_and_alerts(self) -> None:
        from datetime import datetime as _dt, timedelta as _td, timezone as _tz

        expected_yesterday = (_dt.now(_tz.utc).astimezone().date() - _td(days=1)).isoformat()

        # 1. window="yesterday" without explicit date resolves to local yesterday
        parsed_auto = health_mod.parse_health_payload({"window": "yesterday", "steps": "2100", "sleep_hours": "7.2"})
        self.assertEqual(parsed_auto["date"], expected_yesterday)
        self.assertEqual(parsed_auto["window"], "yesterday")

        # 2. Explicit date + window="yesterday" backfills that exact date and compares against day-1
        day_prev = health_mod.parse_health_payload(
            {"date": "2026-12-27", "steps": "7500", "sleep_hours": "6.8", "resting_heart_rate_bpm": "60"}
        )
        health_mod.save_daily_record(self.collie_dir, day_prev)

        # Simulate earlier partial 14:29 snapshot on 2026-12-28
        partial = health_mod.parse_health_payload({"date": "2026-12-28", "steps": "3157", "sleep_hours": "6.57"})
        rec_partial = health_mod.save_daily_record(self.collie_dir, partial)
        self.assertEqual(rec_partial["sync_count"], 1)

        # Morning backfill on 2026-12-29 with window="yesterday" & date="2026-12-28"
        backfill = health_mod.parse_health_payload(
            {
                "date": "2026-12-28",
                "window": "yesterday",
                "steps": "9800",
                "sleep_hours": "7.1",
                "resting_heart_rate_bpm": "59",
            }
        )
        rec_full = health_mod.save_daily_record(self.collie_dir, backfill)
        self.assertEqual(rec_full["date"], "2026-12-28")
        self.assertEqual(rec_full["window"], "yesterday")
        self.assertEqual(rec_full["sync_count"], 2)
        self.assertEqual(rec_full["metrics"]["steps"], 9800)

        trends = health_mod.compute_trends(self.collie_dir, "2026-12-28", rec_full["metrics"])
        self.assertEqual(trends["steps"]["delta_yesterday"], 2300)  # vs 2026-12-27 (7500)

        md, _ = health_mod.format_daily_briefing(rec_full, trends)
        self.assertIn("每日健康简报（2026-12-28）", md)
        self.assertIn("统计口径：昨日全天活动/体征 + 昨夜睡眠", md)
        self.assertIn("较昨日 +2,300 步", md)

        # 3. Yesterday full-day low-activity alert fires even at 08:00 AM
        low_yday = {
            "date": "2026-12-28",
            "window": "yesterday",
            "metrics": {"steps": 2200, "sleep_hours": 7.5},
            "details": {},
        }
        alerts_am = health_mod.detect_health_alerts(self.collie_dir, low_yday, {}, now_hour=8)
        self.assertTrue(any("昨日活动偏少" in a for a in alerts_am))

    def test_yesterday_per_sample_date_filtering_excludes_today_and_picks_body_le_yesterday(self) -> None:
        # Mixed yesterday (2026-12-28) + today (2026-12-29) samples from `Operator=1001` (last 1 day)
        payload = {
            "date": "2026-12-28",
            "window": "yesterday",
            # Group-by-Day buckets (today first, yesterday second; Chinese date-only & datetime formats)
            "steps": "840\n9800",
            "steps_dates": "2026年12月29日 00:00\n2026年12月28日 00:00",
            "active_energy_kcal": "120\n450",
            "active_energy_kcal_dates": "2026年12月29日\n2026年12月28日",
            # Heart Rate sorted Oldest First: 3 samples on 12-28 + 2 samples on 12-29
            "heart_rate_bpm": "60\n72\n84\n55\n95",
            "heart_rate_bpm_dates": "\n".join(
                [
                    "2026年12月28日 09:00",
                    "2026年12月28日 14:30",
                    "2026年12月28日 22:15",
                    "2026年12月29日 07:00",
                    "2026年12月29日 13:10",
                ]
            ),
            # Water only has today's sample -> must be omitted for yesterday
            "water_ml": "500",
            "water_ml_dates": "2026-12-29 08:30",
            # Weight within 7 days: today's weigh-in (84.9) ignored; latest <= 12-28 (85.7 on 12-27) picked!
            "weight_kg": "84.9\n85.7\n86.2",
            "weight_kg_dates": "2026年12月29日 07:30\n2026年12月27日 08:00\n2026年12月25日 08:00",
            # Mindful durations: 1 yesterday (600s = 10 min) + 1 today (300s) -> only 10 min counted
            "mindful_durations": "300\n600",
            "mindful_durations_dates": "2026-12-29 07:15\n2026-12-28 21:00",
        }
        parsed = health_mod.parse_health_payload(payload)
        m = parsed["metrics"]
        d = parsed["details"]

        self.assertEqual(m["steps"], 9800)
        self.assertEqual(m["active_energy_kcal"], 450)
        # Heart rate: only [60, 72, 84] -> avg 72, min 60, max 84, latest 84 (22:15), samples 3
        self.assertEqual(m["heart_rate_bpm"], 72)
        self.assertEqual(d["heart_rate_bpm"], {"avg": 72, "min": 60, "max": 84, "latest": 84, "samples": 3})
        self.assertNotIn("water_ml", m)
        self.assertAlmostEqual(m["weight_kg"], 85.7, places=1)
        self.assertEqual(m["mindful_minutes"], 10)


class HealthServerEndpointTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.collie_dir = Path(self._tmp.name)
        service.initialize(self.collie_dir)
        self.token = service.load_config(self.collie_dir)["shortcuts_token"]
        self.instance_id = secrets.token_hex(32)
        self.fake_hub = FakeHubClient()
        self.allow_proxy = False

        self.httpd = ShortcutsHTTPServer(
            ("127.0.0.1", 0),
            collie_dir=self.collie_dir,
            instance_id=self.instance_id,
            hub_client=self.fake_hub,
            proxy_verifier=lambda _conn: self.allow_proxy,
        )
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=2)
        self._tmp.cleanup()

    def _req(self, method: str, path: str, *, body: bytes | None = None, headers: dict[str, str] | None = None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            resp = conn.getresponse()
            raw = resp.read()
            data = json.loads(raw.decode("utf-8")) if raw else {}
            return resp.status, data
        finally:
            conn.close()

    def test_post_api_health_auth_dry_run_and_briefing_delivery(self) -> None:
        body = json.dumps(
            {
                "date": "2026-12-28",
                "steps": "9200",
                "sleep_hours": "7.5",
                "weight_kg": "68.0",
            }
        ).encode("utf-8")

        # Unauthenticated rejected
        st, _ = self._req("POST", "/api/health", body=body, headers={"Content-Type": "application/json"})
        self.assertEqual(st, 401)

        # GET /api/health still public health check
        st_get, data_get = self._req("GET", "/api/health")
        self.assertEqual(st_get, 200)
        self.assertTrue(data_get["ok"])
        self.assertEqual(data_get["plugin"], "collie-shortcuts")

        # dry_run does not write or push briefing
        dry_body = json.dumps({"date": "2026-12-28", "steps": "9200", "dry_run": True}).encode("utf-8")
        st_dry, data_dry = self._req(
            "POST",
            "/api/health",
            body=dry_body,
            headers={"Content-Type": "application/json", "Authorization": f"Bearer {self.token}"},
        )
        self.assertEqual(st_dry, 200)
        self.assertTrue(data_dry["dry_run"])
        self.assertFalse(data_dry["briefing_sent"])
        self.assertEqual(len(self.fake_hub.replies), 0)
        self.assertIsNone(health_mod.load_daily_record(self.collie_dir, "2026-12-28"))

        # Real POST /api/health persists and posts briefing via post_reply (no AI loop)
        st_ok, data_ok = self._req(
            "POST",
            "/api/health",
            body=body,
            headers={"Content-Type": "application/json", "X-Shortcuts-Token": self.token},
        )
        self.assertEqual(st_ok, 200)
        self.assertTrue(data_ok["ok"])
        self.assertTrue(data_ok["briefing_sent"])
        self.assertEqual(data_ok["metrics_count"], 3)
        self.assertEqual(len(self.fake_hub.replies), 1)
        self.assertEqual(len(self.fake_hub.sent), 0)
        self.assertEqual(self.fake_hub.replies[0]["topic"], "每日健康简报")
        self.assertEqual(self.fake_hub.replies[0]["source_label"], "Apple 健康")
        self.assertIn("9,200 步", self.fake_hub.replies[0]["text"])

    def test_post_api_send_with_action_health_reuses_send_url(self) -> None:
        # JSON payload via /api/send with action="health"
        payload = {
            "action": "health",
            "date": "2026-12-28",
            "steps": "6100",
            "water_ml": "1500",
            "send_briefing": "true",
        }
        st, data = self._req(
            "POST",
            "/api/send",
            body=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json", "X-Shortcuts-Token": self.token},
        )
        self.assertEqual(st, 200)
        self.assertEqual(data["mode"], "health")
        self.assertEqual(data["metrics"]["steps"], 6100)
        self.assertEqual(data["metrics"]["water_ml"], 1500)
        self.assertTrue(data["briefing_sent"])
        self.assertEqual(len(self.fake_hub.replies), 1)
        self.assertEqual(len(self.fake_hub.sent), 0)

        # Form-urlencoded payload via /api/send with action=health and empty metrics
        form_body = urlencode({"action": "health", "date": "2026-12-28", "steps": ""}).encode("utf-8")
        st2, data2 = self._req(
            "POST",
            "/api/send",
            body=form_body,
            headers={"Content-Type": "application/x-www-form-urlencoded", "Authorization": f"Bearer {self.token}"},
        )
        self.assertEqual(st2, 200)
        self.assertEqual(data2["metrics_count"], 0)
        self.assertFalse(data2["briefing_sent"])
        # Still only 1 reply (empty metrics do not spam Collie)
        self.assertEqual(len(self.fake_hub.replies), 1)

    def test_ui_state_exposes_health_shortcut_metadata(self) -> None:
        self.allow_proxy = True
        st, data = self._req(
            "GET",
            "/api/ui/state",
            headers={"X-Requested-With": "collie-shortcuts-ui", "Host": "127.0.0.1"},
        )
        self.assertEqual(st, 200)
        self.assertEqual(data["health_shortcut_download_path"], "/plugins/collie-shortcuts/shortcut/collie-health.shortcut")
        self.assertTrue(data["health_shortcut_available"])
        self.assertEqual(data["health_shortcut_size"], 30008)
        self.assertEqual(
            data["health_shortcut_sha256"],
            "d97503ce73efb556d1e5cfa0dd3d664fe1ae041064140934bfad9ddc4fd1e3f8",
        )

        # Verify signed health shortcut download route (proxy-guarded)
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request("GET", "/shortcut/collie-health.shortcut", headers={"Host": "127.0.0.1"})
            resp = conn.getresponse()
            raw = resp.read()
            self.assertEqual(resp.status, 200)
            self.assertEqual(len(raw), data["health_shortcut_size"])
            self.assertEqual(resp.getheader("X-Shortcut-SHA256"), data["health_shortcut_sha256"])
        finally:
            conn.close()

    def test_get_api_health_weekly_auth_and_report(self) -> None:
        # Unauthenticated rejected
        st_unauth, _ = self._req("GET", "/api/health/weekly")
        self.assertEqual(st_unauth, 401)

        # Seed 2 days via POST /api/health
        for d_str, steps, sleep_h, wt in (("2026-12-27", "8200", "7.0", "85.8"), ("2026-12-28", "9400", "7.6", "85.5")):
            body = json.dumps(
                {"date": d_str, "steps": steps, "sleep_hours": sleep_h, "weight_kg": wt, "send_briefing": False}
            ).encode("utf-8")
            st_post, _ = self._req(
                "POST",
                "/api/health",
                body=body,
                headers={"Content-Type": "application/json", "X-Shortcuts-Token": self.token},
            )
            self.assertEqual(st_post, 200)

        # Authenticated GET /api/health/weekly
        st_ok, rep = self._req(
            "GET",
            "/api/health/weekly?days=7&end_date=2026-12-28",
            headers={"Authorization": f"Bearer {self.token}"},
        )
        self.assertEqual(st_ok, 200)
        self.assertTrue(rep["ok"])
        self.assertEqual(rep["synced_days"], 2)
        self.assertEqual(rep["activity"]["avg_steps"], 8800)
        self.assertEqual(rep["activity"]["goal_reached_days"], 2)
        self.assertAlmostEqual(rep["body"]["weight_change_kg"], -0.3, places=1)
        self.assertIn("近 7 日健康周报", rep["markdown"])

        # Authenticated POST /api/health/weekly (regression for UnboundLocalError on query)
        st_post_weekly, rep_post = self._req(
            "POST",
            "/api/health/weekly?days=7&end_date=2026-12-28",
            body=b"{}",
            headers={"Content-Type": "application/json", "X-Shortcuts-Token": self.token},
        )
        self.assertEqual(st_post_weekly, 200)
        self.assertTrue(rep_post["ok"])
        self.assertEqual(rep_post["synced_days"], 2)
        self.assertEqual(rep_post["activity"]["avg_steps"], 8800)

    def test_concurrent_save_daily_record_is_atomic_and_lossless(self) -> None:
        errors: list[Exception] = []
        dates = [f"2026-12-{day:02d}" for day in range(10, 22)]

        def worker(idx: int) -> None:
            try:
                for round_no in range(4):
                    d_str = dates[(idx + round_no) % len(dates)]
                    parsed = health_mod.parse_health_payload(
                        {"date": d_str, "steps": str(5000 + idx * 100 + round_no)},
                    )
                    health_mod.save_daily_record(self.collie_dir, parsed)
            except Exception as exc:  # pragma: no cover
                errors.append(exc)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=10)

        self.assertEqual(errors, [])
        hdir = health_mod.health_data_dir(self.collie_dir, create=False)
        leftover_tmps = [p.name for p in hdir.iterdir() if ".tmp." in p.name]
        self.assertEqual(leftover_tmps, [])

        history_lines = [
            json.loads(line)
            for line in (hdir / "history.jsonl").read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]
        saved_dates = {obj["date"] for obj in history_lines}
        self.assertEqual(len(history_lines), len(saved_dates))
        expected_dates = {dates[(i + r) % len(dates)] for i in range(8) for r in range(4)}
        self.assertEqual(saved_dates, expected_dates)
        for d_str in expected_dates:
            rec = health_mod.load_daily_record(self.collie_dir, d_str)
            self.assertIsNotNone(rec)
            self.assertGreaterEqual(rec["sync_count"], 1)


if __name__ == "__main__":
    unittest.main()

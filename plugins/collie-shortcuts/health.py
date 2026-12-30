"""Apple Health data ingestion, normalization, idempotent storage, trend analysis, and daily briefing.

Zero third-party dependencies. Designed for iOS Shortcuts `Find Health Samples` payloads.
"""

from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass
from datetime import date as date_cls, datetime, timedelta, timezone
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import stat
import threading
from typing import Any, Iterator

import service


@dataclass(frozen=True)
class MetricSpec:
    key: str
    label: str
    group: str
    unit: str
    agg: str  # "sum", "avg", "latest", "stats", "sleep"
    decimals: int
    aliases: tuple[str, ...]
    show_trend: bool = True
    is_percent: bool = False
    kind: str = "generic"  # "generic", "distance_km", "energy_kcal", "duration_min", "weight_kg", "water_ml", "sleep"


GROUPS: tuple[tuple[str, str], ...] = (
    ("activity", "🏃 活动与运动"),
    ("sleep", "😴 睡眠"),
    ("cardio", "❤️ 心脏与呼吸"),
    ("body", "⚖️ 身体指标"),
    ("other", "🌿 其他"),
)

METRIC_SPECS: tuple[MetricSpec, ...] = (
    # Activity & Exercise
    MetricSpec("steps", "步数", "activity", "步", "sum", 0, ("steps", "step_count"), show_trend=True),
    MetricSpec(
        "distance_km",
        "步行+跑步距离",
        "activity",
        "km",
        "sum",
        2,
        ("distance_km", "distance", "walking_running_distance"),
        show_trend=True,
        kind="distance_km",
    ),
    MetricSpec("flights_climbed", "已爬楼层", "activity", "层", "sum", 0, ("flights_climbed", "flights"), show_trend=True),
    MetricSpec(
        "active_energy_kcal",
        "活动能量",
        "activity",
        "千卡",
        "sum",
        0,
        ("active_energy_kcal", "active_energy"),
        show_trend=True,
        kind="energy_kcal",
    ),
    MetricSpec(
        "resting_energy_kcal",
        "静息能量",
        "activity",
        "千卡",
        "sum",
        0,
        ("resting_energy_kcal", "resting_energy", "basal_energy"),
        show_trend=False,
        kind="energy_kcal",
    ),
    MetricSpec(
        "exercise_minutes",
        "锻炼时长",
        "activity",
        "分钟",
        "sum",
        0,
        ("exercise_minutes", "exercise_time", "apple_exercise_minutes"),
        show_trend=True,
        kind="duration_min",
    ),
    MetricSpec(
        "stand_minutes",
        "站立时长",
        "activity",
        "分钟",
        "sum",
        0,
        ("stand_minutes", "stand_time", "apple_stand_minutes"),
        show_trend=False,
        kind="duration_min",
    ),
    # Sleep
    MetricSpec(
        "sleep_hours",
        "睡眠时长",
        "sleep",
        "小时",
        "sleep",
        2,
        ("sleep_hours", "sleep", "sleep_durations"),
        show_trend=True,
        kind="sleep",
    ),
    # Cardio & Respiratory
    MetricSpec(
        "heart_rate_bpm",
        "心率",
        "cardio",
        "bpm",
        "stats",
        0,
        ("heart_rate_bpm", "heart_rate"),
        show_trend=False,
    ),
    MetricSpec(
        "resting_heart_rate_bpm",
        "静息心率",
        "cardio",
        "bpm",
        "avg",
        0,
        ("resting_heart_rate_bpm", "resting_heart_rate"),
        show_trend=True,
    ),
    MetricSpec(
        "walking_heart_rate_bpm",
        "步行心率平均",
        "cardio",
        "bpm",
        "avg",
        0,
        ("walking_heart_rate_bpm", "walking_heart_rate", "walking_heart_rate_average"),
        show_trend=False,
    ),
    MetricSpec(
        "hrv_ms",
        "心率变异性 (HRV)",
        "cardio",
        "ms",
        "avg",
        0,
        ("hrv_ms", "hrv", "heart_rate_variability"),
        show_trend=True,
    ),
    MetricSpec(
        "blood_oxygen_pct",
        "血氧饱和度",
        "cardio",
        "%",
        "avg",
        1,
        ("blood_oxygen_pct", "blood_oxygen", "spo2"),
        show_trend=False,
        is_percent=True,
    ),
    MetricSpec(
        "respiratory_rate",
        "呼吸频率",
        "cardio",
        "次/分",
        "avg",
        1,
        ("respiratory_rate",),
        show_trend=False,
    ),
    # Body Measurements
    MetricSpec(
        "weight_kg",
        "体重",
        "body",
        "kg",
        "latest",
        1,
        ("weight_kg", "weight", "body_mass"),
        show_trend=True,
        kind="weight_kg",
    ),
    MetricSpec(
        "body_fat_pct",
        "体脂率",
        "body",
        "%",
        "latest",
        1,
        ("body_fat_pct", "body_fat", "body_fat_percentage"),
        show_trend=True,
        is_percent=True,
    ),
    MetricSpec(
        "bmi",
        "BMI",
        "body",
        "",
        "latest",
        1,
        ("bmi", "body_mass_index"),
        show_trend=False,
    ),
    # Other
    MetricSpec(
        "mindful_minutes",
        "正念冥想",
        "other",
        "分钟",
        "sum",
        0,
        ("mindful_minutes", "mindful", "mindful_durations"),
        show_trend=False,
        kind="duration_min",
    ),
    MetricSpec(
        "water_ml",
        "饮水量",
        "other",
        "mL",
        "sum",
        0,
        ("water_ml", "water"),
        show_trend=True,
        kind="water_ml",
    ),
    MetricSpec(
        "dietary_energy_kcal",
        "膳食能量",
        "other",
        "千卡",
        "sum",
        0,
        ("dietary_energy_kcal", "dietary_energy"),
        show_trend=True,
        kind="energy_kcal",
    ),
)

METRIC_SPEC_BY_KEY: dict[str, MetricSpec] = {spec.key: spec for spec in METRIC_SPECS}

_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_NUM_RE = re.compile(r"[-+]?\d+(?:\.\d+)?")
_HMS_RE = re.compile(r"^\s*(\d+):(\d{1,2})(?::(\d{1,2}(?:\.\d+)?))?\s*$")
_EMPTY_MARKERS = frozenset({"", "-", "--", "—", "n/a", "na", "null", "none", "无", "暂无"})


def _now_local_iso() -> str:
    return datetime.now(timezone.utc).astimezone().strftime("%Y-%m-%d %H:%M:%S")


def resolve_record_date(raw_date: object, *, window: object = None) -> str:
    """Resolve and validate YYYY-MM-DD date string, defaulting to yesterday (when window='yesterday') or local today."""
    if isinstance(raw_date, str):
        cand = raw_date.strip()[:10]
        if _DATE_RE.match(cand):
            try:
                date_cls.fromisoformat(cand)
                return cand
            except ValueError:
                pass
    today = datetime.now(timezone.utc).astimezone().date()
    if isinstance(window, str) and window.strip().lower() == "yesterday":
        return (today - timedelta(days=1)).isoformat()
    return today.isoformat()


def _split_raw_items(raw: object) -> list[Any]:
    """Split a scalar, newline/comma-separated string, or list into individual sample tokens."""
    if raw is None or isinstance(raw, bool):
        return []
    if isinstance(raw, (int, float)):
        return [raw]
    if isinstance(raw, (list, tuple)):
        out: list[Any] = []
        for item in raw:
            out.extend(_split_raw_items(item))
        return out
    if isinstance(raw, str):
        text = raw.replace("\r\n", "\n").replace("\r", "\n").strip()
        if not text:
            return []
        lines = [line.strip() for line in text.split("\n") if line.strip()]
        return lines
    return []


def _parse_duration_seconds(token: object, *, bare_number_unit: str = "seconds") -> float | None:
    """Parse a duration value into seconds.

    Handles:
      - HH:MM:SS or MM:SS (e.g. "01:30:00", "45:00")
      - Chinese/English composite strings (e.g. "7小时30分钟", "7h 30m", "45 分钟", "3600 s")
      - Bare numbers according to `bare_number_unit` ("seconds", "minutes", "hours").
    """
    if token is None or isinstance(token, bool):
        return None
    if isinstance(token, (int, float)):
        val = float(token)
        if val <= 0:
            return None
        if bare_number_unit == "hours":
            return val * 3600.0
        if bare_number_unit == "minutes":
            return val * 60.0
        return val

    s = str(token).strip().replace(",", "")
    if not s or s.lower() in _EMPTY_MARKERS:
        return None

    m_hms = _HMS_RE.match(s)
    if m_hms:
        p1 = int(m_hms.group(1))
        p2 = int(m_hms.group(2))
        p3_raw = m_hms.group(3)
        if p3_raw is not None:
            return p1 * 3600.0 + p2 * 60.0 + float(p3_raw)
        # MM:SS
        return p1 * 60.0 + p2

    lower = s.lower()
    total_sec = 0.0
    matched_unit = False

    for pat, mult in (
        (r"(\d+(?:\.\d+)?)\s*(?:小时|时|hrs?|hours?|h\b)", 3600.0),
        (r"(\d+(?:\.\d+)?)\s*(?:分钟|分|mins?|minutes?|m\b)", 60.0),
        (r"(\d+(?:\.\d+)?)\s*(?:秒钟|秒|secs?|seconds?|s\b)", 1.0),
    ):
        for m in re.finditer(pat, lower):
            total_sec += float(m.group(1)) * mult
            matched_unit = True

    if matched_unit:
        return total_sec if total_sec > 0 else None

    m_num = _NUM_RE.search(s)
    if not m_num:
        return None
    val = float(m_num.group(0))
    if val <= 0:
        return None
    if bare_number_unit == "hours":
        return val * 3600.0
    if bare_number_unit == "minutes":
        return val * 60.0
    return val


def _parse_numeric_sample(token: object, spec: MetricSpec) -> float | None:
    """Parse a single numeric sample and normalize its unit according to `spec`."""
    if token is None or isinstance(token, bool):
        return None

    if spec.kind == "duration_min":
        # Mindful durations from Shortcuts `Duration` property can be HH:MM:SS or seconds (>120) or minutes
        if isinstance(token, str) and (":" in token or re.search(r"(小时|分钟|秒|hr|hour|min|sec|\b[hms]\b)", token.lower())):
            sec = _parse_duration_seconds(token, bare_number_unit="minutes")
            return (sec / 60.0) if sec is not None else None
        if isinstance(token, (int, float)):
            val = float(token)
        else:
            s_clean = str(token).strip().replace(",", "")
            if not s_clean or s_clean.lower() in _EMPTY_MARKERS:
                return None
            m = _NUM_RE.search(s_clean)
            if not m:
                return None
            val = float(m.group(0))
        if val < 0:
            return None
        return val

    if isinstance(token, (int, float)):
        val = float(token)
        unit_hint = ""
    else:
        s = str(token).strip().replace(",", "")
        if not s or s.lower() in _EMPTY_MARKERS:
            return None
        m = _NUM_RE.search(s)
        if not m:
            return None
        val = float(m.group(0))
        unit_hint = s[m.end() :].strip().lower()

    if val < 0:
        return None

    # Unit normalization
    if spec.kind == "distance_km":
        if unit_hint in ("m", "meter", "meters", "米"):
            val /= 1000.0
        elif unit_hint in ("mi", "mile", "miles", "英里"):
            val *= 1.609344
    elif spec.kind == "energy_kcal":
        if unit_hint in ("kj", "千焦"):
            val /= 4.184
    elif spec.kind == "weight_kg":
        if unit_hint in ("lb", "lbs", "pound", "pounds", "磅"):
            val *= 0.45359237
        elif unit_hint in ("斤",):
            val *= 0.5
        elif unit_hint in ("g", "克"):
            val /= 1000.0
    elif spec.kind == "water_ml":
        if unit_hint in ("l", "liter", "liters", "升"):
            val *= 1000.0
        elif unit_hint in ("fl oz", "oz", "盎司"):
            val *= 29.5735
    elif spec.is_percent:
        # HealthKit often stores percentages as 0..1 fractions (e.g. 0.98 -> 98.0%, 0.215 -> 21.5%)
        if 0 < val <= 1.0 and "%" not in unit_hint and "％" not in unit_hint:
            val *= 100.0

    return val


def _classify_sleep_stage(raw_stage: object) -> str:
    s = str(raw_stage or "").strip().lower()
    if not s:
        return "asleep"
    if any(k in s for k in ("awake", "清醒")):
        return "awake"
    if any(k in s for k in ("in bed", "inbed", "卧床", "在床上")):
        return "in_bed"
    if any(k in s for k in ("deep", "深度")):
        return "deep"
    if any(k in s for k in ("rem", "快速动眼", "快速眼动")):
        return "rem"
    if any(k in s for k in ("core", "核心")):
        return "core"
    return "asleep"


_CN_DT_RE = re.compile(
    r"(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*(?:(上午|下午|凌晨|中午|晚上))?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?"
)
_ISO_LIKE_DT_RE = re.compile(
    r"(\d{4})[-/](\d{1,2})[-/](\d{1,2})[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?"
)


def _parse_shortcut_datetime(raw: object) -> float | None:
    """Parse iOS Shortcuts localized or ISO datetime strings into Unix timestamp seconds."""
    if not isinstance(raw, str):
        return None
    s = raw.strip()
    if not s or s.lower() in _EMPTY_MARKERS:
        return None

    # 1. Standard ISO-8601 (with optional Z or timezone)
    try:
        iso_cand = s[:-1] + "+00:00" if s.endswith("Z") else s
        return datetime.fromisoformat(iso_cand).timestamp()
    except ValueError:
        pass

    # 2. Chinese iOS Shortcuts format: "2026年12月28日 01:23" / "2026年12月28日 上午1:23"
    m_cn = _CN_DT_RE.search(s)
    if m_cn:
        yr, mo, dy = int(m_cn.group(1)), int(m_cn.group(2)), int(m_cn.group(3))
        meridiem = m_cn.group(4) or ""
        hr, mn, sc = int(m_cn.group(5)), int(m_cn.group(6)), int(m_cn.group(7) or 0)
        if meridiem in ("下午", "晚上") and hr < 12:
            hr += 12
        elif meridiem in ("上午", "凌晨") and hr == 12:
            hr = 0
        try:
            return datetime(yr, mo, dy, hr, mn, sc).timestamp()
        except ValueError:
            return None

    # 3. Slash/dash format: "2026/12/28 01:23:00"
    m_iso = _ISO_LIKE_DT_RE.search(s)
    if m_iso:
        try:
            return datetime(
                int(m_iso.group(1)),
                int(m_iso.group(2)),
                int(m_iso.group(3)),
                int(m_iso.group(4)),
                int(m_iso.group(5)),
                int(m_iso.group(6) or 0),
            ).timestamp()
        except ValueError:
            return None

    # 4. English iOS Shortcuts formats: "Dec 28, 2026 at 1:23 AM"
    cleaned_en = re.sub(r"\s+at\s+", " ", s, flags=re.I)
    for fmt in (
        "%b %d, %Y %I:%M %p",
        "%b %d, %Y %I:%M:%S %p",
        "%b %d, %Y %H:%M",
        "%b %d, %Y %H:%M:%S",
        "%Y-%m-%d %H:%M",
        "%Y-%m-%d %H:%M:%S",
    ):
        try:
            return datetime.strptime(cleaned_en, fmt).timestamp()
        except ValueError:
            continue
    return None


_CN_DATE_ONLY_RE = re.compile(r"(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日")
_ISO_DATE_ONLY_RE = re.compile(r"(\d{4})[-/](\d{1,2})[-/](\d{1,2})")


def _extract_local_date_str(raw: object) -> tuple[str | None, float | None]:
    """Extract (local YYYY-MM-DD, unix_ts) from an iOS Shortcuts Start Date string (datetime or date-only)."""
    ts = _parse_shortcut_datetime(raw)
    if ts is not None:
        return datetime.fromtimestamp(ts).strftime("%Y-%m-%d"), ts
    if not isinstance(raw, str):
        return None, None
    s = raw.strip()
    if not s or s.lower() in _EMPTY_MARKERS:
        return None, None
    for pat in (_CN_DATE_ONLY_RE, _ISO_DATE_ONLY_RE):
        m = pat.search(s)
        if m:
            try:
                dt = datetime(int(m.group(1)), int(m.group(2)), int(m.group(3)))
                return dt.strftime("%Y-%m-%d"), dt.timestamp()
            except ValueError:
                return None, None
    for fmt in ("%b %d, %Y", "%B %d, %Y"):
        try:
            dt = datetime.strptime(s, fmt)
            return dt.strftime("%Y-%m-%d"), dt.timestamp()
        except ValueError:
            continue
    return None, None


def _merge_intervals(intervals: list[tuple[float, float]]) -> list[tuple[float, float]]:
    """Merge overlapping or contiguous [start, end] intervals into sorted disjoint blocks."""
    valid = sorted((a, b) for a, b in intervals if b > a)
    if not valid:
        return []
    merged: list[tuple[float, float]] = [valid[0]]
    for s, e in valid[1:]:
        prev_s, prev_e = merged[-1]
        if s <= prev_e:
            if e > prev_e:
                merged[-1] = (prev_s, e)
        else:
            merged.append((s, e))
    return merged


def _merge_interval_seconds(intervals: list[tuple[float, float]]) -> float:
    """Merge overlapping [start, end] intervals and return total non-overlapping seconds."""
    return sum(e - s for s, e in _merge_intervals(intervals))


_SLEEP_SESSION_GAP_SEC = 3 * 3600.0  # gaps > 3h split separate sleep sessions (e.g. yesterday night vs last night)
_PRIMARY_SLEEP_MIN_SEC = 2 * 3600.0  # prefer latest main sleep session >= 2h over a brief afternoon nap


def _select_primary_sleep_window(intervals: list[tuple[float, float]]) -> tuple[float, float] | None:
    """Cluster merged sleep blocks into sessions and return [start, end] of the latest primary sleep session."""
    blocks = _merge_intervals(intervals)
    if not blocks:
        return None

    sessions: list[tuple[float, float, float]] = []  # (win_start, win_end, asleep_sec)
    cur_start, cur_end = blocks[0]
    cur_asleep = cur_end - cur_start
    for s, e in blocks[1:]:
        if s - cur_end <= _SLEEP_SESSION_GAP_SEC:
            if e > cur_end:
                cur_end = e
            cur_asleep += e - s
        else:
            sessions.append((cur_start, cur_end, cur_asleep))
            cur_start, cur_end = s, e
            cur_asleep = e - s
    sessions.append((cur_start, cur_end, cur_asleep))

    # Prefer the latest session with >= 2h of sleep (skips a brief daytime nap if last night's sleep exists)
    for win_s, win_e, asleep_sec in reversed(sessions):
        if asleep_sec >= _PRIMARY_SLEEP_MIN_SEC:
            return win_s, win_e
    return sessions[-1][0], sessions[-1][1]


def _clip_intervals_to_window(
    intervals: list[tuple[float, float]],
    win_start: float,
    win_end: float,
) -> list[tuple[float, float]]:
    out: list[tuple[float, float]] = []
    for s, e in intervals:
        cs = max(s, win_start)
        ce = min(e, win_end)
        if ce > cs:
            out.append((cs, ce))
    return out


def _parse_sleep(fields: dict[str, Any]) -> tuple[float | None, dict[str, float] | None]:
    """Parse sleep duration and optional stage breakdown (deep / rem / core) in hours.

    Uses true [start, end] interval union + primary sleep session clustering when
    `sleep_starts` and `sleep_ends` are present so:
      1. Overlapping multi-source HealthKit samples (Apple Watch + iPhone/AutoSleep) never double-count.
      2. Multi-night windows (e.g. `Start Date is in the last 1 day` covering 2 nights) only count
         the latest primary sleep session (last night) instead of summing two nights together.
    """
    raw_durations = fields.get("sleep_durations")
    raw_stages = fields.get("sleep_stages")
    raw_starts = fields.get("sleep_starts")
    raw_ends = fields.get("sleep_ends")

    dur_items = _split_raw_items(raw_durations) if (raw_durations is not None and str(raw_durations).strip() != "") else []
    stage_items = _split_raw_items(raw_stages) if (raw_stages is not None and str(raw_stages).strip() != "") else []
    start_items = _split_raw_items(raw_starts) if (raw_starts is not None and str(raw_starts).strip() != "") else []
    end_items = _split_raw_items(raw_ends) if (raw_ends is not None and str(raw_ends).strip() != "") else []

    # Path A: Interval union + primary session clustering using Start Date + End Date
    if start_items and end_items and len(start_items) == len(end_items):
        n = len(start_items)
        has_stages = len(stage_items) == n
        stage_intervals: dict[str, list[tuple[float, float]]] = {
            "deep": [],
            "rem": [],
            "core": [],
            "asleep": [],
            "in_bed": [],
            "awake": [],
        }
        parsed_any_interval = False
        for idx in range(n):
            ts_s = _parse_shortcut_datetime(start_items[idx])
            ts_e = _parse_shortcut_datetime(end_items[idx])
            if ts_s is None or ts_e is None or ts_e <= ts_s:
                continue
            parsed_any_interval = True
            st = _classify_sleep_stage(stage_items[idx]) if has_stages else "asleep"
            stage_intervals[st].append((ts_s, ts_e))

        if parsed_any_interval:
            asleep_all = (
                stage_intervals["deep"]
                + stage_intervals["rem"]
                + stage_intervals["core"]
                + stage_intervals["asleep"]
            )
            primary_win = _select_primary_sleep_window(asleep_all)
            if primary_win is not None:
                win_s, win_e = primary_win
                asleep_in_win = _clip_intervals_to_window(asleep_all, win_s, win_e)
                asleep_sec = _merge_interval_seconds(asleep_in_win)
                if asleep_sec > 0:
                    stages_out: dict[str, float] = {}
                    for k in ("deep", "rem", "core"):
                        sec = _merge_interval_seconds(_clip_intervals_to_window(stage_intervals[k], win_s, win_e))
                        if sec > 36:  # > 0.01h
                            stages_out[k] = round(sec / 3600.0, 2)
                    return round(asleep_sec / 3600.0, 2), (stages_out or None)
            in_bed_win = _select_primary_sleep_window(stage_intervals["in_bed"])
            if in_bed_win is not None:
                in_bed_sec = _merge_interval_seconds(
                    _clip_intervals_to_window(stage_intervals["in_bed"], in_bed_win[0], in_bed_win[1])
                )
                if in_bed_sec > 0:
                    return round(in_bed_sec / 3600.0, 2), None
            return None, None

    # Path B: Durations + optional Stages (no timestamps)
    if dur_items:
        parsed_secs: list[float] = []
        for item in dur_items:
            sec = _parse_duration_seconds(item, bare_number_unit="seconds")
            if sec is not None and sec > 0:
                parsed_secs.append(sec)

        if parsed_secs:
            if stage_items and len(stage_items) == len(parsed_secs):
                buckets: dict[str, float] = {"deep": 0.0, "rem": 0.0, "core": 0.0, "asleep": 0.0, "in_bed": 0.0, "awake": 0.0}
                for sec, st_raw in zip(parsed_secs, stage_items):
                    buckets[_classify_sleep_stage(st_raw)] += sec / 3600.0
                detailed_total = buckets["deep"] + buckets["rem"] + buckets["core"]
                if detailed_total > 0:
                    # When detailed stages (Deep/REM/Core) exist alongside unspecified `asleep`
                    # (commonly from overlapping Watch + iPhone/3rd-party tracks), do not double-count `asleep`.
                    stages_out = {
                        k: round(buckets[k], 2)
                        for k in ("deep", "rem", "core")
                        if buckets[k] > 0.01
                    }
                    return round(detailed_total, 2), (stages_out or None)
                if buckets["asleep"] > 0:
                    return round(buckets["asleep"], 2), None
                if buckets["in_bed"] > 0:
                    return round(buckets["in_bed"], 2), None
                return None, None

            total_hours = sum(parsed_secs) / 3600.0
            return round(total_hours, 2), None

    # Path C: Fallback direct sleep_hours or sleep field
    for key in ("sleep_hours", "sleep"):
        raw = fields.get(key)
        if raw is None or str(raw).strip() == "":
            continue
        items = _split_raw_items(raw)
        total_sec = 0.0
        for item in items:
            sec = _parse_duration_seconds(item, bare_number_unit="hours")
            if sec is not None and sec > 0:
                total_sec += sec
        if total_sec > 0:
            return round(total_sec / 3600.0, 2), None

    return None, None


def _round_val(val: float, decimals: int) -> int | float:
    if decimals <= 0:
        return int(round(val))
    return round(val, decimals)


def parse_health_payload(payload: dict[str, Any]) -> dict[str, Any]:
    """Normalize raw iOS Shortcuts / API payload into structured health record fields.

    Returns:
        {
            "date": "YYYY-MM-DD",
            "metrics": {key: numeric_value, ...},
            "details": {
                "heart_rate_bpm": {"avg": ..., "min": ..., "max": ..., "latest": ..., "samples": ...},
                "sleep_stages_hours": {"deep": ..., "rem": ..., "core": ...},
            },
            "raw_present_keys": [...],
        }
    """
    # Support both flat payload and nested `metrics` dict
    source: dict[str, Any] = {}
    if isinstance(payload.get("metrics"), dict):
        source.update(payload["metrics"])
    for k, v in payload.items():
        if k != "metrics":
            source[k] = v

    raw_window = payload.get("window")
    window = "yesterday" if isinstance(raw_window, str) and raw_window.strip().lower() == "yesterday" else ""
    record_date = resolve_record_date(payload.get("date"), window=window)
    metrics: dict[str, int | float] = {}
    details: dict[str, Any] = {}
    raw_present_keys: list[str] = []

    # Handle sleep first
    sleep_val, sleep_stages = _parse_sleep(source)
    if sleep_val is not None and sleep_val > 0:
        metrics["sleep_hours"] = sleep_val
        raw_present_keys.append("sleep_hours")
        if sleep_stages:
            details["sleep_stages_hours"] = sleep_stages

    # Handle all other metrics
    for spec in METRIC_SPECS:
        if spec.key == "sleep_hours":
            continue

        raw_val = None
        matched_alias = ""
        for alias in spec.aliases:
            cand = source.get(alias)
            if cand is not None and str(cand).strip() != "":
                raw_val = cand
                matched_alias = alias
                break
        if raw_val is None:
            continue

        tokens = _split_raw_items(raw_val)

        # Optional per-sample Start Date filtering when `window == "yesterday"`
        raw_dates = None
        for d_key in (f"{matched_alias}_dates", f"{spec.key}_dates"):
            cand_d = source.get(d_key)
            if cand_d is not None and str(cand_d).strip() != "":
                raw_dates = cand_d
                break
        date_tokens = _split_raw_items(raw_dates) if raw_dates is not None else []
        use_date_filter = (window == "yesterday") and bool(date_tokens) and len(date_tokens) == len(tokens)

        parsed_pairs: list[tuple[float, float | None]] = []
        for idx, tok in enumerate(tokens):
            sample_ts: float | None = None
            if use_date_filter:
                d_str, sample_ts = _extract_local_date_str(date_tokens[idx])
                if d_str is None:
                    continue
                if spec.group == "body":
                    if d_str > record_date:
                        continue
                else:
                    if d_str != record_date:
                        continue

            # Special handling for mindful_durations from Shortcuts `Duration` property (seconds)
            if spec.key == "mindful_minutes" and source.get("mindful_durations") is raw_val:
                sec = _parse_duration_seconds(tok, bare_number_unit="seconds")
                if sec is not None and sec > 0:
                    parsed_pairs.append((sec / 60.0, sample_ts))
                continue
            num = _parse_numeric_sample(tok, spec)
            if num is not None:
                parsed_pairs.append((num, sample_ts))

        if not parsed_pairs:
            continue

        # Physiological sanity bounds for discrete vitals (guards against summed/corrupt readings)
        if spec.key == "heart_rate_bpm":
            parsed_pairs = [(v, ts) for v, ts in parsed_pairs if 25.0 <= v <= 240.0]
        elif spec.key in ("resting_heart_rate_bpm", "walking_heart_rate_bpm"):
            parsed_pairs = [(v, ts) for v, ts in parsed_pairs if 25.0 <= v <= 220.0]
        elif spec.key == "blood_oxygen_pct":
            parsed_pairs = [(v, ts) for v, ts in parsed_pairs if 50.0 <= v <= 100.0]
        elif spec.key == "respiratory_rate":
            parsed_pairs = [(v, ts) for v, ts in parsed_pairs if 4.0 <= v <= 60.0]
        if not parsed_pairs:
            continue

        parsed = [v for v, _ in parsed_pairs]
        has_ts = all(ts is not None for _, ts in parsed_pairs)
        latest_val = max(parsed_pairs, key=lambda pair: pair[1] or 0.0)[0] if has_ts else parsed[0]

        raw_present_keys.append(spec.key)
        if spec.agg == "sum":
            # Guard against zero-only noise? Keep positive values; allow 0 if explicitly reported.
            val = sum(parsed)
            if val > 0 or len(parsed) == 1:
                metrics[spec.key] = _round_val(val, spec.decimals)
        elif spec.agg == "avg":
            val = sum(parsed) / len(parsed)
            metrics[spec.key] = _round_val(val, spec.decimals)
        elif spec.agg == "latest":
            # Use max timestamp when dates are provided; otherwise index 0 (Shortcuts Latest First)
            metrics[spec.key] = _round_val(latest_val, spec.decimals)
        elif spec.agg == "stats":
            avg_v = sum(parsed) / len(parsed)
            metrics[spec.key] = _round_val(avg_v, spec.decimals)
            details[spec.key] = {
                "avg": _round_val(avg_v, spec.decimals),
                "min": _round_val(min(parsed), spec.decimals),
                "max": _round_val(max(parsed), spec.decimals),
                "latest": _round_val(latest_val, spec.decimals),
                "samples": len(parsed),
            }

    return {
        "date": record_date,
        "window": window,
        "metrics": metrics,
        "details": details,
        "raw_present_keys": raw_present_keys,
    }


def health_data_dir(collie_dir: Path, *, create: bool = False) -> Path:
    root = service.data_root(collie_dir)
    if create:
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
    d = root / "data" / "health"
    if create:
        d.mkdir(mode=0o700, parents=True, exist_ok=True)
    return d


_HEALTH_WRITE_LOCK = threading.Lock()


@contextmanager
def _health_store_lock(health_dir: Path) -> Iterator[None]:
    health_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock_path = health_dir / ".health.lock"
    with _HEALTH_WRITE_LOCK:
        fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            try:
                yield
            finally:
                fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)


def _atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp.{secrets.token_hex(8)}")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def load_daily_record(collie_dir: Path, record_date: str) -> dict[str, Any] | None:
    if not _DATE_RE.match(record_date):
        return None
    path = health_data_dir(collie_dir, create=False) / f"{record_date}.json"
    if not path.is_file():
        return None
    try:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode):
            return None
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def save_daily_record(collie_dir: Path, parsed: dict[str, Any], *, source: str = "ios_shortcuts") -> dict[str, Any]:
    """Idempotently persist YYYY-MM-DD.json and update history.jsonl (1 canonical line per date)."""
    d = health_data_dir(collie_dir, create=True)
    record_date = parsed["date"]
    day_path = d / f"{record_date}.json"
    with _health_store_lock(d):
        existing = load_daily_record(collie_dir, record_date)
        now = _now_local_iso()

        record: dict[str, Any] = {
            "date": record_date,
            "source": source,
            "first_synced_at": (existing.get("first_synced_at") if existing else None) or now,
            "updated_at": now,
            "sync_count": int(existing.get("sync_count", 0)) + 1 if existing else 1,
            "metrics": parsed["metrics"],
            "details": parsed["details"],
        }
        window = parsed.get("window")
        if isinstance(window, str) and window:
            record["window"] = window

        _atomic_write_text(day_path, json.dumps(record, ensure_ascii=False, indent=2) + "\n")

        # Idempotently rewrite history.jsonl keyed by date (overwrite same-day line)
        history_path = d / "history.jsonl"
        records_by_date: dict[str, dict[str, Any]] = {}
        if history_path.is_file():
            try:
                for line in history_path.read_text(encoding="utf-8").splitlines():
                    line = line.strip()
                    if not line:
                        continue
                    obj = json.loads(line)
                    if isinstance(obj, dict) and isinstance(obj.get("date"), str):
                        records_by_date[obj["date"]] = obj
            except (OSError, ValueError):
                pass

        records_by_date[record_date] = {
            "date": record_date,
            "updated_at": now,
            "metrics": record["metrics"],
            "details": record["details"],
        }
        sorted_lines = [
            json.dumps(records_by_date[k], ensure_ascii=False)
            for k in sorted(records_by_date.keys())
        ]
        _atomic_write_text(history_path, ("\n".join(sorted_lines) + "\n") if sorted_lines else "")
        return record


def compute_trends(collie_dir: Path, record_date: str, current_metrics: dict[str, int | float]) -> dict[str, dict[str, Any]]:
    """Compute comparison vs yesterday (primary) and 7-day preceding average (secondary)."""
    cur_d = date_cls.fromisoformat(record_date)
    yesterday_str = (cur_d - timedelta(days=1)).isoformat()
    yesterday_rec = load_daily_record(collie_dir, yesterday_str)
    yesterday_metrics = (yesterday_rec.get("metrics") or {}) if yesterday_rec else {}

    past_7_records: list[dict[str, Any]] = []
    for offset in range(1, 8):
        prev_str = (cur_d - timedelta(days=offset)).isoformat()
        rec = load_daily_record(collie_dir, prev_str)
        if rec and isinstance(rec.get("metrics"), dict):
            past_7_records.append(rec["metrics"])

    trends: dict[str, dict[str, Any]] = {}
    for key, cur_val in current_metrics.items():
        spec = METRIC_SPEC_BY_KEY.get(key)
        if not spec or not spec.show_trend:
            continue
        entry: dict[str, Any] = {}
        if key in yesterday_metrics and isinstance(yesterday_metrics[key], (int, float)):
            prev_val = float(yesterday_metrics[key])
            delta = float(cur_val) - prev_val
            entry["baseline"] = "yesterday"
            entry["yesterday"] = yesterday_metrics[key]
            entry["delta_yesterday"] = _round_val(delta, spec.decimals)
            if prev_val > 0:
                entry["delta_pct"] = round((delta / prev_val) * 100.0, 1)

        past_vals = [float(m[key]) for m in past_7_records if isinstance(m.get(key), (int, float))]
        if past_vals:
            avg7 = sum(past_vals) / len(past_vals)
            entry["avg_7d"] = _round_val(avg7, spec.decimals)
            entry["delta_7d"] = _round_val(float(cur_val) - avg7, spec.decimals)
            entry["days_7d"] = len(past_vals)
            if "baseline" not in entry:
                entry["baseline"] = "7d_avg"

        if entry:
            trends[key] = entry
    return trends


def _fmt_number(val: int | float, decimals: int) -> str:
    if decimals <= 0:
        return f"{int(round(float(val))):,}"
    formatted = f"{float(val):,.{decimals}f}"
    if "." in formatted:
        formatted = formatted.rstrip("0").rstrip(".")
    return formatted


def _fmt_delta(delta: int | float, spec: MetricSpec) -> str:
    if abs(float(delta)) < (0.005 if spec.decimals >= 2 else (0.05 if spec.decimals == 1 else 0.5)):
        return "持平"
    sign = "+" if float(delta) > 0 else "-"
    mag = _fmt_number(abs(float(delta)), spec.decimals)
    unit_part = f" {spec.unit}" if spec.unit and spec.unit != "%" else spec.unit
    return f"{sign}{mag}{unit_part}"


def detect_health_alerts(
    collie_dir: Path,
    record: dict[str, Any],
    trends: dict[str, dict[str, Any]],
    *,
    now_hour: int | None = None,
) -> list[str]:
    """Detect actionable health anomalies for the daily briefing; returns [] when all normal."""
    metrics: dict[str, int | float] = record.get("metrics") or {}
    if not metrics:
        return []

    alerts: list[str] = []
    hour = datetime.now(timezone.utc).astimezone().hour if now_hour is None else int(now_hour)
    is_yesterday = record.get("window") == "yesterday"
    day_word = "昨日" if is_yesterday else "今日"

    # 1. Sleep deficit: < 6.0h, OR 2 consecutive days < 6.5h
    sleep_val = metrics.get("sleep_hours")
    if isinstance(sleep_val, (int, float)):
        if sleep_val < 6.0:
            alerts.append(f"睡眠偏少：昨晚主睡眠仅 {_fmt_number(sleep_val, 1)} 小时（低于 6.0 小时），建议今晚尽量早点休息")
        elif sleep_val < 6.5:
            prev_sleep = (trends.get("sleep_hours") or {}).get("yesterday")
            if prev_sleep is None:
                try:
                    y_str = (date_cls.fromisoformat(record["date"]) - timedelta(days=1)).isoformat()
                    y_rec = load_daily_record(collie_dir, y_str)
                    if y_rec and isinstance(y_rec.get("metrics"), dict):
                        prev_sleep = y_rec["metrics"].get("sleep_hours")
                except ValueError:
                    prev_sleep = None
            if isinstance(prev_sleep, (int, float)) and prev_sleep < 6.5:
                prev_label = "前日" if is_yesterday else "昨日"
                cur_label = "昨夜" if is_yesterday else "今日"
                alerts.append(
                    f"连续睡眠偏少：近 2 日主睡眠均低于 6.5 小时"
                    f"（{prev_label} {_fmt_number(prev_sleep, 1)}h，{cur_label} {_fmt_number(sleep_val, 1)}h），注意安排补觉"
                )

    # 2. Recovery / fatigue warning: RHR & HRV vs 7-day baseline (>= 3 days) or absolute fallback
    rhr = metrics.get("resting_heart_rate_bpm")
    if isinstance(rhr, (int, float)):
        rhr_trend = trends.get("resting_heart_rate_bpm") or {}
        if int(rhr_trend.get("days_7d") or 0) >= 3 and "avg_7d" in rhr_trend and "delta_7d" in rhr_trend:
            if float(rhr_trend["delta_7d"]) >= 6.0:
                alerts.append(
                    f"静息心率升高：{day_word} {_fmt_number(rhr, 0)} bpm，较近 {rhr_trend['days_7d']} 日均值"
                    f"（{_fmt_number(rhr_trend['avg_7d'], 0)} bpm）升高 +{_fmt_number(rhr_trend['delta_7d'], 0)} bpm，留意疲劳或压力"
                )
        elif float(rhr) > 80.0:
            alerts.append(f"静息心率偏高：{day_word} {_fmt_number(rhr, 0)} bpm（> 80 bpm），建议留意休息与恢复状态")

    hrv = metrics.get("hrv_ms")
    if isinstance(hrv, (int, float)):
        hrv_trend = trends.get("hrv_ms") or {}
        if int(hrv_trend.get("days_7d") or 0) >= 3 and float(hrv_trend.get("avg_7d") or 0) > 0:
            avg7 = float(hrv_trend["avg_7d"])
            drop_ratio = (avg7 - float(hrv)) / avg7
            if drop_ratio >= 0.25:
                drop_pct = int(round(drop_ratio * 100))
                alerts.append(
                    f"HRV 明显下降：{day_word} {_fmt_number(hrv, 0)} ms，较近 {hrv_trend['days_7d']} 日均值"
                    f"（{_fmt_number(avg7, 0)} ms）下降 {drop_pct}%，提示恢复压力偏大"
                )
        elif float(hrv) < 25.0:
            alerts.append(f"HRV 偏低：{day_word} {_fmt_number(hrv, 0)} ms（< 25 ms），建议适当放缓节奏、保证睡眠")

    # 3. Low blood oxygen (< 95%)
    spo2 = metrics.get("blood_oxygen_pct")
    if isinstance(spo2, (int, float)) and float(spo2) < 95.0:
        alerts.append(f"血氧偏低：{day_word}血氧均值 {_fmt_number(spo2, 1)}%（低于 95%），如伴有不适请关注呼吸状态")

    # 4. Low activity (< 3000 steps): full-day yesterday always evaluated; today only after 18:00
    steps = metrics.get("steps")
    if isinstance(steps, (int, float)) and float(steps) < 3000:
        if is_yesterday:
            alerts.append(f"昨日活动偏少：全天仅 {_fmt_number(steps, 0)} 步（低于 3,000 步），今天记得多起身走动")
        elif hour >= 18:
            alerts.append(f"今日活动偏少：当前仅 {_fmt_number(steps, 0)} 步（低于 3,000 步），有空可以起身走动一下")

    return alerts


def format_daily_briefing(
    record: dict[str, Any],
    trends: dict[str, dict[str, Any]],
    *,
    alerts: list[str] | None = None,
) -> tuple[str, str]:
    """Build (markdown_briefing, plain_summary) in Chinese, omitting empty metrics and groups."""
    record_date = record["date"]
    metrics: dict[str, int | float] = record.get("metrics") or {}
    details: dict[str, Any] = record.get("details") or {}

    if not metrics:
        empty_msg = f"未读取到 {record_date} 的 Apple 健康数据，请在 iPhone「健康」App 中确认已授权快捷指令读取权限。"
        return empty_msg, empty_msg

    header = f"### 🩺 每日健康简报（{record_date}）"
    if record.get("window") == "yesterday":
        header += "\n> 统计口径：昨日全天活动/体征 + 昨夜睡眠"
    md_sections: list[str] = [header]
    plain_highlights: list[str] = []

    for group_key, group_title in GROUPS:
        lines: list[str] = []
        for spec in METRIC_SPECS:
            if spec.group != group_key or spec.key not in metrics:
                continue
            val = metrics[spec.key]
            val_str = _fmt_number(val, spec.decimals)
            unit_suffix = f" {spec.unit}" if spec.unit and spec.unit != "%" else spec.unit
            extra_parts: list[str] = []

            if spec.key == "heart_rate_bpm" and isinstance(details.get("heart_rate_bpm"), dict):
                hr = details["heart_rate_bpm"]
                if hr.get("samples", 0) > 1 and "min" in hr and "max" in hr:
                    extra_parts.append(f"范围 {hr['min']}–{hr['max']} bpm")
                display_main = f"均值 **{val_str}{unit_suffix}**"
            else:
                display_main = f"**{val_str}{unit_suffix}**"

            if spec.key == "sleep_hours" and isinstance(details.get("sleep_stages_hours"), dict):
                st = details["sleep_stages_hours"]
                st_parts = []
                if "deep" in st:
                    st_parts.append(f"深睡 {_fmt_number(st['deep'], 1)}h")
                if "rem" in st:
                    st_parts.append(f"REM {_fmt_number(st['rem'], 1)}h")
                if "core" in st:
                    st_parts.append(f"核心 {_fmt_number(st['core'], 1)}h")
                if st_parts:
                    extra_parts.append(" / ".join(st_parts))

            trend = trends.get(spec.key)
            if trend:
                if "delta_yesterday" in trend:
                    extra_parts.append(f"较昨日 {_fmt_delta(trend['delta_yesterday'], spec)}")
                elif "delta_7d" in trend:
                    extra_parts.append(f"较近{trend.get('days_7d', 7)}日均值 {_fmt_delta(trend['delta_7d'], spec)}")

            suffix = f"（{'；'.join(extra_parts)}）" if extra_parts else ""
            lines.append(f"- {spec.label}：{display_main}{suffix}")

            if spec.key in ("steps", "sleep_hours", "active_energy_kcal", "resting_heart_rate_bpm", "weight_kg"):
                plain_highlights.append(f"{spec.label} {val_str}{unit_suffix}")

        if lines:
            md_sections.append(f"**{group_title}**\n" + "\n".join(lines))

    if alerts:
        md_sections.append("**⚠️ 今日关注**\n" + "\n".join(f"- {a}" for a in alerts))

    markdown = "\n\n".join(md_sections)
    if plain_highlights:
        plain = f"已同步 {record_date} 健康数据（共 {len(metrics)} 项）：" + "，".join(plain_highlights[:4])
    else:
        plain = f"已同步 {record_date} 健康数据（共 {len(metrics)} 项），每日简报已发送至 Collie。"
    return markdown, plain


def _resolve_health_dir(data_dir: Path) -> Path:
    """Accept either the direct `data/health` directory or a `collie_dir` root."""
    p = Path(data_dir)
    nested_via_plugin = service.data_root(p) / "data" / "health"
    if nested_via_plugin.is_dir():
        return nested_via_plugin
    nested_direct = p / "data" / "health"
    if nested_direct.is_dir():
        return nested_direct
    return p


def build_weekly_report(
    data_dir: Path,
    days: int = 7,
    *,
    end_date: str | None = None,
    step_goal: int = 8000,
) -> dict[str, Any]:
    """Aggregate recent N-day Apple Health records into structured stats and concise Chinese Markdown."""
    window_days = max(1, min(30, int(days)))
    end_str = resolve_record_date(end_date)
    end_d = date_cls.fromisoformat(end_str)
    start_d = end_d - timedelta(days=window_days - 1)
    start_str = start_d.isoformat()

    hdir = _resolve_health_dir(data_dir)
    records: list[dict[str, Any]] = []
    for offset in range(window_days):
        d_str = (start_d + timedelta(days=offset)).isoformat()
        fpath = hdir / f"{d_str}.json"
        if not fpath.is_file():
            continue
        try:
            obj = json.loads(fpath.read_text(encoding="utf-8"))
            if isinstance(obj, dict) and isinstance(obj.get("metrics"), dict) and obj["metrics"]:
                records.append(obj)
        except (OSError, ValueError):
            continue

    synced_days = len(records)
    dates = [str(r.get("date") or "") for r in records]

    def _vals(key: str) -> list[float]:
        return [
            float(r["metrics"][key])
            for r in records
            if isinstance(r.get("metrics"), dict) and isinstance(r["metrics"].get(key), (int, float))
        ]

    # Activity
    steps_vals = _vals("steps")
    dist_vals = _vals("distance_km")
    active_vals = _vals("active_energy_kcal")
    exercise_vals = _vals("exercise_minutes")
    activity: dict[str, Any] = {}
    if steps_vals:
        activity["avg_steps"] = int(round(sum(steps_vals) / len(steps_vals)))
        activity["total_steps"] = int(round(sum(steps_vals)))
        activity["step_goal"] = int(step_goal)
        activity["goal_reached_days"] = sum(1 for v in steps_vals if v >= step_goal)
        activity["days_with_steps"] = len(steps_vals)
    if dist_vals:
        activity["total_distance_km"] = round(sum(dist_vals), 2)
    if active_vals:
        activity["avg_active_energy_kcal"] = int(round(sum(active_vals) / len(active_vals)))
    if exercise_vals:
        activity["total_exercise_minutes"] = int(round(sum(exercise_vals)))

    # Sleep
    sleep_vals = _vals("sleep_hours")
    sleep_summary: dict[str, Any] = {}
    if sleep_vals:
        sleep_summary["avg_sleep_hours"] = round(sum(sleep_vals) / len(sleep_vals), 2)
        sleep_summary["days_with_sleep"] = len(sleep_vals)
        stage_sleep_total = 0.0
        deep_total = 0.0
        rem_total = 0.0
        stage_days = 0
        for r in records:
            st = (r.get("details") or {}).get("sleep_stages_hours")
            sh = (r.get("metrics") or {}).get("sleep_hours")
            if isinstance(st, dict) and isinstance(sh, (int, float)) and sh > 0:
                stage_days += 1
                stage_sleep_total += float(sh)
                deep_total += float(st.get("deep") or 0.0)
                rem_total += float(st.get("rem") or 0.0)
        if stage_days > 0 and stage_sleep_total > 0:
            sleep_summary["avg_deep_hours"] = round(deep_total / stage_days, 2)
            sleep_summary["avg_rem_hours"] = round(rem_total / stage_days, 2)
            sleep_summary["deep_pct"] = round((deep_total / stage_sleep_total) * 100.0, 1)
            sleep_summary["rem_pct"] = round((rem_total / stage_sleep_total) * 100.0, 1)

    # Cardio
    rhr_vals = _vals("resting_heart_rate_bpm")
    hrv_vals = _vals("hrv_ms")
    spo2_vals = _vals("blood_oxygen_pct")
    cardio: dict[str, Any] = {}
    if rhr_vals:
        cardio["avg_resting_heart_rate_bpm"] = round(sum(rhr_vals) / len(rhr_vals), 1)
        if len(rhr_vals) >= 2:
            cardio["rhr_trend_bpm"] = round(rhr_vals[-1] - rhr_vals[0], 1)
    if hrv_vals:
        cardio["avg_hrv_ms"] = round(sum(hrv_vals) / len(hrv_vals), 1)
        if len(hrv_vals) >= 2:
            cardio["hrv_trend_ms"] = round(hrv_vals[-1] - hrv_vals[0], 1)
    if spo2_vals:
        cardio["avg_blood_oxygen_pct"] = round(sum(spo2_vals) / len(spo2_vals), 1)

    # Body
    weight_vals = _vals("weight_kg")
    fat_vals = _vals("body_fat_pct")
    body: dict[str, Any] = {}
    if weight_vals:
        body["latest_weight_kg"] = round(weight_vals[-1], 1)
        if len(weight_vals) >= 2:
            body["weight_change_kg"] = round(weight_vals[-1] - weight_vals[0], 1)
    if fat_vals:
        body["latest_body_fat_pct"] = round(fat_vals[-1], 1)
        if len(fat_vals) >= 2:
            body["body_fat_change_pct"] = round(fat_vals[-1] - fat_vals[0], 1)

    # Markdown formatting
    if synced_days == 0:
        md = f"### 📊 近 {window_days} 日健康周报（{start_str} ~ {end_str}）\n\n暂无已同步的健康记录。"
    else:
        sections: list[str] = [
            f"### 📊 近 {window_days} 日健康周报（{start_str} ~ {end_str}）\n已同步 **{synced_days}/{window_days} 天**"
        ]
        if activity:
            act_lines: list[str] = []
            if "avg_steps" in activity:
                act_lines.append(
                    f"- 日均步数：**{_fmt_number(activity['avg_steps'], 0)} 步**"
                    f"（达标 ≥{_fmt_number(step_goal, 0)} 步：{activity['goal_reached_days']}/{activity['days_with_steps']} 天）"
                )
            if "total_distance_km" in activity:
                act_lines.append(f"- 累计步行+跑步距离：**{_fmt_number(activity['total_distance_km'], 2)} km**")
            if "avg_active_energy_kcal" in activity:
                act_lines.append(f"- 日均活动能量：**{_fmt_number(activity['avg_active_energy_kcal'], 0)} 千卡**")
            if "total_exercise_minutes" in activity:
                act_lines.append(f"- 累计锻炼时长：**{_fmt_number(activity['total_exercise_minutes'], 0)} 分钟**")
            if act_lines:
                sections.append("**🏃 活动与运动**\n" + "\n".join(act_lines))

        if sleep_summary:
            sl_extra: list[str] = []
            if "deep_pct" in sleep_summary:
                sl_extra.append(f"深睡占比 {sleep_summary['deep_pct']}%")
            if "rem_pct" in sleep_summary:
                sl_extra.append(f"REM 占比 {sleep_summary['rem_pct']}%")
            suffix = f"（{' / '.join(sl_extra)}）" if sl_extra else ""
            sections.append(
                f"**😴 睡眠**\n- 平均主睡眠：**{_fmt_number(sleep_summary['avg_sleep_hours'], 2)} 小时**{suffix}"
            )

        if cardio:
            c_lines: list[str] = []
            if "avg_resting_heart_rate_bpm" in cardio:
                tr = ""
                if "rhr_trend_bpm" in cardio:
                    d = cardio["rhr_trend_bpm"]
                    tr = f"（较期初 {'+' if d > 0 else ''}{_fmt_number(d, 1)} bpm）" if abs(d) >= 0.1 else "（较期初持平）"
                c_lines.append(f"- 静息心率均值：**{_fmt_number(cardio['avg_resting_heart_rate_bpm'], 1)} bpm**{tr}")
            if "avg_hrv_ms" in cardio:
                tr = ""
                if "hrv_trend_ms" in cardio:
                    d = cardio["hrv_trend_ms"]
                    tr = f"（较期初 {'+' if d > 0 else ''}{_fmt_number(d, 1)} ms）" if abs(d) >= 0.1 else "（较期初持平）"
                c_lines.append(f"- HRV 均值：**{_fmt_number(cardio['avg_hrv_ms'], 1)} ms**{tr}")
            if "avg_blood_oxygen_pct" in cardio:
                c_lines.append(f"- 血氧均值：**{_fmt_number(cardio['avg_blood_oxygen_pct'], 1)}%**")
            if c_lines:
                sections.append("**❤️ 心脏与恢复**\n" + "\n".join(c_lines))

        if body:
            b_lines: list[str] = []
            if "latest_weight_kg" in body:
                tr = ""
                if "weight_change_kg" in body:
                    d = body["weight_change_kg"]
                    tr = f"（{window_days}日变化 {'+' if d > 0 else ''}{_fmt_number(d, 1)} kg）" if abs(d) >= 0.05 else f"（{window_days}日持平）"
                b_lines.append(f"- 最新体重：**{_fmt_number(body['latest_weight_kg'], 1)} kg**{tr}")
            if "latest_body_fat_pct" in body:
                tr = ""
                if "body_fat_change_pct" in body:
                    d = body["body_fat_change_pct"]
                    tr = f"（{window_days}日变化 {'+' if d > 0 else ''}{_fmt_number(d, 1)}%）" if abs(d) >= 0.05 else f"（{window_days}日持平）"
                b_lines.append(f"- 最新体脂率：**{_fmt_number(body['latest_body_fat_pct'], 1)}%**{tr}")
            if b_lines:
                sections.append("**⚖️ 身体指标**\n" + "\n".join(b_lines))

        md = "\n\n".join(sections)

    return {
        "days": window_days,
        "start_date": start_str,
        "end_date": end_str,
        "synced_days": synced_days,
        "dates": dates,
        "activity": activity,
        "sleep": sleep_summary,
        "cardio": cardio,
        "body": body,
        "markdown": md,
    }

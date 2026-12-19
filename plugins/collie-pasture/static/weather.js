/* Pluggable Atmospheric WeatherEngine (Layer 2) — time-of-day + live weather composition, wind coupling & smooth grading. */
(function (global) {
  "use strict";

  const PRESET_ORDER = ["auto", "clear", "dawn", "golden", "cloudy", "overcast", "rain", "thunderstorm", "snow", "fog", "night"];

  const PERIOD_META = Object.freeze({
    dawn:  { id: "dawn",  label: "清晨", icon: "☼" },
    day:   { id: "day",   label: "白天", icon: "☀" },
    dusk:  { id: "dusk",  label: "黄昏", icon: "◐" },
    night: { id: "night", label: "夜晚", icon: "☾" },
  });

  const CONDITION_META = Object.freeze({
    clear:        { id: "clear",        label: "晴朗", icon: "☀" },
    cloudy:       { id: "cloudy",       label: "多云", icon: "☁" },
    overcast:     { id: "overcast",     label: "阴天", icon: "☁" },
    rain:         { id: "rain",         label: "细雨", icon: "☂" },
    thunderstorm: { id: "thunderstorm", label: "雷阵雨", icon: "⚡" },
    snow:         { id: "snow",         label: "飘雪", icon: "❄" },
    fog:          { id: "fog",          label: "薄雾", icon: "≡" },
  });

  const PREVIEW_OPTIONS = Object.freeze([
    { id: "clear",        label: "晴",   fullLabel: "白天晴", icon: "☀", period: "day",   condition: "clear",        windKmh: 9 },
    { id: "cloudy",       label: "多云", fullLabel: "多云",   icon: "☁", period: "day",   condition: "cloudy",       windKmh: 14 },
    { id: "rain",         label: "雨",   fullLabel: "细雨",   icon: "☂", period: "day",   condition: "rain",         windKmh: 22 },
    { id: "thunderstorm", label: "雷雨", fullLabel: "雷阵雨", icon: "⚡", period: "day",   condition: "thunderstorm", windKmh: 36 },
    { id: "snow",         label: "雪",   fullLabel: "飘雪",   icon: "❄", period: "day",   condition: "snow",         windKmh: 13 },
    { id: "fog",          label: "雾",   fullLabel: "薄雾",   icon: "≡", period: "day",   condition: "fog",          windKmh: 3 },
    { id: "dawn",         label: "清晨", fullLabel: "清晨",   icon: "☼", period: "dawn",  condition: "clear",        windKmh: 7 },
    { id: "dusk",         label: "黄昏", fullLabel: "黄昏",   icon: "◐", period: "dusk",  condition: "clear",        windKmh: 10 },
    { id: "night",        label: "夜晚", fullLabel: "夜晚",   icon: "☾", period: "night", condition: "clear",        windKmh: 6 },
  ]);

  const WIND_PREVIEW_OPTIONS = Object.freeze([
    { id: "calm",   label: "静风", kmh: 2,  hint: "0–3 km/h" },
    { id: "breeze", label: "微风", kmh: 9,  hint: "4–12 km/h" },
    { id: "fresh",  label: "清风", kmh: 18, hint: "13–24 km/h" },
    { id: "strong", label: "强风", kmh: 36, hint: "25+ km/h" },
  ]);

  function classifyWindTier(windSpeedKmh) {
    const v = clamp(Number.isFinite(Number(windSpeedKmh)) ? Number(windSpeedKmh) : 8, 0, 80);
    if (v <= 3) return { id: "calm", label: "静风" };
    if (v <= 12) return { id: "breeze", label: "微风" };
    if (v <= 24) return { id: "fresh", label: "清风" };
    if (v <= 38) return { id: "strong", label: "强风" };
    return { id: "gale", label: "大风" };
  }

  /**
   * Unified continuous Wind Coupling model (km/h -> windmill, grass/flowers, trees, clouds, sparse leaves).
   * Strictly monotonic, smooth, and capped for 2.5D visual grace and 60fps predictability.
   */
  function computeWindCoupling(windSpeedKmh) {
    const v = clamp(Number.isFinite(Number(windSpeedKmh)) ? Number(windSpeedKmh) : 8, 0, 80);
    const tier = classifyWindTier(v);
    const windSpeed = Number(clamp(0.28 + Math.pow(v / 14, 0.92) * 0.85, 0.28, 3.0).toFixed(2));
    const windmillSpeedMul = v < 0.8
      ? 0
      : Number(clamp(0.05 + Math.pow((v - 0.8) / 13.5, 1.05) * 1.05, 0.05, 3.15).toFixed(2));
    const grassAmp = Number(clamp(0.03 + Math.pow(v / 26, 0.95) * 0.88, 0.03, 1.35).toFixed(3));
    const grassLean = Number(clamp(Math.pow(v / 36, 1.25) * 0.78, 0, 1.0).toFixed(3));
    const grassFreq = Number(clamp(0.50 + Math.pow(v / 20, 0.85) * 1.12, 0.50, 2.75).toFixed(3));
    const treeAmp = v <= 1.5
      ? 0
      : Number(clamp(0.08 + Math.pow((v - 1.5) / 26, 1.05) * 0.96, 0.08, 1.25).toFixed(3));
    const treeLean = v <= 2
      ? 0
      : Number(clamp(0.04 + Math.pow((v - 2) / 30, 1.15) * 0.62, 0, 0.72).toFixed(3));
    const treeFreq = Number(clamp(0.55 + Math.pow(v / 20, 0.82) * 0.95, 0.55, 2.20).toFixed(3));
    const cloudDriftMul = Number(clamp(0.32 + (v / 12.5), 0.32, 3.20).toFixed(2));
    const leafRate = v < 20
      ? 0
      : Number(clamp((v - 20) / 22, 0, 1).toFixed(3));
    return {
      windKmh: Number(v.toFixed(1)),
      windTier: tier.id,
      windTierLabel: tier.label,
      windNorm: Number(clamp(v / 40, 0, 1).toFixed(3)),
      windSpeed,
      windmillSpeedMul,
      grassAmp,
      grassLean,
      grassFreq,
      treeAmp,
      treeLean,
      treeFreq,
      cloudDriftMul,
      leafRate,
    };
  }

  /**
   * Compute GPU-composited CSS custom properties from a wind state (updated ONLY on state change, never per-frame).
   */
  function computeWindCssVars(windState, paused) {
    const ws = windState || computeWindCoupling(8);
    const kmh = Number.isFinite(Number(ws.windKmh)) ? Number(ws.windKmh) : 8;
    const tier = ws.windTier || classifyWindTier(kmh).id;
    if (paused) {
      return {
        tier,
        paused: true,
        vars: {
          "--wind-kmh": String(Math.round(kmh)),
          "--wind-duration": "0s",
          "--wind-amp": "0deg",
          "--wind-lean": "0deg",
          "--wind-tree-duration": "0s",
          "--wind-tree-amp": "0deg",
          "--wind-tree-lean": "0deg",
          "--wind-windmill-duration": "0s",
          "--wind-play-state": "paused",
        },
      };
    }
    const gFreq = Math.max(0.4, Number(ws.grassFreq || 0.9));
    const tFreq = Math.max(0.3, Number(ws.treeFreq || 0.7));
    const wmMul = Number(ws.windmillSpeedMul || 0);
    return {
      tier,
      paused: false,
      vars: {
        "--wind-kmh": String(Math.round(kmh)),
        "--wind-duration": `${(6.283 / (gFreq * 1.45)).toFixed(2)}s`,
        "--wind-amp": `${(Number(ws.grassAmp || 0) * 8.5).toFixed(2)}deg`,
        "--wind-lean": `${(Number(ws.grassLean || 0) * 9.0).toFixed(2)}deg`,
        "--wind-tree-duration": `${(6.283 / (tFreq * 1.1)).toFixed(2)}s`,
        "--wind-tree-amp": `${(Number(ws.treeAmp || 0) * 5.5).toFixed(2)}deg`,
        "--wind-tree-lean": `${(Number(ws.treeLean || 0) * 5.0).toFixed(2)}deg`,
        "--wind-windmill-duration": wmMul > 0.02 ? `${(15.0 / wmMul).toFixed(2)}s` : "0s",
        "--wind-play-state": "running",
      },
    };
  }

  function applyWindCoupling(target, windSpeedKmh) {
    const wc = computeWindCoupling(windSpeedKmh);
    target.windKmh = wc.windKmh;
    target.windTier = wc.windTier;
    target.windTierLabel = wc.windTierLabel;
    target.windNorm = wc.windNorm;
    target.windSpeed = wc.windSpeed;
    target.windmillSpeedMul = wc.windmillSpeedMul;
    target.grassAmp = wc.grassAmp;
    target.grassLean = wc.grassLean;
    target.grassFreq = wc.grassFreq;
    target.treeAmp = wc.treeAmp;
    target.treeLean = wc.treeLean;
    target.treeFreq = wc.treeFreq;
    target.cloudDriftMul = wc.cloudDriftMul;
    target.leafRate = wc.leafRate;
    return target;
  }

  const PRESETS = {
    clear: {
      id: "clear",
      period: "day",
      condition: "clear",
      label: "晴朗",
      icon: "☀",
      useNightBackdrop: false,
      tintColor: [255, 248, 224],
      tintAlpha: 0.04,
      gradTop: [175, 218, 246, 0.05],
      gradBottom: [232, 224, 178, 0.04],
      sunRaysAlpha: 0.14,
      sunRayColor: [255, 232, 168],
      vignetteAlpha: 0.08,
      cloudCover: 0.28,
      cloudColor: [255, 253, 246],
      fogAlpha: 0.0,
      frostAlpha: 0.0,
      starsAlpha: 0.0,
      moonAlpha: 0.0,
      lanternAlpha: 0.0,
      lightningEnabled: false,
      windSpeed: 1.0,
      windmillSpeedMul: 1.0,
      cloudDriftMul: 1.0,
      particleMode: "dandelion",
      particleRate: 1.0,
      ambientAnimated: false,
    },
    dawn: {
      id: "dawn",
      period: "dawn",
      condition: "clear",
      label: "清晨",
      icon: "☼",
      useNightBackdrop: false,
      tintColor: [255, 198, 174],
      tintAlpha: 0.18,
      gradTop: [248, 168, 168, 0.26],
      gradBottom: [246, 212, 168, 0.11],
      sunRaysAlpha: 0.24,
      sunRayColor: [255, 214, 182],
      vignetteAlpha: 0.12,
      cloudCover: 0.34,
      cloudColor: [255, 228, 216],
      fogAlpha: 0.08,
      frostAlpha: 0.0,
      starsAlpha: 0.0,
      moonAlpha: 0.0,
      lanternAlpha: 0.14,
      lightningEnabled: false,
      windSpeed: 0.82,
      windmillSpeedMul: 0.85,
      cloudDriftMul: 0.8,
      particleMode: "gold-dust",
      particleRate: 1.05,
      ambientAnimated: true,
    },
    golden: {
      id: "golden",
      period: "dusk",
      condition: "clear",
      label: "黄昏",
      icon: "◐",
      useNightBackdrop: false,
      tintColor: [242, 148, 74],
      tintAlpha: 0.23,
      gradTop: [226, 108, 68, 0.28],
      gradBottom: [248, 184, 96, 0.14],
      sunRaysAlpha: 0.30,
      sunRayColor: [255, 198, 118],
      vignetteAlpha: 0.19,
      cloudCover: 0.38,
      cloudColor: [255, 206, 162],
      fogAlpha: 0.0,
      frostAlpha: 0.0,
      starsAlpha: 0.0,
      moonAlpha: 0.0,
      lanternAlpha: 0.22,
      lightningEnabled: false,
      windSpeed: 0.88,
      windmillSpeedMul: 0.90,
      cloudDriftMul: 0.88,
      particleMode: "gold-dust",
      particleRate: 1.25,
      ambientAnimated: true,
    },
    cloudy: {
      id: "cloudy",
      period: "day",
      condition: "cloudy",
      label: "多云",
      icon: "☁",
      useNightBackdrop: false,
      tintColor: [148, 166, 178],
      tintAlpha: 0.14,
      gradTop: [132, 152, 168, 0.20],
      gradBottom: [118, 134, 128, 0.07],
      sunRaysAlpha: 0.03,
      sunRayColor: [240, 236, 220],
      vignetteAlpha: 0.12,
      cloudCover: 0.68,
      cloudColor: [232, 238, 242],
      fogAlpha: 0.0,
      frostAlpha: 0.0,
      starsAlpha: 0.0,
      moonAlpha: 0.0,
      lanternAlpha: 0.0,
      lightningEnabled: false,
      windSpeed: 1.25,
      windmillSpeedMul: 1.25,
      cloudDriftMul: 1.3,
      particleMode: "dandelion",
      particleRate: 0.75,
      ambientAnimated: true,
    },
    overcast: {
      id: "overcast",
      period: "day",
      condition: "overcast",
      label: "阴天",
      icon: "☁",
      useNightBackdrop: false,
      tintColor: [122, 142, 152],
      tintAlpha: 0.22,
      gradTop: [110, 128, 140, 0.27],
      gradBottom: [92, 110, 104, 0.10],
      sunRaysAlpha: 0.0,
      sunRayColor: [224, 232, 238],
      vignetteAlpha: 0.16,
      cloudCover: 0.88,
      cloudColor: [198, 208, 216],
      fogAlpha: 0.06,
      frostAlpha: 0.0,
      starsAlpha: 0.0,
      moonAlpha: 0.0,
      lanternAlpha: 0.0,
      lightningEnabled: false,
      windSpeed: 1.45,
      windmillSpeedMul: 1.45,
      cloudDriftMul: 1.5,
      particleMode: "mist",
      particleRate: 0.9,
      ambientAnimated: true,
    },
    rain: {
      id: "rain",
      period: "day",
      condition: "rain",
      label: "细雨",
      icon: "☂",
      useNightBackdrop: false,
      tintColor: [74, 104, 128],
      tintAlpha: 0.30,
      gradTop: [54, 78, 102, 0.35],
      gradBottom: [48, 72, 80, 0.18],
      sunRaysAlpha: 0.0,
      sunRayColor: [200, 216, 232],
      vignetteAlpha: 0.26,
      cloudCover: 0.92,
      cloudColor: [164, 178, 192],
      fogAlpha: 0.08,
      frostAlpha: 0.0,
      starsAlpha: 0.0,
      moonAlpha: 0.0,
      lanternAlpha: 0.12,
      lightningEnabled: false,
      windSpeed: 2.25,
      windmillSpeedMul: 2.1,
      cloudDriftMul: 2.0,
      particleMode: "rain",
      particleRate: 4.0,
      ambientAnimated: true,
    },
    thunderstorm: {
      id: "thunderstorm",
      period: "day",
      condition: "thunderstorm",
      label: "雷阵雨",
      icon: "⚡",
      useNightBackdrop: false,
      tintColor: [48, 66, 92],
      tintAlpha: 0.38,
      gradTop: [32, 46, 70, 0.46],
      gradBottom: [34, 52, 62, 0.24],
      sunRaysAlpha: 0.0,
      sunRayColor: [190, 210, 236],
      vignetteAlpha: 0.34,
      cloudCover: 1.0,
      cloudColor: [122, 136, 156],
      fogAlpha: 0.10,
      frostAlpha: 0.0,
      starsAlpha: 0.0,
      moonAlpha: 0.0,
      lanternAlpha: 0.28,
      lightningEnabled: true,
      windSpeed: 2.6,
      windmillSpeedMul: 2.4,
      cloudDriftMul: 2.4,
      particleMode: "thunderstorm",
      particleRate: 4.6,
      ambientAnimated: true,
    },
    snow: {
      id: "snow",
      period: "day",
      condition: "snow",
      label: "飘雪",
      icon: "❄",
      useNightBackdrop: false,
      tintColor: [210, 228, 246],
      tintAlpha: 0.22,
      gradTop: [184, 206, 228, 0.28],
      gradBottom: [228, 240, 250, 0.18],
      sunRaysAlpha: 0.0,
      sunRayColor: [232, 242, 255],
      vignetteAlpha: 0.14,
      cloudCover: 0.78,
      cloudColor: [234, 242, 250],
      fogAlpha: 0.10,
      frostAlpha: 0.20,
      starsAlpha: 0.0,
      moonAlpha: 0.0,
      lanternAlpha: 0.10,
      lightningEnabled: false,
      windSpeed: 1.15,
      windmillSpeedMul: 1.1,
      cloudDriftMul: 1.15,
      particleMode: "snow",
      particleRate: 3.2,
      ambientAnimated: true,
    },
    fog: {
      id: "fog",
      period: "day",
      condition: "fog",
      label: "薄雾",
      icon: "≡",
      useNightBackdrop: false,
      tintColor: [212, 222, 224],
      tintAlpha: 0.28,
      gradTop: [196, 208, 214, 0.34],
      gradBottom: [224, 232, 228, 0.22],
      sunRaysAlpha: 0.0,
      sunRayColor: [238, 242, 240],
      vignetteAlpha: 0.14,
      cloudCover: 0.56,
      cloudColor: [228, 234, 236],
      fogAlpha: 0.42,
      frostAlpha: 0.0,
      starsAlpha: 0.0,
      moonAlpha: 0.0,
      lanternAlpha: 0.10,
      lightningEnabled: false,
      windSpeed: 0.65,
      windmillSpeedMul: 0.68,
      cloudDriftMul: 0.55,
      particleMode: "fog",
      particleRate: 1.2,
      ambientAnimated: true,
    },
    night: {
      id: "night",
      period: "night",
      condition: "clear",
      label: "月夜",
      icon: "☾",
      useNightBackdrop: true,
      tintColor: [40, 68, 118],
      tintAlpha: 0.08,
      gradTop: [14, 26, 56, 0.16],
      gradBottom: [26, 52, 70, 0.07],
      sunRaysAlpha: 0.0,
      sunRayColor: [188, 212, 246],
      vignetteAlpha: 0.18,
      cloudCover: 0.24,
      cloudColor: [74, 96, 136],
      fogAlpha: 0.0,
      frostAlpha: 0.0,
      starsAlpha: 0.88,
      moonAlpha: 0.90,
      lanternAlpha: 1.0,
      lightningEnabled: false,
      windSpeed: 0.72,
      windmillSpeedMul: 0.78,
      cloudDriftMul: 0.72,
      particleMode: "firefly",
      particleRate: 1.35,
      ambientAnimated: false,
    },
  };

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function lerpInPlace3(out, target, t) {
    out[0] += (target[0] - out[0]) * t;
    out[1] += (target[1] - out[1]) * t;
    out[2] += (target[2] - out[2]) * t;
  }

  function lerpInPlace4(out, target, t) {
    out[0] += (target[0] - out[0]) * t;
    out[1] += (target[1] - out[1]) * t;
    out[2] += (target[2] - out[2]) * t;
    out[3] += (target[3] - out[3]) * t;
  }

  function blend3(a, b, t) {
    return [
      Math.round(lerp(a[0], b[0], t)),
      Math.round(lerp(a[1], b[1], t)),
      Math.round(lerp(a[2], b[2], t)),
    ];
  }

  function blend4(a, b, t) {
    return [
      Math.round(lerp(a[0], b[0], t)),
      Math.round(lerp(a[1], b[1], t)),
      Math.round(lerp(a[2], b[2], t)),
      lerp(a[3], b[3], t),
    ];
  }

  /**
   * Compute a local-clock fallback environment before backend /api/environment completes.
   */
  function computeLocalFallbackEnvironment(dateObj) {
    const d = dateObj instanceof Date ? dateObj : new Date();
    const mins = d.getHours() * 60 + d.getMinutes();
    let period = "day";
    if (mins >= 330 && mins <= 440) period = "dawn";         // 05:30 - 07:20
    else if (mins >= 1045 && mins <= 1155) period = "dusk";  // 17:25 - 19:15
    else if (mins > 440 && mins < 1045) period = "day";
    else period = "night";
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    let tz = "Local";
    try {
      tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "Local";
    } catch (_) { /* ignore */ }
    return {
      available: true,
      degraded: true,
      source: "local-clock",
      location_source: "local",
      location: { city: "本机时钟", region: "", country: "", lat: null, lon: null },
      time: {
        timezone: tz,
        utc_offset_seconds: -d.getTimezoneOffset() * 60,
        local_hhmm: `${hh}:${mm}`,
        local_hour: Number((d.getHours() + d.getMinutes() / 60).toFixed(2)),
        sunrise: "06:15",
        sunset: "18:30",
        is_day: period !== "night",
        period,
        period_label: (PERIOD_META[period] || PERIOD_META.day).label,
      },
      weather: {
        wmo_code: 0,
        condition: "clear",
        label: "晴朗",
        temperature_c: null,
        apparent_c: null,
        humidity_pct: null,
        cloud_cover_pct: 20,
        wind_speed_kmh: 8.0,
        intensity: 0.3,
      },
      fetched_at: Math.floor(d.getTime() / 1000),
      cached: false,
    };
  }

  function parseHhmmToMinutes(str, fallbackMin) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(str || "").trim());
    if (!m) return fallbackMin;
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return fallbackMin;
    return hh * 60 + mm;
  }

  /**
   * Advance an environment snapshot's local clock & dawn/day/dusk/night period without a network call.
   */
  function advanceEnvironmentClock(envData, nowMs) {
    if (!envData || !envData.time) return envData;
    const offsetSec = Number(envData.time.utc_offset_seconds);
    if (!Number.isFinite(offsetSec)) return envData;
    const now = Number(nowMs || Date.now());
    const shifted = new Date(now + offsetSec * 1000);
    const hh = shifted.getUTCHours();
    const mm = shifted.getUTCMinutes();
    const nowMin = hh * 60 + mm;
    let srMin = parseHhmmToMinutes(envData.time.sunrise, 6 * 60 + 15);
    let ssMin = parseHhmmToMinutes(envData.time.sunset, 18 * 60 + 30);
    if (ssMin <= srMin + 120) {
      srMin = 6 * 60 + 15;
      ssMin = 18 * 60 + 30;
    }
    let period = "night";
    if (nowMin >= srMin - 45 && nowMin <= srMin + 65) period = "dawn";
    else if (nowMin >= ssMin - 65 && nowMin <= ssMin + 45) period = "dusk";
    else if (nowMin > srMin + 65 && nowMin < ssMin - 65) period = "day";
    return {
      ...envData,
      time: {
        ...envData.time,
        local_hhmm: `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`,
        local_hour: Number((hh + mm / 60).toFixed(2)),
        is_day: period !== "night",
        period,
        period_label: (PERIOD_META[period] || PERIOD_META.day).label,
      },
    };
  }

  /**
   * Compose a full atmosphere target from (period, condition, windSpeedKmh, intensity).
   * Handles rich combinations like night + rain, dusk + snow, dawn + fog seamlessly!
   */
  function composeAtmosphere(period, condition, windSpeedKmh, intensity) {
    const pKey = PERIOD_META[period] ? period : "day";
    const cKey = CONDITION_META[condition] ? condition : "clear";
    const basePresetKey = pKey === "night" ? "night" : pKey === "dusk" ? "golden" : pKey === "dawn" ? "dawn" : "clear";
    const base = PRESETS[basePresetKey];
    const wx = PRESETS[cKey] || PRESETS.clear;
    const isNight = pKey === "night";

    // Start from time-of-day base
    const out = clonePreset(base);
    out.period = pKey;
    out.condition = cKey;
    out.useNightBackdrop = isNight;
    out.nightAlpha = isNight ? 1 : 0;

    if (cKey === "clear") {
      out.id = basePresetKey;
      out.label = pKey === "day" ? "晴朗" : PERIOD_META[pKey].label;
      out.icon = PERIOD_META[pKey].icon;
    } else {
      out.id = cKey;
      out.label = isNight ? `${PERIOD_META.night.label}·${CONDITION_META[cKey].label}` : CONDITION_META[cKey].label;
      out.icon = CONDITION_META[cKey].icon;

      // Blend weather sky/tint cleanly with time-of-day base (preserving night backdrop & dawn/dusk warmth!)
      const mix = isNight ? 0.52 : (pKey === "day" ? 1.0 : 0.68);
      out.tintColor = blend3(base.tintColor, wx.tintColor, mix);
      out.tintAlpha = isNight ? Math.max(base.tintAlpha, wx.tintAlpha * 0.58) : lerp(base.tintAlpha, wx.tintAlpha, mix);
      out.gradTop = blend4(base.gradTop, wx.gradTop, mix);
      out.gradBottom = blend4(base.gradBottom, wx.gradBottom, mix);
      out.sunRaysAlpha = cKey === "cloudy" ? base.sunRaysAlpha * 0.25 : 0.0;
      out.vignetteAlpha = Math.max(base.vignetteAlpha, wx.vignetteAlpha);
      out.cloudCover = Math.max(base.cloudCover, wx.cloudCover);
      out.cloudColor = isNight ? blend3(base.cloudColor, wx.cloudColor, 0.35) : blend3(base.cloudColor, wx.cloudColor, mix);
      out.fogAlpha = Math.max(base.fogAlpha, wx.fogAlpha);
      out.frostAlpha = wx.frostAlpha;
      out.lightningEnabled = Boolean(wx.lightningEnabled);
      out.starsAlpha = isNight ? (cKey === "cloudy" ? 0.38 : 0.0) : 0.0;
      out.moonAlpha = isNight ? (cKey === "cloudy" ? 0.52 : cKey === "fog" ? 0.35 : 0.0) : 0.0;
      out.lanternAlpha = isNight ? 1.0 : Math.max(base.lanternAlpha, wx.lanternAlpha);
      out.particleMode = (isNight && cKey === "cloudy") ? "firefly" : wx.particleMode;
      out.particleRate = wx.particleRate * clamp(Number(intensity || 0.7) + 0.3, 0.65, 1.35);
      out.ambientAnimated = true;
    }

    // Unified wind speed coupling (km/h -> windmill, grass/flowers, trees, clouds & sparse leaves)
    const fallbackKmh = Number.isFinite(Number(wx.windKmh))
      ? Number(wx.windKmh)
      : Number(wx.windSpeed || 1) * 10;
    const kmh = (windSpeedKmh !== null && windSpeedKmh !== undefined && Number.isFinite(Number(windSpeedKmh)) && Number(windSpeedKmh) >= 0)
      ? Number(windSpeedKmh)
      : fallbackKmh;
    applyWindCoupling(out, kmh);

    return out;
  }

  function clonePreset(p) {
    const fallbackKmh = Number.isFinite(Number(p.windKmh))
      ? Number(p.windKmh)
      : clamp(Number(p.windSpeed || 1) * 10, 0, 60);
    const wc = computeWindCoupling(fallbackKmh);
    return {
      id: p.id,
      period: p.period || (p.useNightBackdrop ? "night" : "day"),
      condition: p.condition || (CONDITION_META[p.id] ? p.id : "clear"),
      label: p.label,
      icon: p.icon,
      useNightBackdrop: Boolean(p.useNightBackdrop),
      nightAlpha: p.useNightBackdrop ? 1 : 0,
      tintColor: [...p.tintColor],
      tintAlpha: p.tintAlpha,
      gradTop: [...p.gradTop],
      gradBottom: [...p.gradBottom],
      sunRaysAlpha: p.sunRaysAlpha,
      sunRayColor: [...(p.sunRayColor || [255, 232, 168])],
      vignetteAlpha: p.vignetteAlpha,
      cloudCover: Number(p.cloudCover ?? 0.28),
      cloudColor: [...(p.cloudColor || [255, 253, 246])],
      fogAlpha: Number(p.fogAlpha ?? 0),
      frostAlpha: Number(p.frostAlpha ?? 0),
      starsAlpha: Number(p.starsAlpha ?? 0),
      moonAlpha: Number(p.moonAlpha ?? 0),
      lanternAlpha: Number(p.lanternAlpha ?? (p.useNightBackdrop ? 1 : 0)),
      lightningEnabled: Boolean(p.lightningEnabled),
      windKmh: Number(p.windKmh ?? wc.windKmh),
      windTier: p.windTier || wc.windTier,
      windTierLabel: p.windTierLabel || wc.windTierLabel,
      windNorm: Number(p.windNorm ?? wc.windNorm),
      windSpeed: Number(p.windSpeed ?? wc.windSpeed),
      windmillSpeedMul: Number(p.windmillSpeedMul ?? wc.windmillSpeedMul),
      grassAmp: Number(p.grassAmp ?? wc.grassAmp),
      grassLean: Number(p.grassLean ?? wc.grassLean),
      grassFreq: Number(p.grassFreq ?? wc.grassFreq),
      treeAmp: Number(p.treeAmp ?? wc.treeAmp),
      treeLean: Number(p.treeLean ?? wc.treeLean),
      treeFreq: Number(p.treeFreq ?? wc.treeFreq),
      cloudDriftMul: Number(p.cloudDriftMul ?? wc.cloudDriftMul),
      leafRate: Number(p.leafRate ?? wc.leafRate),
      particleMode: p.particleMode,
      particleRate: p.particleRate,
      ambientAnimated: Boolean(p.ambientAnimated),
    };
  }

  /**
   * Resolve "auto" weather preset from theme, 24h firepower load, or optional external weather provider.
   * Preserves full backward compatibility for unit tests and external hooks.
   */
  function resolvePresetId(selectedPreset, ctx, weatherSource) {
    if (selectedPreset && selectedPreset !== "auto" && PRESETS[selectedPreset]) {
      return selectedPreset;
    }
    const c = ctx || {};
    if (typeof weatherSource === "function") {
      try {
        const ext = weatherSource(c);
        if (ext && PRESETS[ext]) return ext;
      } catch (_) { /* graceful fallback */ }
    }
    if (c.theme === "dark") return "night";
    const ratio = Number(c.firepowerRatio || 0);
    if (ratio >= 0.82) return "golden";
    return "clear";
  }

  function createWeatherEngine(initialPreset) {
    let selected = PRESET_ORDER.includes(initialPreset) ? initialPreset : "auto";
    let weatherSource = null;
    let envData = null;
    let autoEnvironment = true;
    let previewId = null; // null | one of PREVIEW_OPTIONS[].id
    let windOverrideKmh = null; // null | number (km/h preview override)

    let cur = clonePreset(PRESETS.clear);
    let resolvedKey = "clear|day|clear";
    let transitionProgress = 1;
    let stateDirty = true;
    let cachedState = null;

    function syncCachedState() {
      const modeTag = (previewId || windOverrideKmh !== null)
        ? "preview"
        : (selected === "auto" && autoEnvironment && envData ? "auto-env" : (selected === "auto" ? "auto" : "manual"));
      const tier = classifyWindTier(cur.windKmh);
      cachedState = {
        selected,
        mode: modeTag,
        autoEnvironment,
        previewId,
        windOverrideKmh,
        resolved: cur.id,
        period: cur.period,
        condition: cur.condition,
        label: selected === "auto" && !previewId ? `自动·${cur.label}` : cur.label,
        shortLabel: cur.label,
        icon: cur.icon,
        useNightBackdrop: cur.useNightBackdrop,
        nightAlpha: cur.nightAlpha,
        tintRgba: `rgba(${Math.round(cur.tintColor[0])},${Math.round(cur.tintColor[1])},${Math.round(cur.tintColor[2])},${cur.tintAlpha.toFixed(3)})`,
        gradTopRgba: `rgba(${Math.round(cur.gradTop[0])},${Math.round(cur.gradTop[1])},${Math.round(cur.gradTop[2])},${cur.gradTop[3].toFixed(3)})`,
        gradBottomRgba: `rgba(${Math.round(cur.gradBottom[0])},${Math.round(cur.gradBottom[1])},${Math.round(cur.gradBottom[2])},${cur.gradBottom[3].toFixed(3)})`,
        sunRaysAlpha: cur.sunRaysAlpha,
        sunRayColor: [...cur.sunRayColor],
        vignetteAlpha: cur.vignetteAlpha,
        cloudCover: cur.cloudCover,
        cloudColorRgb: `${Math.round(cur.cloudColor[0])},${Math.round(cur.cloudColor[1])},${Math.round(cur.cloudColor[2])}`,
        fogAlpha: cur.fogAlpha,
        frostAlpha: cur.frostAlpha,
        starsAlpha: cur.starsAlpha,
        moonAlpha: cur.moonAlpha,
        lanternAlpha: cur.lanternAlpha,
        lightningEnabled: cur.lightningEnabled,
        windKmh: Number(Number(cur.windKmh ?? 8).toFixed(1)),
        windTier: tier.id,
        windTierLabel: tier.label,
        windNorm: Number(clamp((cur.windKmh ?? 8) / 40, 0, 1).toFixed(3)),
        windSpeed: cur.windSpeed,
        windmillSpeedMul: cur.windmillSpeedMul,
        grassAmp: cur.grassAmp,
        grassLean: cur.grassLean,
        grassFreq: cur.grassFreq,
        treeAmp: cur.treeAmp,
        treeLean: cur.treeLean,
        treeFreq: cur.treeFreq,
        cloudDriftMul: cur.cloudDriftMul,
        leafRate: cur.leafRate,
        particleMode: cur.particleMode,
        particleRate: cur.particleRate,
        ambientAnimated: cur.ambientAnimated,
        transitioning: transitionProgress < 1,
        environment: envData,
      };
      stateDirty = false;
      return cachedState;
    }

    function setPreset(name) {
      if (!PRESET_ORDER.includes(name)) return selected;
      selected = name;
      previewId = null;
      transitionProgress = 0;
      stateDirty = true;
      return selected;
    }

    function cyclePreset() {
      previewId = null;
      const idx = PRESET_ORDER.indexOf(selected);
      const next = PRESET_ORDER[(idx + 1) % PRESET_ORDER.length];
      return setPreset(next);
    }

    function setWeatherSource(fn) {
      weatherSource = typeof fn === "function" ? fn : null;
      transitionProgress = 0;
      stateDirty = true;
    }

    function setEnvironment(data) {
      envData = data && typeof data === "object" ? data : null;
      transitionProgress = 0;
      stateDirty = true;
      return envData;
    }

    function setAutoEnvironment(enabled) {
      autoEnvironment = Boolean(enabled);
      if (autoEnvironment) {
        selected = "auto";
        previewId = null;
      }
      transitionProgress = 0;
      stateDirty = true;
      return autoEnvironment;
    }

    function setPreview(id) {
      if (!id) {
        previewId = null;
        transitionProgress = 0;
        stateDirty = true;
        return null;
      }
      const match = PREVIEW_OPTIONS.find((p) => p.id === id);
      if (!match) return previewId;
      previewId = match.id;
      transitionProgress = 0;
      stateDirty = true;
      return previewId;
    }

    function setWindOverride(kmh) {
      if (kmh === null || kmh === undefined || kmh === "") {
        windOverrideKmh = null;
      } else {
        const n = Number(kmh);
        if (!Number.isFinite(n) || n < 0) return windOverrideKmh;
        windOverrideKmh = clamp(n, 0, 80);
      }
      transitionProgress = 0;
      stateDirty = true;
      return windOverrideKmh;
    }

    function resolve(ctx) {
      let target;
      if (previewId) {
        const pv = PREVIEW_OPTIONS.find((p) => p.id === previewId);
        const effWind = windOverrideKmh !== null ? windOverrideKmh : pv?.windKmh;
        target = pv
          ? composeAtmosphere(pv.period, pv.condition, effWind, 0.8)
          : clonePreset(PRESETS.clear);
      } else if (selected === "auto" && autoEnvironment && envData && !weatherSource) {
        const period = envData.time?.period || "day";
        const condition = envData.weather?.condition || "clear";
        const windKmh = windOverrideKmh !== null ? windOverrideKmh : envData.weather?.wind_speed_kmh;
        const intensity = envData.weather?.intensity ?? 0.65;
        target = composeAtmosphere(period, condition, windKmh, intensity);
      } else {
        const nextId = resolvePresetId(selected, ctx, weatherSource);
        target = clonePreset(PRESETS[nextId] || PRESETS.clear);
        if (windOverrideKmh !== null) applyWindCoupling(target, windOverrideKmh);
      }

      const nextKey = `${target.id}|${target.period}|${target.condition}|${Number(target.windKmh ?? 8).toFixed(1)}|${Number(target.windmillSpeedMul || 0).toFixed(2)}`;
      if (nextKey !== resolvedKey) {
        resolvedKey = nextKey;
        transitionProgress = 0;
        stateDirty = true;
      }
      return target;
    }

    function snap(ctx) {
      const target = resolve(ctx);
      cur = clonePreset(target);
      transitionProgress = 1;
      stateDirty = true;
      return syncCachedState();
    }

    function step(dt, ctx) {
      const target = resolve(ctx);
      if (transitionProgress >= 1 && !stateDirty && cachedState) {
        return cachedState;
      }
      const k = 1 - Math.exp(-4.5 * Math.max(0.004, dt));
      const targetNight = target.useNightBackdrop ? 1 : 0;

      cur.id = target.id;
      cur.period = target.period || cur.period;
      cur.condition = target.condition || cur.condition;
      cur.label = target.label;
      cur.icon = target.icon;
      cur.useNightBackdrop = target.useNightBackdrop;
      cur.nightAlpha = lerp(cur.nightAlpha, targetNight, k);
      lerpInPlace3(cur.tintColor, target.tintColor, k);
      cur.tintAlpha = lerp(cur.tintAlpha, target.tintAlpha, k);
      lerpInPlace4(cur.gradTop, target.gradTop, k);
      lerpInPlace4(cur.gradBottom, target.gradBottom, k);
      cur.sunRaysAlpha = lerp(cur.sunRaysAlpha, target.sunRaysAlpha, k);
      lerpInPlace3(cur.sunRayColor, target.sunRayColor || [255, 232, 168], k);
      cur.vignetteAlpha = lerp(cur.vignetteAlpha, target.vignetteAlpha, k);
      cur.cloudCover = lerp(cur.cloudCover, target.cloudCover ?? 0.28, k);
      lerpInPlace3(cur.cloudColor, target.cloudColor || [255, 253, 246], k);
      cur.fogAlpha = lerp(cur.fogAlpha, target.fogAlpha ?? 0, k);
      cur.frostAlpha = lerp(cur.frostAlpha, target.frostAlpha ?? 0, k);
      cur.starsAlpha = lerp(cur.starsAlpha, target.starsAlpha ?? 0, k);
      cur.moonAlpha = lerp(cur.moonAlpha, target.moonAlpha ?? 0, k);
      cur.lanternAlpha = lerp(cur.lanternAlpha, target.lanternAlpha ?? 0, k);
      cur.lightningEnabled = Boolean(target.lightningEnabled);
      cur.windKmh = lerp(cur.windKmh ?? 8, target.windKmh ?? 8, k);
      cur.windSpeed = lerp(cur.windSpeed, target.windSpeed, k);
      cur.windmillSpeedMul = lerp(cur.windmillSpeedMul, target.windmillSpeedMul, k);
      cur.grassAmp = lerp(cur.grassAmp ?? 0.25, target.grassAmp ?? 0.25, k);
      cur.grassLean = lerp(cur.grassLean ?? 0.1, target.grassLean ?? 0.1, k);
      cur.grassFreq = lerp(cur.grassFreq ?? 0.9, target.grassFreq ?? 0.9, k);
      cur.treeAmp = lerp(cur.treeAmp ?? 0.1, target.treeAmp ?? 0.1, k);
      cur.treeLean = lerp(cur.treeLean ?? 0.05, target.treeLean ?? 0.05, k);
      cur.treeFreq = lerp(cur.treeFreq ?? 0.7, target.treeFreq ?? 0.7, k);
      cur.cloudDriftMul = lerp(cur.cloudDriftMul, target.cloudDriftMul ?? target.windSpeed, k);
      cur.leafRate = lerp(cur.leafRate ?? 0, target.leafRate ?? 0, k);
      cur.particleMode = target.particleMode;
      cur.particleRate = lerp(cur.particleRate, target.particleRate, k);
      cur.ambientAnimated = target.ambientAnimated;

      const settled =
        Math.abs(cur.nightAlpha - targetNight) < 0.004 &&
        Math.abs(cur.tintAlpha - target.tintAlpha) < 0.003 &&
        Math.abs(cur.fogAlpha - (target.fogAlpha ?? 0)) < 0.004 &&
        Math.abs(cur.cloudCover - (target.cloudCover ?? 0.28)) < 0.008 &&
        Math.abs(cur.windSpeed - target.windSpeed) < 0.01 &&
        Math.abs((cur.windKmh ?? 8) - (target.windKmh ?? 8)) < 0.08 &&
        Math.abs((cur.windmillSpeedMul ?? 0) - (target.windmillSpeedMul ?? 0)) < 0.01;
      if (settled) {
        cur = clonePreset(target);
        transitionProgress = 1;
      } else {
        transitionProgress = Math.min(0.99, transitionProgress + dt);
      }
      return syncCachedState();
    }

    function getState() {
      return (stateDirty || !cachedState) ? syncCachedState() : cachedState;
    }

    return {
      setPreset,
      getPreset: () => selected,
      cyclePreset,
      setWeatherSource,
      setEnvironment,
      getEnvironment: () => envData,
      setAutoEnvironment,
      isAutoEnvironment: () => autoEnvironment,
      setPreview,
      getPreview: () => previewId,
      setWindOverride,
      getWindOverride: () => windOverrideKmh,
      resolve,
      snap,
      step,
      getState,
    };
  }

  const api = Object.freeze({
    PRESET_ORDER,
    PRESETS,
    PERIOD_META,
    CONDITION_META,
    PREVIEW_OPTIONS,
    WIND_PREVIEW_OPTIONS,
    classifyWindTier,
    computeWindCoupling,
    computeWindCssVars,
    composeAtmosphere,
    computeLocalFallbackEnvironment,
    advanceEnvironmentClock,
    resolvePresetId,
    createWeatherEngine,
  });

  global.ColliePastureWeather = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);

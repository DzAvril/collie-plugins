/* Skin-Aware Pasture Sound Engine (Custom Skin Audio > WebAudio Style Presets > Classic Pasture MP3, Default Muted):
   - Strictly muted by default; never fetches or plays audio without explicit user opt-in
   - Persists opt-in state in localStorage["collie.pasture.sound"]
   - Priority chain for every sound event (hero / sheep / jump / score / tumble / alert / whistle):
     1. Skin custom audio file (skin.json audio.files.<event>, lazy-fetched same-origin)
     2. Skin WebAudio synthesis preset (skin.json audio.preset: shanshui / arcade8bit / xianxia / moba / cartoon)
     3. Classic pasture original MP3 samples (./audio/sheep-baa.mp3, dog-bark.mp3, whistle.mp3) with synth fallback
   - Graceful fallback on fetch/decode errors; preserves mute gate, anti-spam cooldowns, and alert priority
*/
(function (global) {
  "use strict";

  const STORAGE_KEY = "collie.pasture.sound";
  const BGM_STORAGE_KEY = "collie.pasture.bgm";
  const BGM_LOOP_STORAGE_KEY = "collie.pasture.bgmLoop";
  const BGM_VOLUME_STORAGE_KEY = "collie.pasture.bgmVolume";
  const SFX_VOLUME_STORAGE_KEY = "collie.pasture.sfxVolume";
  const BGM_LOOP_MODES = Object.freeze(["playlist", "single"]);
  const DEFAULT_BGM_LOOP_MODE = "playlist";
  const DEFAULT_BGM_VOLUME = 0.20;
  const MIN_BGM_VOLUME = 0.05;
  const MAX_BGM_VOLUME = 0.50;
  const DEFAULT_BGM_FADE_MS = 480;
  const DEFAULT_BGM_DUCK_FACTOR = 0.55;
  const DEFAULT_BGM_DUCK_HOLD_MS = 650;
  const DEFAULT_BGM_DUCK_FADE_IN_MS = 80;
  const DEFAULT_BGM_DUCK_FADE_OUT_MS = 280;
  const DEFAULT_BGM_CROSSFADE_SEC = 3.5;
  const MAX_BGM_CROSSFADE_RATIO = 0.20;
  const DEFAULT_BGM_TRIM_THRESHOLD_RATIO = 0.40;
  const DEFAULT_BGM_TRIM_WINDOW_SEC = 0.05;
  const DEFAULT_BGM_TRIM_MAX_EDGE_SEC = 6.0;
  const MAX_BGM_DECODED_BUFFERS = 4;
  const DEFAULT_BAA_COOLDOWN_MS = 1800;
  const DEFAULT_BARK_COOLDOWN_MS = 2500;
  const DEFAULT_WHISTLE_COOLDOWN_MS = 1000;
  const DEFAULT_EVENT_COOLDOWN_MS = 2000;
  const DEFAULT_DOG_PRIORITY_SUPPRESS_MS = 2000;

  const AUDIO_URLS = Object.freeze({
    sheep: "./audio/sheep-baa.mp3",
    dog: "./audio/dog-bark.mp3",
    whistle: "./audio/whistle.mp3",
  });

  const AUDIO_PRESETS = Object.freeze([
    "shanshui",
    "arcade8bit",
    "xianxia",
    "moba",
    "cartoon",
  ]);
  const AUDIO_PRESET_SET = new Set(AUDIO_PRESETS);

  const AUDIO_EVENTS = Object.freeze([
    "hero",
    "sheep",
    "jump",
    "score",
    "tumble",
    "alert",
    "whistle",
  ]);
  const AUDIO_EVENT_SET = new Set(AUDIO_EVENTS);

  const EVENT_GAINS = Object.freeze({
    hero: 0.70,
    sheep: 0.66,
    jump: 0.64,
    score: 0.68,
    tumble: 0.70,
    alert: 0.72,
    whistle: 0.58,
  });

  const SAFE_AUDIO_EXT_RE = /\.(?:mp3|wav|ogg|m4a)$/i;
  const MAX_DECODED_BUFFERS = 32;
  const MAX_BGM_PLAYLIST_ITEMS = 20;
  const MAX_BGM_TITLE_LEN = 64;
  const MAX_SCORE_COMBO_ITEMS = 12;

  function isSafeAudioUrl(raw) {
    if (typeof raw !== "string") return false;
    const s = raw.trim();
    if (!s || s.length > 320) return false;
    if (s.startsWith("//")) return false;
    if (!(s.startsWith("./skins/") || s.startsWith("./audio/"))) return false;
    if (/[\s\x00-\x1f\\?#]/.test(s)) return false;
    if (!SAFE_AUDIO_EXT_RE.test(s)) return false;
    const parts = s.split("/");
    if (parts.some((p) => p === "..")) return false;
    return true;
  }

  function cleanBgmTitle(raw) {
    if (typeof raw !== "string") return "";
    return raw.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, MAX_BGM_TITLE_LEN);
  }

  function deriveTrackTitle(src, index) {
    if (typeof src === "string") {
      const base = src.split("/").pop() || "";
      const stem = base.replace(SAFE_AUDIO_EXT_RE, "").replace(/[-_]+/g, " ").trim();
      if (stem) return stem.slice(0, MAX_BGM_TITLE_LEN);
    }
    return `Track ${Math.max(1, (Number(index) || 0) + 1)}`;
  }

  function normalizeBgmPlaylist(src) {
    if (!src || typeof src !== "object") return Object.freeze([]);
    const rawEntries = [];
    if (Array.isArray(src.bgmPlaylist)) {
      rawEntries.push(...src.bgmPlaylist);
    }
    if (typeof src.bgm === "string" || (src.bgm && typeof src.bgm === "object" && !Array.isArray(src.bgm))) {
      rawEntries.push(src.bgm);
    } else if (Array.isArray(src.bgm)) {
      rawEntries.push(...src.bgm);
    }
    if (Array.isArray(src.bgmList)) {
      rawEntries.push(...src.bgmList);
    }
    const list = [];
    const seen = new Map();
    for (const entry of rawEntries) {
      let url = "";
      let title = "";
      if (typeof entry === "string") {
        url = entry.trim();
      } else if (entry && typeof entry === "object") {
        url = typeof entry.src === "string" ? entry.src.trim() : "";
        title = cleanBgmTitle(entry.title);
      } else {
        continue;
      }
      if (!isSafeAudioUrl(url)) continue;
      if (seen.has(url)) {
        const idx = seen.get(url);
        if (!list[idx].title && title) {
          list[idx] = { src: url, title };
        }
        continue;
      }
      if (list.length >= MAX_BGM_PLAYLIST_ITEMS) continue;
      seen.set(url, list.length);
      list.push({ src: url, title });
    }
    return Object.freeze(list.map((item) => Object.freeze(item)));
  }

  function clampBgmVolume(val) {
    if (typeof val !== "number" || !Number.isFinite(val)) return DEFAULT_BGM_VOLUME;
    return Math.round(Math.max(MIN_BGM_VOLUME, Math.min(MAX_BGM_VOLUME, val)) * 10000) / 10000;
  }

  function clamp01(val) {
    if (typeof val !== "number" || !Number.isFinite(val)) return 0;
    return Math.max(0, Math.min(1, val));
  }

  function normalizeBgmLoopMode(val) {
    if (typeof val === "string" && val.trim().toLowerCase() === "single") {
      return "single";
    }
    return DEFAULT_BGM_LOOP_MODE;
  }

  function createEqualPowerCurves(samples) {
    const count = Math.max(2, Math.min(2048, Math.floor(Number(samples) || 64)));
    const fadeIn = new Float32Array(count);
    const fadeOut = new Float32Array(count);
    const denom = count - 1;
    for (let i = 0; i < count; i += 1) {
      const u = i / denom;
      fadeIn[i] = Math.sin(u * Math.PI * 0.5);
      fadeOut[i] = Math.cos(u * Math.PI * 0.5);
    }
    fadeIn[0] = 0;
    fadeIn[count - 1] = 1;
    fadeOut[0] = 1;
    fadeOut[count - 1] = 0;
    return { fadeIn, fadeOut };
  }

  function analyzeLoopBounds(audioBuffer, opts) {
    const cfg = opts || {};
    const desiredCrossfade = Math.max(0, Number(cfg.crossfadeSec ?? DEFAULT_BGM_CROSSFADE_SEC) || 0);
    const thresholdRatio = clamp01(Number(cfg.thresholdRatio ?? DEFAULT_BGM_TRIM_THRESHOLD_RATIO));
    const windowSec = Math.max(0.01, Number(cfg.windowSec ?? DEFAULT_BGM_TRIM_WINDOW_SEC) || DEFAULT_BGM_TRIM_WINDOW_SEC);
    const maxEdgeSec = Math.max(0.5, Number(cfg.maxEdgeSec ?? DEFAULT_BGM_TRIM_MAX_EDGE_SEC) || DEFAULT_BGM_TRIM_MAX_EDGE_SEC);

    const sr = Number(audioBuffer && audioBuffer.sampleRate) || 0;
    const len = Number(audioBuffer && audioBuffer.length) || 0;
    const dur = (audioBuffer && typeof audioBuffer.duration === "number" && Number.isFinite(audioBuffer.duration) && audioBuffer.duration > 0)
      ? audioBuffer.duration
      : (sr > 0 && len > 0 ? len / sr : 0);

    if (!audioBuffer || dur <= 0) {
      return {
        duration: 0,
        trimStart: 0,
        trimEnd: 0,
        effectiveSpan: 0,
        crossfadeSec: 0,
        steadyRms: 0,
        threshold: 0,
        trimmed: false,
      };
    }

    const fallbackCrossfade = dur >= 1.0 ? Math.min(desiredCrossfade, dur * MAX_BGM_CROSSFADE_RATIO) : 0;
    if (dur < 4.0 || sr <= 0 || len <= 0 || typeof audioBuffer.getChannelData !== "function") {
      return {
        duration: dur,
        trimStart: 0,
        trimEnd: dur,
        effectiveSpan: dur,
        crossfadeSec: fallbackCrossfade,
        steadyRms: 0,
        threshold: 0,
        trimmed: false,
      };
    }

    const numChannels = Math.max(1, Math.min(2, Number(audioBuffer.numberOfChannels) || 1));
    const channels = [];
    for (let ch = 0; ch < numChannels; ch += 1) {
      try {
        const data = audioBuffer.getChannelData(ch);
        if (data && data.length > 0) channels.push(data);
      } catch (_) { /* ignore */ }
    }
    if (channels.length === 0) {
      return {
        duration: dur,
        trimStart: 0,
        trimEnd: dur,
        effectiveSpan: dur,
        crossfadeSec: fallbackCrossfade,
        steadyRms: 0,
        threshold: 0,
        trimmed: false,
      };
    }

    const sampleLen = Math.min(len, channels[0].length);
    const winSamples = Math.max(1, Math.floor(sr * windowSec));
    const numWindows = Math.max(1, Math.floor(sampleLen / winSamples));
    const stride = Math.max(1, Math.floor(winSamples / 128));
    const rmsArr = new Float32Array(numWindows);

    for (let w = 0; w < numWindows; w += 1) {
      const start = w * winSamples;
      const end = Math.min(sampleLen, start + winSamples);
      let sumSq = 0;
      let count = 0;
      for (let i = start; i < end; i += stride) {
        for (let c = 0; c < channels.length; c += 1) {
          const s = channels[c][i];
          sumSq += s * s;
          count += 1;
        }
      }
      rmsArr[w] = count > 0 ? Math.sqrt(sumSq / count) : 0;
    }

    // Estimate steady-state loudness from interior 15%..85% (60th percentile)
    const midStart = Math.floor(numWindows * 0.15);
    const midEnd = Math.max(midStart + 1, Math.ceil(numWindows * 0.85));
    const interior = Array.from(rmsArr.subarray(midStart, midEnd));
    interior.sort((a, b) => a - b);
    const steadyRms = interior[Math.min(interior.length - 1, Math.floor(interior.length * 0.60))] || 0;

    if (steadyRms <= 1e-5) {
      return {
        duration: dur,
        trimStart: 0,
        trimEnd: dur,
        effectiveSpan: dur,
        crossfadeSec: fallbackCrossfade,
        steadyRms,
        threshold: 0,
        trimmed: false,
      };
    }

    const threshold = steadyRms * (thresholdRatio > 0 ? thresholdRatio : DEFAULT_BGM_TRIM_THRESHOLD_RATIO);
    const maxEdgeWins = Math.min(
      Math.floor(numWindows * 0.25),
      Math.ceil(maxEdgeSec / windowSec)
    );

    let startWin = 0;
    for (let w = 0; w <= maxEdgeWins; w += 1) {
      if (rmsArr[w] >= threshold && (w + 1 >= numWindows || rmsArr[w + 1] >= threshold)) {
        startWin = w;
        break;
      }
    }

    let endWin = numWindows - 1;
    const minEndWin = Math.max(startWin + 2, numWindows - 1 - maxEdgeWins);
    for (let w = numWindows - 1; w >= minEndWin; w -= 1) {
      if (rmsArr[w] >= threshold && (w - 1 < 0 || rmsArr[w - 1] >= threshold)) {
        endWin = w;
        break;
      }
    }

    let trimStart = Math.max(0, Math.min(dur * 0.25, startWin * windowSec));
    let trimEnd = Math.min(dur, Math.max(trimStart + 0.5, (endWin + 1) * windowSec));
    let effectiveSpan = trimEnd - trimStart;

    const minSafeSpan = Math.min(dur, Math.max(2.0, dur * 0.5));
    if (effectiveSpan < minSafeSpan) {
      trimStart = 0;
      trimEnd = dur;
      effectiveSpan = dur;
    }

    const maxCrossfade = effectiveSpan * MAX_BGM_CROSSFADE_RATIO;
    let crossfadeSec = Math.min(desiredCrossfade, maxCrossfade);
    if (effectiveSpan < 1.0) {
      crossfadeSec = 0;
    } else {
      crossfadeSec = Math.max(0.05, Math.min(crossfadeSec, Math.max(0.05, effectiveSpan - 0.2)));
    }

    return {
      duration: dur,
      trimStart: Math.round(trimStart * 1000) / 1000,
      trimEnd: Math.round(trimEnd * 1000) / 1000,
      effectiveSpan: Math.round(effectiveSpan * 1000) / 1000,
      crossfadeSec: Math.round(crossfadeSec * 1000) / 1000,
      steadyRms,
      threshold,
      trimmed: trimStart > 0.001 || trimEnd < dur - 0.001,
    };
  }

  function normalizeSkinAudio(raw) {
    if (!raw || typeof raw !== "object") return null;
    const src = (raw.audio && typeof raw.audio === "object") ? raw.audio : raw;
    const presetRaw = typeof src.preset === "string" ? src.preset.trim().toLowerCase() : "";
    const preset = AUDIO_PRESET_SET.has(presetRaw) ? presetRaw : null;
    const files = {};
    if (src.files && typeof src.files === "object") {
      for (const [k, v] of Object.entries(src.files)) {
        const nk = typeof k === "string" ? k.trim().toLowerCase() : "";
        if (!AUDIO_EVENT_SET.has(nk)) continue;
        if (isSafeAudioUrl(v)) {
          files[nk] = v.trim();
        }
      }
    }
    const scoreCombo = [];
    if (Array.isArray(src.scoreCombo)) {
      for (const item of src.scoreCombo) {
        if (scoreCombo.length >= MAX_SCORE_COMBO_ITEMS) break;
        if (isSafeAudioUrl(item)) {
          scoreCombo.push(item.trim());
        }
      }
    }
    const bgmPlaylist = normalizeBgmPlaylist(src);
    const bgm = bgmPlaylist.length > 0 ? bgmPlaylist[0].src : null;
    const bgmVolume = clampBgmVolume(src.bgmVolume);
    if (!preset && Object.keys(files).length === 0 && scoreCombo.length === 0 && !bgm) return null;
    return Object.freeze({
      preset,
      files: Object.freeze(files),
      scoreCombo: Object.freeze(scoreCombo),
      bgm,
      bgmPlaylist,
      bgmVolume,
    });
  }

  function rampExp(param, value, endTime) {
    if (!param) return;
    if (typeof param.exponentialRampToValueAtTime === "function") {
      param.exponentialRampToValueAtTime(Math.max(0.0001, value), endTime);
    } else if (typeof param.setValueAtTime === "function") {
      param.setValueAtTime(value, endTime);
    }
  }

  function rampLin(param, value, endTime) {
    if (!param) return;
    if (typeof param.linearRampToValueAtTime === "function") {
      param.linearRampToValueAtTime(value, endTime);
    } else if (typeof param.setValueAtTime === "function") {
      param.setValueAtTime(value, endTime);
    }
  }

  function setVal(param, value, atTime) {
    if (param && typeof param.setValueAtTime === "function") {
      param.setValueAtTime(value, atTime);
    }
  }

  function createSoundEngine(opts) {
    const cfg = opts || {};
    const storage = cfg.storage !== undefined
      ? cfg.storage
      : (typeof localStorage !== "undefined" ? localStorage : null);
    const nowFn = typeof cfg.now === "function" ? cfg.now : () => Date.now();
    const fetchFn = typeof cfg.fetch === "function"
      ? cfg.fetch
      : (typeof fetch === "function" ? fetch.bind(global) : null);
    const baaCooldownMs = Number(cfg.baaCooldownMs ?? DEFAULT_BAA_COOLDOWN_MS);
    const barkCooldownMs = Number(cfg.barkCooldownMs ?? DEFAULT_BARK_COOLDOWN_MS);
    const whistleCooldownMs = Number(cfg.whistleCooldownMs ?? DEFAULT_WHISTLE_COOLDOWN_MS);
    const eventCooldownMs = Number(cfg.eventCooldownMs ?? DEFAULT_EVENT_COOLDOWN_MS);
    const dogPrioritySuppressMs = Number(cfg.dogPrioritySuppressMs ?? DEFAULT_DOG_PRIORITY_SUPPRESS_MS);
    const bgmFadeMs = Math.max(0, Number(cfg.bgmFadeMs ?? DEFAULT_BGM_FADE_MS) || 0);
    const bgmCrossfadeSec = Math.max(0.1, Number(cfg.bgmCrossfadeSec ?? DEFAULT_BGM_CROSSFADE_SEC) || DEFAULT_BGM_CROSSFADE_SEC);
    const bgmDuckFactor = clamp01(Number(cfg.bgmDuckFactor ?? DEFAULT_BGM_DUCK_FACTOR));
    const bgmDuckHoldMs = Math.max(50, Number(cfg.bgmDuckHoldMs ?? DEFAULT_BGM_DUCK_HOLD_MS) || DEFAULT_BGM_DUCK_HOLD_MS);
    const bgmDuckFadeInMs = Math.max(0, Number(cfg.bgmDuckFadeInMs ?? DEFAULT_BGM_DUCK_FADE_IN_MS) || 0);
    const bgmDuckFadeOutMs = Math.max(0, Number(cfg.bgmDuckFadeOutMs ?? DEFAULT_BGM_DUCK_FADE_OUT_MS) || 0);
    const bgmEqualPowerCurves = createEqualPowerCurves(64);
    const winObj = cfg.window !== undefined ? cfg.window : (typeof window !== "undefined" ? window : null);
    const docObj = cfg.document !== undefined ? cfg.document : (typeof document !== "undefined" ? document : null);
    const setTimerFn = typeof cfg.setTimeout === "function" ? cfg.setTimeout : setTimeout;
    const clearTimerFn = typeof cfg.clearTimeout === "function" ? cfg.clearTimeout : clearTimeout;
    const setIntervalFn = typeof cfg.setInterval === "function" ? cfg.setInterval : setInterval;
    const clearIntervalFn = typeof cfg.clearInterval === "function" ? cfg.clearInterval : clearInterval;
    const randomFn = typeof cfg.random === "function" ? cfg.random : Math.random;

    let enabled = false;
    try {
      if (storage && storage.getItem(STORAGE_KEY) === "1") {
        enabled = true;
      }
    } catch (_) {
      enabled = false;
    }

    let bgmEnabled = false;
    try {
      if (storage) {
        const rawBgmPref = storage.getItem(BGM_STORAGE_KEY);
        if (rawBgmPref === "1" || rawBgmPref === "true") {
          bgmEnabled = true;
        }
      }
    } catch (_) {
      bgmEnabled = false;
    }

    let bgmLoopMode = DEFAULT_BGM_LOOP_MODE;
    try {
      if (storage) {
        bgmLoopMode = normalizeBgmLoopMode(storage.getItem(BGM_LOOP_STORAGE_KEY));
      }
    } catch (_) {
      bgmLoopMode = DEFAULT_BGM_LOOP_MODE;
    }

    let bgmVolumeScale = 1.0;
    try {
      if (storage) {
        const rawBv = storage.getItem(BGM_VOLUME_STORAGE_KEY);
        if (rawBv !== null && rawBv !== "") {
          const n = Number(rawBv);
          if (Number.isFinite(n)) {
            bgmVolumeScale = clamp01(n > 1 ? n / 100 : n);
          }
        }
      }
    } catch (_) {
      bgmVolumeScale = 1.0;
    }

    let sfxVolumeScale = 1.0;
    try {
      if (storage) {
        const rawSv = storage.getItem(SFX_VOLUME_STORAGE_KEY);
        if (rawSv !== null && rawSv !== "") {
          const n = Number(rawSv);
          if (Number.isFinite(n)) {
            sfxVolumeScale = clamp01(n > 1 ? n / 100 : n);
          }
        }
      }
    } catch (_) {
      sfxVolumeScale = 1.0;
    }

    let activeSkinAudio = normalizeSkinAudio(cfg.skinAudio || null);
    let audioCtx = null;
    let noiseBuffer = null;
    let lastBaaAt = -Infinity;
    let lastBarkAt = -Infinity;
    let lastWhistleAt = -Infinity;
    let lastDogPriorityAt = -Infinity;
    const lastEventAt = new Map();
    let activeSheepSource = null;
    let activeScoreComboSource = null;
    let activeScoreComboGain = null;
    let scoreComboPlaySeq = 0;
    let unlockBound = false;
    let visibilityBound = false;

    // BGM runtime state (strictly lazy: zero Audio elements or fetches while bgmEnabled === false,
    // and only the single currently playing track is ever loaded for multi-track playlists)
    let bgmEl = null;
    let bgmUrl = null;
    let bgmPlaylistKey = "";
    let bgmBag = [];
    let bgmCurrentIndex = -1;
    let bgmLastPlayedSrc = null;
    let bgmEndedCleanup = null;
    let bgmTargetBaseVolume = DEFAULT_BGM_VOLUME;
    let bgmPlaying = false;
    let bgmDucked = false;
    let bgmPendingUnlock = false;
    let bgmHiddenPaused = false;
    let bgmDuckTimer = null;
    let bgmDuckUntil = 0;
    let bgmMasterGain = null;
    let bgmMasterGainCtx = null;
    let bgmSeamlessSession = null;
    let bgmSeamlessSeq = 0;
    let bgmSavedOffset = 0;
    let bgmSavedOffsetUrl = null;
    const bgmDecodedCache = new Map(); // url -> { buffer, bounds }
    const bgmLoadingPromises = new Map(); // url -> Promise<{ buffer, bounds } | null>
    const bgmDecodeFailedUrls = new Set();
    const bgmFadeTimers = new WeakMap();
    const bgmListeners = new Set();

    function shouldLoopSingleTrack(playlist) {
      const pl = playlist || getActivePlaylist();
      return bgmLoopMode === "single" || pl.length === 1;
    }

    function getActivePlaylist() {
      return (activeSkinAudio && Array.isArray(activeSkinAudio.bgmPlaylist))
        ? activeSkinAudio.bgmPlaylist
        : [];
    }

    function getPlaylistKey(playlist) {
      if (!playlist || playlist.length === 0) return "";
      return playlist.map((item) => item.src).join("\n");
    }

    function refillBgmBag(len, avoidIndex) {
      const bag = [];
      for (let i = 0; i < len; i += 1) bag.push(i);
      for (let i = bag.length - 1; i > 0; i -= 1) {
        const r = Number(randomFn());
        const clamped = Number.isFinite(r) ? Math.max(0, Math.min(0.999999999, r)) : 0;
        const j = Math.floor(clamped * (i + 1));
        const tmp = bag[i];
        bag[i] = bag[j];
        bag[j] = tmp;
      }
      // Next track is popped from the end; avoid immediate repeat across round boundary
      if (len > 1 && avoidIndex >= 0 && avoidIndex < len && bag[bag.length - 1] === avoidIndex) {
        const tmp = bag[bag.length - 1];
        bag[bag.length - 1] = bag[0];
        bag[0] = tmp;
      }
      return bag;
    }

    function pickNextTrackIndex(playlist, avoidSrc) {
      const len = playlist.length;
      if (len <= 0) return -1;
      if (len === 1) return 0;
      bgmBag = bgmBag.filter((i) => Number.isInteger(i) && i >= 0 && i < len);
      const avoidIdx = (bgmCurrentIndex >= 0 && bgmCurrentIndex < len)
        ? bgmCurrentIndex
        : (avoidSrc ? playlist.findIndex((t) => t.src === avoidSrc) : -1);
      if (bgmBag.length === 0) {
        bgmBag = refillBgmBag(len, avoidIdx);
      }
      let nextIdx = bgmBag.pop();
      if (nextIdx === avoidIdx && bgmBag.length > 0) {
        bgmBag.unshift(nextIdx);
        nextIdx = bgmBag.pop();
      }
      return nextIdx;
    }

    function detachBgmEnded() {
      if (typeof bgmEndedCleanup === "function") {
        const fn = bgmEndedCleanup;
        bgmEndedCleanup = null;
        try { fn(); } catch (_) { /* ignore */ }
      }
    }

    function attachBgmEnded(el, targetUrl) {
      detachBgmEnded();
      if (!el) return;
      const onEnded = () => {
        if (el !== bgmEl || bgmUrl !== targetUrl || !bgmEnabled || isDocumentHidden()) return;
        const pl = getActivePlaylist();
        if (pl.length <= 1) return;
        advanceBgmTrack(false);
      };
      if (typeof el.addEventListener === "function") {
        el.addEventListener("ended", onEnded);
        bgmEndedCleanup = () => {
          try {
            if (typeof el.removeEventListener === "function") {
              el.removeEventListener("ended", onEnded);
            }
          } catch (_) { /* ignore */ }
        };
      } else {
        el.onended = onEnded;
        bgmEndedCleanup = () => {
          if (el.onended === onEnded) el.onended = null;
        };
      }
    }

    function notifyBgmChange() {
      if (!bgmListeners.size) return;
      const snap = getBgmState();
      for (const fn of bgmListeners) {
        try { fn(snap); } catch (_) { /* ignore */ }
      }
    }

    function isDocumentHidden() {
      if (!docObj) return false;
      return Boolean(docObj.hidden || docObj.visibilityState === "hidden");
    }

    function createBgmAudioElement(url, shouldLoop) {
      if (typeof cfg.createAudio === "function") {
        return cfg.createAudio(url);
      }
      const AudioCtor = cfg.Audio || (typeof Audio === "function" ? Audio : null);
      if (!AudioCtor) return null;
      const el = new AudioCtor();
      el.loop = Boolean(shouldLoop);
      el.preload = "auto";
      el.src = url;
      return el;
    }

    function cancelFade(el) {
      if (!el || typeof el !== "object") return;
      const timerId = bgmFadeTimers.get(el);
      if (timerId !== undefined) {
        clearIntervalFn(timerId);
        bgmFadeTimers.delete(el);
      }
    }

    function fadeAudioVolume(el, targetVol, durationMs, onDone) {
      if (!el || typeof el !== "object") {
        if (typeof onDone === "function") onDone();
        return;
      }
      cancelFade(el);
      const dst = clamp01(targetVol);
      const start = clamp01(typeof el.volume === "number" ? el.volume : 0);
      if (durationMs <= 0 || Math.abs(dst - start) < 0.002) {
        try { el.volume = dst; } catch (_) { /* ignore */ }
        if (typeof onDone === "function") onDone();
        return;
      }
      const stepMs = 25;
      const totalSteps = Math.max(1, Math.round(durationMs / stepMs));
      let step = 0;
      const id = setIntervalFn(() => {
        step += 1;
        const t = Math.min(1, step / totalSteps);
        const nextVol = clamp01(start + (dst - start) * t);
        try { el.volume = nextVol; } catch (_) { /* ignore */ }
        if (step >= totalSteps) {
          cancelFade(el);
          if (typeof onDone === "function") onDone();
        }
      }, stepMs);
      bgmFadeTimers.set(el, id);
    }

    function getEffectiveBgmVolume() {
      const base = clampBgmVolume(bgmTargetBaseVolume);
      const scaled = clamp01(base * bgmVolumeScale);
      return bgmDucked ? clamp01(scaled * bgmDuckFactor) : scaled;
    }

    function fadeOutAndPauseElement(el, durationMs, disposeAfter) {
      if (!el) return;
      fadeAudioVolume(el, 0, durationMs, () => {
        try {
          if (typeof el.pause === "function") el.pause();
        } catch (_) { /* ignore */ }
        if (disposeAfter && el !== bgmEl) {
          try {
            el.src = "";
            if (typeof el.load === "function") el.load();
          } catch (_) { /* ignore */ }
        }
      });
    }

    function clearDuckTimer() {
      if (bgmDuckTimer !== null) {
        clearTimerFn(bgmDuckTimer);
        bgmDuckTimer = null;
      }
    }

    function getBgmAudioCtx() {
      if (!bgmEnabled) return null;
      const Ctor = cfg.AudioContext
        || (typeof window !== "undefined" && (window.AudioContext || window.webkitAudioContext))
        || null;
      if (!Ctor) return null;
      try {
        if (!audioCtx) audioCtx = new Ctor();
        if (
          typeof audioCtx.decodeAudioData !== "function"
          || typeof audioCtx.createBufferSource !== "function"
          || typeof audioCtx.createGain !== "function"
        ) {
          return null;
        }
        return audioCtx;
      } catch (_) {
        return null;
      }
    }

    function canUseSeamlessWebAudio() {
      if (!fetchFn) return false;
      const Ctor = cfg.AudioContext
        || (typeof window !== "undefined" && (window.AudioContext || window.webkitAudioContext))
        || null;
      if (!Ctor) return false;
      if (audioCtx) {
        return (
          typeof audioCtx.decodeAudioData === "function"
          && typeof audioCtx.createBufferSource === "function"
          && typeof audioCtx.createGain === "function"
        );
      }
      return true;
    }

    function getCachedBgmEntry(url) {
      if (!bgmDecodedCache.has(url)) return null;
      const entry = bgmDecodedCache.get(url);
      bgmDecodedCache.delete(url);
      bgmDecodedCache.set(url, entry);
      return entry;
    }

    function putCachedBgmEntry(url, entry) {
      if (!url || !entry) return;
      if (bgmDecodedCache.has(url)) bgmDecodedCache.delete(url);
      bgmDecodedCache.set(url, entry);
      while (bgmDecodedCache.size > MAX_BGM_DECODED_BUFFERS) {
        const oldest = bgmDecodedCache.keys().next().value;
        if (oldest === undefined) break;
        bgmDecodedCache.delete(oldest);
      }
    }

    function loadBgmDecodedEntry(ctx, url) {
      if (!bgmEnabled || !url || !ctx || !fetchFn || typeof ctx.decodeAudioData !== "function") {
        return Promise.resolve(null);
      }
      const cached = getCachedBgmEntry(url);
      if (cached) return Promise.resolve(cached);
      if (bgmDecodeFailedUrls.has(url)) return Promise.resolve(null);
      if (bgmLoadingPromises.has(url)) return bgmLoadingPromises.get(url);

      const p = Promise.resolve()
        .then(() => fetchFn(url, { credentials: "same-origin", cache: "default" }))
        .then((res) => {
          if (!res || !res.ok) throw new Error("bgm fetch failed");
          return res.arrayBuffer();
        })
        .then((arr) => ctx.decodeAudioData(arr))
        .then((buffer) => {
          if (!buffer) throw new Error("bgm decode empty");
          const bounds = analyzeLoopBounds(buffer, { crossfadeSec: bgmCrossfadeSec });
          const entry = { buffer, bounds };
          putCachedBgmEntry(url, entry);
          bgmLoadingPromises.delete(url);
          return entry;
        })
        .catch(() => {
          bgmDecodeFailedUrls.add(url);
          bgmLoadingPromises.delete(url);
          return null;
        });

      bgmLoadingPromises.set(url, p);
      return p;
    }

    function ensureBgmMasterGain(ctx) {
      if (!ctx || typeof ctx.createGain !== "function") return null;
      if (!bgmMasterGain || bgmMasterGainCtx !== ctx) {
        try {
          if (bgmMasterGain && typeof bgmMasterGain.disconnect === "function") {
            bgmMasterGain.disconnect();
          }
        } catch (_) { /* ignore */ }
        bgmMasterGain = ctx.createGain();
        bgmMasterGainCtx = ctx;
        const vol = getEffectiveBgmVolume();
        try {
          if (bgmMasterGain.gain) {
            if (typeof bgmMasterGain.gain.setValueAtTime === "function") {
              bgmMasterGain.gain.setValueAtTime(vol, Number(ctx.currentTime) || 0);
            }
            bgmMasterGain.gain.value = vol;
          }
          if (typeof bgmMasterGain.connect === "function" && ctx.destination) {
            bgmMasterGain.connect(ctx.destination);
          }
        } catch (_) { /* ignore */ }
      }
      return bgmMasterGain;
    }

    function rampAudioParam(ctx, param, targetVal, durationMs) {
      if (!param) return;
      const dst = clamp01(targetVal);
      const nowCtx = (ctx && typeof ctx.currentTime === "number" && Number.isFinite(ctx.currentTime))
        ? ctx.currentTime
        : 0;
      const durSec = Math.max(0, (Number(durationMs) || 0) / 1000);
      try {
        if (typeof param.cancelScheduledValues === "function") {
          param.cancelScheduledValues(nowCtx);
        }
        const cur = (typeof param.value === "number" && Number.isFinite(param.value))
          ? clamp01(param.value)
          : dst;
        if (durSec <= 0.002 || typeof param.linearRampToValueAtTime !== "function") {
          if (typeof param.setValueAtTime === "function") {
            param.setValueAtTime(dst, nowCtx);
          }
          param.value = dst;
        } else {
          if (typeof param.setValueAtTime === "function") {
            param.setValueAtTime(cur, nowCtx);
          }
          param.linearRampToValueAtTime(dst, nowCtx + durSec);
          param.value = dst;
        }
      } catch (_) {
        try { param.value = dst; } catch (__) { /* ignore */ }
      }
    }

    function rampBgmMasterGain(targetVol, durationMs) {
      if (!bgmMasterGain || !bgmMasterGain.gain) return;
      rampAudioParam(bgmMasterGainCtx || audioCtx, bgmMasterGain.gain, targetVol, durationMs);
    }

    function applyGainCurve(param, curve, startTime, durationSec) {
      if (!param || !curve || curve.length < 2) return;
      const dur = Math.max(0.01, Number(durationSec) || 0.01);
      try {
        if (typeof param.setValueCurveAtTime === "function") {
          param.setValueCurveAtTime(curve, startTime, dur);
          return;
        }
      } catch (_) { /* fall through */ }
      try {
        if (typeof param.setValueAtTime === "function") {
          param.setValueAtTime(curve[0], startTime);
        }
        if (typeof param.linearRampToValueAtTime === "function") {
          param.linearRampToValueAtTime(curve[curve.length - 1], startTime + dur);
        }
      } catch (_) { /* ignore */ }
    }

    function disposeSeamlessNodesNow(session) {
      if (!session || session.disposed) return;
      session.disposed = true;
      session.stopping = true;
      if (session.loopTimer !== null) {
        clearTimerFn(session.loopTimer);
        session.loopTimer = null;
      }
      if (session.cleanupTimer !== null) {
        clearTimerFn(session.cleanupTimer);
        session.cleanupTimer = null;
      }
      for (const entry of [...session.nodes]) {
        try {
          if (entry.source) {
            entry.source.onended = null;
            if (typeof entry.source.stop === "function") entry.source.stop();
            if (typeof entry.source.disconnect === "function") entry.source.disconnect();
          }
        } catch (_) { /* ignore */ }
        try {
          if (entry.gain && typeof entry.gain.disconnect === "function") {
            entry.gain.disconnect();
          }
        } catch (_) { /* ignore */ }
        session.nodes.delete(entry);
      }
      session.activeSource = null;
      try {
        if (session.sessionGain && typeof session.sessionGain.disconnect === "function") {
          session.sessionGain.disconnect();
        }
      } catch (_) { /* ignore */ }
    }

    function unrefTimer(id) {
      if (id && typeof id === "object" && typeof id.unref === "function") {
        try { id.unref(); } catch (_) { /* ignore */ }
      }
      return id;
    }

    function stopSeamlessSession(session, fadeOutMs) {
      if (!session || session.disposed) return;
      session.stopping = true;
      if (session.loopTimer !== null) {
        clearTimerFn(session.loopTimer);
        session.loopTimer = null;
      }
      if (session === bgmSeamlessSession) {
        bgmSeamlessSession = null;
      }
      const fadeMs = Math.max(0, Number(fadeOutMs) || 0);
      if (fadeMs > 0 && session.sessionGain && session.sessionGain.gain && session.ctx && session.ctx.state !== "suspended") {
        rampAudioParam(session.ctx, session.sessionGain.gain, 0, fadeMs);
        session.cleanupTimer = unrefTimer(setTimerFn(() => {
          session.cleanupTimer = null;
          disposeSeamlessNodesNow(session);
        }, fadeMs + 60));
      } else {
        disposeSeamlessNodesNow(session);
      }
    }

    function estimateSeamlessOffset(session) {
      if (!session || !session.ctx || !session.bounds) return 0;
      const nowCtx = Number(session.ctx.currentTime) || 0;
      const elapsed = Math.max(0, nowCtx - (session.activeStartCtxTime || 0));
      const raw = (session.activeStartOffset || 0) + elapsed;
      const maxOffset = Math.max(0, session.bounds.trimEnd - session.bounds.crossfadeSec - 0.5);
      if (maxOffset <= 0) return 0;
      return Math.max(0, Math.min(maxOffset, raw));
    }

    function scheduleSeamlessPass(session, startCtxTime, startOffset, isFirstPass, fadeInSec) {
      if (!session || session.disposed || session.stopping || session !== bgmSeamlessSession) return null;
      const ctx = session.ctx;
      const bounds = session.bounds;
      if (!ctx || !bounds || !session.buffer) return null;

      const source = ctx.createBufferSource();
      const trackGain = ctx.createGain();
      source.buffer = session.buffer;
      if (typeof source.connect === "function") source.connect(trackGain);
      if (typeof trackGain.connect === "function") trackGain.connect(session.sessionGain);

      const entry = { source, gain: trackGain };
      session.nodes.add(entry);
      source.onended = () => {
        try { if (typeof source.disconnect === "function") source.disconnect(); } catch (_) { /* ignore */ }
        try { if (typeof trackGain.disconnect === "function") trackGain.disconnect(); } catch (_) { /* ignore */ }
        session.nodes.delete(entry);
        if (session.activeSource === source) session.activeSource = null;
      };

      const xfade = Math.max(0, bounds.crossfadeSec || 0);
      const playUntil = Math.max(0.2, bounds.trimEnd || bounds.duration || 0.2);
      const safeOffset = Math.max(0, Math.min(Number(startOffset) || 0, Math.max(0, playUntil - xfade - 0.1)));
      const bodyDur = Math.max(0.1, playUntil - safeOffset - xfade);
      const crossfadeAt = startCtxTime + bodyDur;
      const stopAt = crossfadeAt + xfade + 0.06;

      if (trackGain.gain) {
        if (isFirstPass) {
          const maxFi = Math.max(0, bodyDur - 0.02);
          const fi = Math.min(maxFi, Math.max(0, Number(fadeInSec) || 0));
          if (fi > 0.005) {
            setVal(trackGain.gain, 0, startCtxTime);
            rampLin(trackGain.gain, 1, startCtxTime + fi);
          } else {
            setVal(trackGain.gain, 1, startCtxTime);
          }
        } else if (xfade > 0.005) {
          setVal(trackGain.gain, 0, startCtxTime);
          applyGainCurve(trackGain.gain, bgmEqualPowerCurves.fadeIn, startCtxTime, xfade);
        } else {
          setVal(trackGain.gain, 1, startCtxTime);
        }

        if (xfade > 0.005) {
          applyGainCurve(trackGain.gain, bgmEqualPowerCurves.fadeOut, crossfadeAt, xfade);
        } else {
          setVal(trackGain.gain, 0, crossfadeAt);
        }
      }

      try {
        source.start(startCtxTime, safeOffset);
        if (typeof source.stop === "function") {
          source.stop(stopAt);
        }
      } catch (_) {
        session.nodes.delete(entry);
        return null;
      }

      session.activeSource = source;
      session.activeStartCtxTime = startCtxTime;
      session.activeStartOffset = safeOffset;
      session.nextCrossfadeCtxTime = crossfadeAt;
      session.passCount += 1;

      const nowCtx = Number(ctx.currentTime) || 0;
      const leadSec = Math.min(1.5, Math.max(0.2, xfade * 0.5));
      const delayMs = Math.max(20, Math.round((crossfadeAt - nowCtx - leadSec) * 1000));
      session.loopTimer = unrefTimer(setTimerFn(() => {
        session.loopTimer = null;
        if (session.disposed || session.stopping || session !== bgmSeamlessSession) return;
        const liveNow = Number(ctx.currentTime) || 0;
        const nextStart = Math.max(liveNow + 0.02, crossfadeAt);
        scheduleSeamlessPass(session, nextStart, bounds.trimStart, false, 0);
      }, delayMs));

      return entry;
    }

    function launchSeamlessSession(ctx, url, entry, fadeOutMs, initialOffset) {
      if (!ctx || !entry || !entry.buffer) return false;
      const master = ensureBgmMasterGain(ctx);
      if (!master) return false;
      rampBgmMasterGain(getEffectiveBgmVolume(), 0);

      // Smoothly cross-fade out any previous element or previous seamless session
      if (bgmEl) {
        detachBgmEnded();
        const prevEl = bgmEl;
        bgmEl = null;
        fadeOutAndPauseElement(prevEl, fadeOutMs, true);
      }
      if (bgmSeamlessSession) {
        stopSeamlessSession(bgmSeamlessSession, fadeOutMs);
      }

      const sessionGain = ctx.createGain();
      const nowCtx = Number(ctx.currentTime) || 0;
      if (sessionGain.gain) {
        setVal(sessionGain.gain, 1, nowCtx);
        sessionGain.gain.value = 1;
      }
      if (typeof sessionGain.connect === "function") {
        sessionGain.connect(master);
      }

      const session = {
        id: ++bgmSeamlessSeq,
        ctx,
        url,
        buffer: entry.buffer,
        bounds: entry.bounds,
        sessionGain,
        nodes: new Set(),
        loopTimer: null,
        cleanupTimer: null,
        activeSource: null,
        activeStartCtxTime: nowCtx + 0.02,
        activeStartOffset: initialOffset || 0,
        nextCrossfadeCtxTime: 0,
        passCount: 0,
        stopping: false,
        disposed: false,
      };
      bgmSeamlessSession = session;
      const fadeInSec = Math.max(0, bgmFadeMs / 1000);
      const started = scheduleSeamlessPass(session, nowCtx + 0.02, initialOffset || 0, true, fadeInSec);
      if (!started) {
        disposeSeamlessNodesNow(session);
        if (bgmSeamlessSession === session) bgmSeamlessSession = null;
        return false;
      }
      bgmPlaying = true;
      bgmPendingUnlock = false;
      notifyBgmChange();
      return true;
    }

    function duckBgmForSfx(durationMs) {
      if (!bgmEnabled || (!bgmEl && !bgmSeamlessSession) || !bgmPlaying) return false;
      const holdMs = Math.max(120, Math.min(3000, Number(durationMs) || bgmDuckHoldMs));
      const deadline = nowFn() + holdMs;
      if (deadline > bgmDuckUntil) bgmDuckUntil = deadline;
      if (!bgmDucked) {
        bgmDucked = true;
        if (bgmEl) fadeAudioVolume(bgmEl, getEffectiveBgmVolume(), bgmDuckFadeInMs);
        if (bgmSeamlessSession) rampBgmMasterGain(getEffectiveBgmVolume(), bgmDuckFadeInMs);
        notifyBgmChange();
      }
      clearDuckTimer();
      const remaining = Math.max(50, bgmDuckUntil - nowFn());
      bgmDuckTimer = unrefTimer(setTimerFn(() => {
        bgmDuckTimer = null;
        if (!bgmDucked) return;
        bgmDucked = false;
        bgmDuckUntil = 0;
        if (bgmEnabled && bgmPlaying && !isDocumentHidden()) {
          if (bgmEl) fadeAudioVolume(bgmEl, getEffectiveBgmVolume(), bgmDuckFadeOutMs);
          if (bgmSeamlessSession) rampBgmMasterGain(getEffectiveBgmVolume(), bgmDuckFadeOutMs);
        }
        notifyBgmChange();
      }, remaining));
      return true;
    }

    function attemptPlayBgm(el, targetUrl, shouldLoop) {
      if (!el) return;
      const loopFlag = shouldLoop !== undefined ? Boolean(shouldLoop) : (getActivePlaylist().length <= 1);
      try {
        el.loop = loopFlag;
        if (typeof el.volume === "number" && bgmFadeMs > 0 && !bgmPlaying) {
          el.volume = 0;
        }
        const playRes = typeof el.play === "function" ? el.play() : undefined;
        if (playRes && typeof playRes.then === "function") {
          playRes.then(() => {
            if (el !== bgmEl || bgmUrl !== targetUrl || !bgmEnabled || isDocumentHidden()) {
              try { if (typeof el.pause === "function") el.pause(); } catch (_) { /* ignore */ }
              return;
            }
            bgmPlaying = true;
            bgmPendingUnlock = false;
            fadeAudioVolume(el, getEffectiveBgmVolume(), bgmFadeMs);
            notifyBgmChange();
          }).catch(() => {
            if (el !== bgmEl || bgmUrl !== targetUrl) return;
            bgmPlaying = false;
            if (bgmEnabled && !isDocumentHidden()) {
              bgmPendingUnlock = true;
              bindFirstGestureUnlock();
            }
            notifyBgmChange();
          });
        } else {
          bgmPlaying = true;
          bgmPendingUnlock = false;
          fadeAudioVolume(el, getEffectiveBgmVolume(), bgmFadeMs);
          notifyBgmChange();
        }
      } catch (_) {
        bgmPlaying = false;
        if (bgmEnabled && !isDocumentHidden()) {
          bgmPendingUnlock = true;
          bindFirstGestureUnlock();
        }
        notifyBgmChange();
      }
    }

    function startElementBgmTrack(playlist, trackIndex, shouldLoop, fadeOutMs, initialOffset) {
      if (!playlist || trackIndex < 0 || trackIndex >= playlist.length) return null;
      const track = playlist[trackIndex];
      const isMulti = playlist.length > 1;
      const loopFlag = Boolean(shouldLoop);
      bgmSeamlessSeq += 1;

      if (bgmSeamlessSession) {
        stopSeamlessSession(bgmSeamlessSession, fadeOutMs);
      }

      // Cross-fade: smoothly fade out previous track and dispose it
      if (bgmEl) {
        detachBgmEnded();
        const prevEl = bgmEl;
        bgmEl = null;
        bgmUrl = null;
        bgmPlaying = false;
        fadeOutAndPauseElement(prevEl, fadeOutMs, true);
      }

      const nextEl = createBgmAudioElement(track.src, loopFlag);
      if (!nextEl) {
        bgmUrl = null;
        bgmCurrentIndex = -1;
        bgmPlaying = false;
        notifyBgmChange();
        return null;
      }
      nextEl.loop = loopFlag;
      try { nextEl.volume = 0; } catch (_) { /* ignore */ }
      if (typeof initialOffset === "number" && Number.isFinite(initialOffset) && initialOffset > 0) {
        try { nextEl.currentTime = initialOffset; } catch (_) { /* ignore */ }
      }
      bgmEl = nextEl;
      bgmUrl = track.src;
      bgmCurrentIndex = trackIndex;
      bgmLastPlayedSrc = track.src;
      bgmPlaying = false;
      if (isMulti && !loopFlag) {
        attachBgmEnded(nextEl, track.src);
      }
      attemptPlayBgm(nextEl, track.src, loopFlag);
      notifyBgmChange();
      return getCurrentBgmTrack();
    }

    function startSeamlessBgmTrack(playlist, trackIndex, fadeOutMs, initialOffset, preserveElUntilReady) {
      if (!playlist || trackIndex < 0 || trackIndex >= playlist.length) return null;
      const track = playlist[trackIndex];
      const ctx = getBgmAudioCtx();
      if (!ctx || bgmDecodeFailedUrls.has(track.src)) {
        return startElementBgmTrack(playlist, trackIndex, true, fadeOutMs, initialOffset);
      }

      const reqSeq = ++bgmSeamlessSeq;
      bgmUrl = track.src;
      bgmCurrentIndex = trackIndex;
      bgmLastPlayedSrc = track.src;

      if (!preserveElUntilReady) {
        if (bgmEl) {
          detachBgmEnded();
          const prevEl = bgmEl;
          bgmEl = null;
          fadeOutAndPauseElement(prevEl, fadeOutMs, true);
        }
        if (bgmSeamlessSession) {
          stopSeamlessSession(bgmSeamlessSession, fadeOutMs);
        }
        bgmPlaying = false;
      }

      const cached = getCachedBgmEntry(track.src);
      if (cached && ctx.state !== "suspended") {
        const offset = preserveElUntilReady && bgmEl && typeof bgmEl.currentTime === "number" && Number.isFinite(bgmEl.currentTime)
          ? bgmEl.currentTime
          : (initialOffset || 0);
        if (!launchSeamlessSession(ctx, track.src, cached, fadeOutMs, offset)) {
          return startElementBgmTrack(playlist, trackIndex, true, fadeOutMs, offset);
        }
        return getCurrentBgmTrack();
      }

      notifyBgmChange();
      loadBgmDecodedEntry(ctx, track.src).then((entry) => {
        if (reqSeq !== bgmSeamlessSeq || !bgmEnabled || isDocumentHidden() || bgmUrl !== track.src) return;
        if (!entry || !entry.buffer) {
          if (!preserveElUntilReady || !bgmEl) {
            startElementBgmTrack(playlist, trackIndex, true, fadeOutMs, initialOffset);
          } else {
            bgmEl.loop = true;
            detachBgmEnded();
            notifyBgmChange();
          }
          return;
        }

        const finishLaunch = () => {
          if (reqSeq !== bgmSeamlessSeq || !bgmEnabled || isDocumentHidden() || bgmUrl !== track.src) return;
          if (ctx.state === "suspended") {
            bgmPlaying = false;
            bgmPendingUnlock = true;
            bindFirstGestureUnlock();
            notifyBgmChange();
            return;
          }
          const offset = preserveElUntilReady && bgmEl && typeof bgmEl.currentTime === "number" && Number.isFinite(bgmEl.currentTime)
            ? bgmEl.currentTime
            : (initialOffset || 0);
          if (!launchSeamlessSession(ctx, track.src, entry, fadeOutMs, offset)) {
            startElementBgmTrack(playlist, trackIndex, true, fadeOutMs, offset);
          }
        };

        if (ctx.state === "suspended" && typeof ctx.resume === "function") {
          bgmPlaying = false;
          bgmPendingUnlock = true;
          bindFirstGestureUnlock();
          notifyBgmChange();
          Promise.resolve(ctx.resume()).then(finishLaunch).catch(() => {
            if (reqSeq !== bgmSeamlessSeq || !bgmEnabled || bgmUrl !== track.src) return;
            bgmPlaying = false;
            bgmPendingUnlock = true;
            bindFirstGestureUnlock();
            notifyBgmChange();
          });
        } else {
          finishLaunch();
        }
      });

      return getCurrentBgmTrack();
    }

    function startBgmTrackAt(playlist, trackIndex, crossfadeMs, initialOffset) {
      if (!playlist || trackIndex < 0 || trackIndex >= playlist.length) return null;
      const track = playlist[trackIndex];
      const singleLoop = shouldLoopSingleTrack(playlist);
      const fadeOutMs = crossfadeMs !== undefined ? crossfadeMs : bgmFadeMs;
      if (singleLoop && canUseSeamlessWebAudio() && !bgmDecodeFailedUrls.has(track.src)) {
        return startSeamlessBgmTrack(playlist, trackIndex, fadeOutMs, initialOffset || 0, false);
      }
      return startElementBgmTrack(playlist, trackIndex, singleLoop, fadeOutMs, initialOffset || 0);
    }

    function advanceBgmTrack(isManual) {
      if (!bgmEnabled || isDocumentHidden()) return null;
      const playlist = getActivePlaylist();
      if (playlist.length <= 1) return null;
      if (!isManual && shouldLoopSingleTrack(playlist)) return null;
      const nextIdx = pickNextTrackIndex(playlist, bgmLastPlayedSrc);
      if (nextIdx < 0) return null;
      // On natural 'ended' the previous track is already silent, so fade out quickly (0ms) and fade in next
      return startBgmTrackAt(playlist, nextIdx, isManual ? bgmFadeMs : 0, 0);
    }

    function syncBgmPlayback(syncOpts) {
      const forceNewPick = Boolean(syncOpts && syncOpts.forceNewPick);
      const playlist = getActivePlaylist();
      const nextKey = getPlaylistKey(playlist);
      const playlistChanged = nextKey !== bgmPlaylistKey;
      const nextVol = activeSkinAudio ? activeSkinAudio.bgmVolume : DEFAULT_BGM_VOLUME;
      bgmTargetBaseVolume = nextVol;

      if (playlistChanged) {
        bgmPlaylistKey = nextKey;
        bgmBag = [];
        bgmCurrentIndex = -1;
        bgmSavedOffset = 0;
        bgmSavedOffsetUrl = null;
      }

      if (!bgmEnabled) {
        bgmSeamlessSeq += 1;
        bgmPendingUnlock = false;
        bgmHiddenPaused = false;
        bgmDucked = false;
        clearDuckTimer();
        if (bgmSeamlessSession) {
          bgmPlaying = false;
          stopSeamlessSession(bgmSeamlessSession, bgmFadeMs);
          if (playlist.length > 1) {
            bgmUrl = null;
            bgmCurrentIndex = -1;
          }
        }
        if (bgmEl) {
          detachBgmEnded();
          const prevEl = bgmEl;
          bgmPlaying = false;
          if (playlist.length > 1) {
            bgmEl = null;
            bgmUrl = null;
            bgmCurrentIndex = -1;
            fadeOutAndPauseElement(prevEl, bgmFadeMs, true);
          } else {
            fadeOutAndPauseElement(prevEl, bgmFadeMs, false);
          }
        }
        notifyBgmChange();
        return;
      }

      if (playlist.length === 0) {
        bgmSeamlessSeq += 1;
        bgmPendingUnlock = false;
        bgmHiddenPaused = false;
        bgmDucked = false;
        clearDuckTimer();
        if (bgmSeamlessSession) {
          stopSeamlessSession(bgmSeamlessSession, bgmFadeMs);
        }
        if (bgmEl) {
          detachBgmEnded();
          const prevEl = bgmEl;
          bgmEl = null;
          bgmUrl = null;
          bgmCurrentIndex = -1;
          bgmPlaying = false;
          fadeOutAndPauseElement(prevEl, bgmFadeMs, true);
        } else {
          bgmUrl = null;
          bgmCurrentIndex = -1;
          bgmPlaying = false;
        }
        notifyBgmChange();
        return;
      }

      if (isDocumentHidden()) {
        bgmHiddenPaused = true;
        if (bgmSeamlessSession) {
          if (!playlistChanged) {
            bgmSavedOffset = estimateSeamlessOffset(bgmSeamlessSession);
            bgmSavedOffsetUrl = bgmSeamlessSession.url;
          }
          stopSeamlessSession(bgmSeamlessSession, 0);
          bgmPlaying = false;
        }
        if (bgmEl && playlistChanged) {
          detachBgmEnded();
          const prevEl = bgmEl;
          bgmEl = null;
          bgmUrl = null;
          bgmCurrentIndex = -1;
          bgmPlaying = false;
          fadeOutAndPauseElement(prevEl, 0, true);
        } else if (bgmEl && bgmPlaying) {
          cancelFade(bgmEl);
          try { if (typeof bgmEl.pause === "function") bgmEl.pause(); } catch (_) { /* ignore */ }
          bgmPlaying = false;
        }
        notifyBgmChange();
        return;
      }

      const isMulti = playlist.length > 1;
      const singleLoop = shouldLoopSingleTrack(playlist);
      const currentTrackValid = Boolean(
        !playlistChanged
        && !forceNewPick
        && bgmCurrentIndex >= 0
        && bgmCurrentIndex < playlist.length
        && bgmUrl === playlist[bgmCurrentIndex].src
      );

      if (currentTrackValid && bgmSeamlessSession) {
        if (singleLoop) {
          rampBgmMasterGain(getEffectiveBgmVolume(), Math.min(260, bgmFadeMs));
          notifyBgmChange();
          return;
        }
        // Switched to playlist mode while seamless session was active on a multi-track skin
        const curOffset = estimateSeamlessOffset(bgmSeamlessSession);
        startElementBgmTrack(playlist, bgmCurrentIndex, false, bgmFadeMs, curOffset);
        return;
      }

      if (currentTrackValid && bgmEl) {
        if (singleLoop && canUseSeamlessWebAudio() && !bgmDecodeFailedUrls.has(bgmUrl)) {
          startSeamlessBgmTrack(playlist, bgmCurrentIndex, bgmFadeMs, 0, true);
          return;
        }
        bgmEl.loop = singleLoop;
        if (isMulti && !singleLoop) {
          if (!bgmEndedCleanup) attachBgmEnded(bgmEl, bgmUrl);
        } else {
          detachBgmEnded();
        }
        if (bgmPlaying) {
          fadeAudioVolume(bgmEl, getEffectiveBgmVolume(), Math.min(260, bgmFadeMs));
          notifyBgmChange();
        } else {
          attemptPlayBgm(bgmEl, bgmUrl, singleLoop);
        }
        return;
      }

      if (currentTrackValid && !bgmEl && !bgmSeamlessSession) {
        const resumeOff = (bgmSavedOffsetUrl === bgmUrl && bgmSavedOffset > 0) ? bgmSavedOffset : 0;
        bgmSavedOffset = 0;
        bgmSavedOffsetUrl = null;
        startBgmTrackAt(playlist, bgmCurrentIndex, bgmFadeMs, resumeOff);
        return;
      }

      const nextIdx = pickNextTrackIndex(playlist, bgmLastPlayedSrc);
      if (nextIdx < 0) return;
      startBgmTrackAt(playlist, nextIdx, bgmFadeMs, 0);
    }

    function resumeBgmFromGesture() {
      if (!bgmEnabled || !bgmPendingUnlock || isDocumentHidden()) return false;
      if (audioCtx && audioCtx.state === "suspended" && typeof audioCtx.resume === "function") {
        audioCtx.resume().catch(() => {});
      }
      const playlist = getActivePlaylist();
      if (shouldLoopSingleTrack(playlist) && canUseSeamlessWebAudio() && (!bgmUrl || !bgmDecodeFailedUrls.has(bgmUrl))) {
        syncBgmPlayback();
        return true;
      }
      if (!bgmEl || !bgmUrl) {
        syncBgmPlayback();
        return true;
      }
      attemptPlayBgm(bgmEl, bgmUrl, shouldLoopSingleTrack(playlist));
      return true;
    }

    function onVisibilityChange() {
      if (isDocumentHidden()) {
        if (bgmEnabled && (bgmPlaying || bgmEl || bgmSeamlessSession)) {
          bgmHiddenPaused = true;
          if (bgmSeamlessSession) {
            bgmSavedOffset = estimateSeamlessOffset(bgmSeamlessSession);
            bgmSavedOffsetUrl = bgmSeamlessSession.url;
            stopSeamlessSession(bgmSeamlessSession, 0);
          }
          if (bgmEl) {
            cancelFade(bgmEl);
            try { if (typeof bgmEl.pause === "function") bgmEl.pause(); } catch (_) { /* ignore */ }
          }
          bgmPlaying = false;
          notifyBgmChange();
        }
      } else if (bgmHiddenPaused) {
        bgmHiddenPaused = false;
        if (bgmEnabled) {
          syncBgmPlayback();
        }
      }
    }

    function bindVisibilityPause() {
      if (visibilityBound || !docObj || typeof docObj.addEventListener !== "function") return;
      visibilityBound = true;
      docObj.addEventListener("visibilitychange", onVisibilityChange);
    }
    bindVisibilityPause();

    const maxDecodedBuffers = Math.max(1, Number(cfg.maxDecodedBuffers ?? MAX_DECODED_BUFFERS) || MAX_DECODED_BUFFERS);
    // Lazy-loaded decoded AudioBuffer LRU cache & in-flight promise dedup (never fetched while muted!)
    const decodedBuffers = new Map(); // cacheKey -> AudioBuffer
    const loadingPromises = new Map(); // cacheKey -> Promise<AudioBuffer | null>
    const failedKeys = new Set();

    function getCachedDecodedBuffer(cacheKey) {
      if (!decodedBuffers.has(cacheKey)) return null;
      const buf = decodedBuffers.get(cacheKey);
      decodedBuffers.delete(cacheKey);
      decodedBuffers.set(cacheKey, buf);
      return buf;
    }

    function putCachedDecodedBuffer(cacheKey, buf) {
      if (!buf) return;
      if (decodedBuffers.has(cacheKey)) decodedBuffers.delete(cacheKey);
      decodedBuffers.set(cacheKey, buf);
      while (decodedBuffers.size > maxDecodedBuffers) {
        const oldestKey = decodedBuffers.keys().next().value;
        if (oldestKey === undefined) break;
        decodedBuffers.delete(oldestKey);
      }
    }

    function getAudioCtx() {
      if (!enabled) return null;
      const Ctor = cfg.AudioContext
        || (typeof window !== "undefined" && (window.AudioContext || window.webkitAudioContext))
        || null;
      if (!Ctor) return null;
      try {
        if (!audioCtx) audioCtx = new Ctor();
        if (audioCtx.state === "suspended" && typeof audioCtx.resume === "function") {
          audioCtx.resume().catch(() => {});
        }
        return audioCtx;
      } catch (_) {
        return null;
      }
    }

    function loadUrlSample(cacheKey, url) {
      if (!enabled) return Promise.resolve(null);
      const cached = getCachedDecodedBuffer(cacheKey);
      if (cached) return Promise.resolve(cached);
      if (failedKeys.has(cacheKey)) return Promise.resolve(null);
      if (loadingPromises.has(cacheKey)) return loadingPromises.get(cacheKey);
      const ctx = getAudioCtx();
      if (!url || !ctx || !fetchFn || typeof ctx.decodeAudioData !== "function") {
        return Promise.resolve(null);
      }

      const p = Promise.resolve()
        .then(() => fetchFn(url, { credentials: "same-origin", cache: "default" }))
        .then((res) => {
          if (!res || !res.ok) throw new Error("audio fetch failed");
          return res.arrayBuffer();
        })
        .then((arr) => ctx.decodeAudioData(arr))
        .then((buf) => {
          putCachedDecodedBuffer(cacheKey, buf);
          loadingPromises.delete(cacheKey);
          return buf;
        })
        .catch(() => {
          failedKeys.add(cacheKey);
          loadingPromises.delete(cacheKey);
          return null;
        });

      loadingPromises.set(cacheKey, p);
      return p;
    }

    function loadSample(key) {
      return loadUrlSample(key, AUDIO_URLS[key]);
    }

    function preloadSkinFiles() {
      if (!enabled || !activeSkinAudio) return;
      if (activeSkinAudio.files) {
        for (const url of Object.values(activeSkinAudio.files)) {
          if (url) loadUrlSample(`custom:${url}`, url);
        }
      }
      if (Array.isArray(activeSkinAudio.scoreCombo)) {
        for (const url of activeSkinAudio.scoreCombo) {
          if (url) loadUrlSample(`custom:${url}`, url);
        }
      }
    }

    function preloadAllLazy() {
      if (!enabled) return;
      preloadSkinFiles();
      if (!activeSkinAudio || !activeSkinAudio.preset) {
        loadSample("sheep");
        loadSample("dog");
        loadSample("whistle");
      }
    }

    function stopActiveScoreCombo(ctx) {
      const prevSrc = activeScoreComboSource;
      const prevGain = activeScoreComboGain;
      activeScoreComboSource = null;
      activeScoreComboGain = null;
      if (!prevSrc) return;
      try {
        if (
          ctx &&
          prevGain &&
          prevGain.gain &&
          typeof prevGain.gain.cancelScheduledValues === "function" &&
          typeof prevGain.gain.setValueAtTime === "function" &&
          typeof prevGain.gain.linearRampToValueAtTime === "function"
        ) {
          const t = Number(ctx.currentTime) || 0;
          const curVal = (typeof prevGain.gain.value === "number" && Number.isFinite(prevGain.gain.value))
            ? Math.max(0.0001, prevGain.gain.value)
            : EVENT_GAINS.score;
          prevGain.gain.cancelScheduledValues(t);
          prevGain.gain.setValueAtTime(curVal, t);
          prevGain.gain.linearRampToValueAtTime(0.0001, t + 0.02);
          prevSrc.stop(t + 0.025);
        } else if (typeof prevSrc.stop === "function") {
          prevSrc.stop();
        }
      } catch (_) {
        try { if (typeof prevSrc.stop === "function") prevSrc.stop(); } catch (__) { /* ignore */ }
      }
    }

    function playDecodedBuffer(ctx, buf, gainVal, sampleKey) {
      if (!ctx || !buf) return false;
      if (sfxVolumeScale <= 0) return false;
      try {
        const src = ctx.createBufferSource();
        src.buffer = buf;
        const gain = ctx.createGain();
        setVal(gain.gain, (gainVal ?? 0.68) * sfxVolumeScale, ctx.currentTime);
        src.connect(gain);
        gain.connect(ctx.destination);
        if (sampleKey === "sheep") {
          activeSheepSource = src;
          src.onended = () => { if (activeSheepSource === src) activeSheepSource = null; };
        } else if (sampleKey === "scoreCombo") {
          activeScoreComboSource = src;
          activeScoreComboGain = gain;
          src.onended = () => {
            if (activeScoreComboSource === src) {
              activeScoreComboSource = null;
              activeScoreComboGain = null;
            }
          };
        }
        src.start(0);
        const durMs = (typeof buf.duration === "number" && Number.isFinite(buf.duration) && buf.duration > 0)
          ? Math.round(buf.duration * 1000)
          : bgmDuckHoldMs;
        duckBgmForSfx(durMs);
        return true;
      } catch (_) {
        return false;
      }
    }

    function playRealOrFallback(key, gainVal, synthFallback) {
      const ctx = getAudioCtx();
      if (!ctx) return false;
      const cached = getCachedDecodedBuffer(key);
      if (cached) {
        if (playDecodedBuffer(ctx, cached, gainVal, key)) return true;
        return synthFallback(ctx);
      }
      if (failedKeys.has(key) || !fetchFn || typeof ctx.decodeAudioData !== "function") {
        return synthFallback(ctx);
      }
      // Lazy-load on first playback; play decoded real audio as soon as ready (fallback to synth if fetch fails)
      loadSample(key).then((buf) => {
        if (!enabled) return;
        // Re-check dog priority if sheep finished decoding right after an alert!
        if (key === "sheep" && (nowFn() - lastDogPriorityAt) < dogPrioritySuppressMs) return;
        const liveCtx = getAudioCtx();
        if (!liveCtx) return;
        if (buf) {
          playDecodedBuffer(liveCtx, buf, gainVal, key);
        } else {
          synthFallback(liveCtx);
        }
      });
      return true;
    }

    function playCustomUrlOrFallback(customUrl, eventName, gainVal, fallbackFn) {
      const ctx = getAudioCtx();
      if (!ctx) return false;
      const cacheKey = `custom:${customUrl}`;
      const cached = getCachedDecodedBuffer(cacheKey);
      if (cached) {
        if (playDecodedBuffer(ctx, cached, gainVal, eventName)) return true;
        return fallbackFn(ctx);
      }
      if (failedKeys.has(cacheKey) || !fetchFn || typeof ctx.decodeAudioData !== "function") {
        return fallbackFn(ctx);
      }
      loadUrlSample(cacheKey, customUrl).then((buf) => {
        if (!enabled) return;
        if (!activeSkinAudio || !activeSkinAudio.files || activeSkinAudio.files[eventName] !== customUrl) return;
        if (eventName === "sheep" && (nowFn() - lastDogPriorityAt) < dogPrioritySuppressMs) return;
        const liveCtx = getAudioCtx();
        if (!liveCtx) return;
        if (buf) {
          playDecodedBuffer(liveCtx, buf, gainVal, eventName);
        } else {
          fallbackFn(liveCtx);
        }
      });
      return true;
    }

    function unlock() {
      let ok = false;
      if (enabled) {
        const ctx = getAudioCtx();
        if (ctx) {
          if (ctx.state === "suspended" && typeof ctx.resume === "function") {
            ctx.resume().catch(() => {});
          }
          ok = true;
        }
      }
      if (bgmEnabled && bgmPendingUnlock) {
        if (resumeBgmFromGesture()) ok = true;
      }
      return ok;
    }

    function onFirstGesture() {
      if (enabled) {
        unlock();
      } else if (bgmEnabled && bgmPendingUnlock) {
        resumeBgmFromGesture();
      }
      if (
        winObj &&
        typeof winObj.removeEventListener === "function" &&
        (!enabled || (audioCtx && audioCtx.state === "running")) &&
        !bgmPendingUnlock
      ) {
        winObj.removeEventListener("pointerdown", onFirstGesture, true);
        winObj.removeEventListener("keydown", onFirstGesture, true);
        winObj.removeEventListener("click", onFirstGesture, true);
        unlockBound = false;
      }
    }

    function bindFirstGestureUnlock() {
      if (unlockBound || !winObj || typeof winObj.addEventListener !== "function") return;
      unlockBound = true;
      winObj.addEventListener("pointerdown", onFirstGesture, true);
      winObj.addEventListener("keydown", onFirstGesture, true);
      winObj.addEventListener("click", onFirstGesture, true);
    }
    bindFirstGestureUnlock();

    function getNoiseBuffer(ctx) {
      if (!ctx || typeof ctx.createBuffer !== "function") return null;
      const sr = Number(ctx.sampleRate) || 44100;
      if (noiseBuffer && noiseBuffer.sampleRate === sr) return noiseBuffer;
      const len = Math.max(1, Math.floor(sr * 0.16));
      const buf = ctx.createBuffer(1, len, sr);
      const data = buf && typeof buf.getChannelData === "function" ? buf.getChannelData(0) : null;
      if (data) {
        for (let i = 0; i < len; i++) {
          data[i] = Math.random() * 2 - 1;
        }
      }
      noiseBuffer = buf;
      return buf;
    }

    function playTone(ctx, spec) {
      if (!ctx || typeof ctx.createOscillator !== "function" || typeof ctx.createGain !== "function") {
        return false;
      }
      const {
        type = "sine",
        startFreq,
        endFreq,
        midFreq,
        midAt,
        startAt,
        dur,
        peakGain = 0.06,
        attack,
        filterType,
        filterFreq,
        filterEndFreq,
        filterQ,
      } = spec;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      setVal(osc.frequency, startFreq, startAt);
      if (midFreq && midAt && midAt > startAt && midAt < startAt + dur) {
        rampExp(osc.frequency, midFreq, midAt);
        if (endFreq && endFreq !== midFreq) {
          rampExp(osc.frequency, endFreq, startAt + dur);
        }
      } else if (endFreq && endFreq !== startFreq) {
        rampExp(osc.frequency, endFreq, startAt + dur);
      }

      const atk = Math.max(0.004, attack !== undefined ? attack : Math.min(0.022, dur * 0.22));
      const scaledPeak = peakGain * sfxVolumeScale;
      if (scaledPeak <= 0.0001) return false;
      setVal(gain.gain, 0.0001, startAt);
      rampLin(gain.gain, scaledPeak, startAt + atk);
      rampExp(gain.gain, 0.0001, startAt + dur);

      if (filterType && filterFreq && typeof ctx.createBiquadFilter === "function") {
        const flt = ctx.createBiquadFilter();
        flt.type = filterType;
        setVal(flt.frequency, filterFreq, startAt);
        if (filterEndFreq && filterEndFreq !== filterFreq) {
          rampExp(flt.frequency, filterEndFreq, startAt + dur);
        }
        if (filterQ !== undefined) setVal(flt.Q, filterQ, startAt);
        osc.connect(flt);
        flt.connect(gain);
      } else {
        osc.connect(gain);
      }
      gain.connect(ctx.destination);
      osc.start(startAt);
      osc.stop(startAt + dur + 0.025);
      return true;
    }

    function playPluck(ctx, { freq, slideTo, startAt, dur = 0.34, peakGain = 0.065, brightness = 2400 }) {
      const ok = playTone(ctx, {
        type: "triangle",
        startFreq: freq,
        endFreq: slideTo || freq,
        startAt,
        dur,
        peakGain,
        attack: 0.008,
        filterType: "lowpass",
        filterFreq: brightness,
        filterEndFreq: Math.max(360, brightness * 0.25),
        filterQ: 1.4,
      });
      playTone(ctx, {
        type: "sine",
        startFreq: freq * 2,
        endFreq: (slideTo || freq) * 2,
        startAt,
        dur: dur * 0.58,
        peakGain: peakGain * 0.32,
        attack: 0.006,
      });
      return ok;
    }

    function playNoiseBurst(ctx, { startAt, dur = 0.12, peakGain = 0.045, filterType = "bandpass", startFreq = 1200, endFreq = 2200, Q = 2.0 }) {
      if (!ctx || typeof ctx.createBufferSource !== "function" || typeof ctx.createGain !== "function") {
        return false;
      }
      const nBuf = getNoiseBuffer(ctx);
      if (!nBuf) return false;
      const noise = ctx.createBufferSource();
      noise.buffer = nBuf;
      const gain = ctx.createGain();
      const scaledPeak = peakGain * sfxVolumeScale;
      if (scaledPeak <= 0.0001) return false;
      setVal(gain.gain, 0.0001, startAt);
      rampLin(gain.gain, scaledPeak, startAt + Math.min(0.015, dur * 0.25));
      rampExp(gain.gain, 0.0001, startAt + dur);

      if (typeof ctx.createBiquadFilter === "function") {
        const flt = ctx.createBiquadFilter();
        flt.type = filterType;
        setVal(flt.frequency, startFreq, startAt);
        if (endFreq && endFreq !== startFreq) {
          rampExp(flt.frequency, endFreq, startAt + dur);
        }
        setVal(flt.Q, Q, startAt);
        noise.connect(flt);
        flt.connect(gain);
      } else {
        noise.connect(gain);
      }
      gain.connect(ctx.destination);
      noise.start(startAt);
      if (typeof noise.stop === "function") {
        noise.stop(startAt + dur + 0.02);
      }
      return true;
    }

    /* ---------------- Default Pasture Synthesizers (Fallback if MP3 load/decode fails) ---------------- */
    function synthSheepBaa(ctx) {
      try {
        const now = ctx.currentTime + 0.01;
        const dur = 0.46;
        if (typeof ctx.createOscillator !== "function" || typeof ctx.createBiquadFilter !== "function") {
          return playTone(ctx, { type: "triangle", startFreq: 240, endFreq: 195, startAt: now, dur: 0.32, peakGain: 0.07 });
        }
        const osc = ctx.createOscillator();
        osc.type = "sawtooth";
        setVal(osc.frequency, 215, now);
        rampLin(osc.frequency, 248, now + 0.09);
        rampExp(osc.frequency, 222, now + 0.30);
        rampExp(osc.frequency, 188, now + dur);

        const lfo = ctx.createOscillator();
        const lfoDepth = ctx.createGain();
        lfo.type = "sine";
        setVal(lfo.frequency, 7.6, now);
        setVal(lfoDepth.gain, 13.5, now);
        lfo.connect(lfoDepth);
        lfoDepth.connect(osc.frequency);

        const f1 = ctx.createBiquadFilter();
        f1.type = "bandpass";
        setVal(f1.frequency, 620, now);
        rampLin(f1.frequency, 560, now + dur);
        setVal(f1.Q, 4.0, now);

        const f2 = ctx.createBiquadFilter();
        f2.type = "bandpass";
        setVal(f2.frequency, 1520, now);
        rampLin(f2.frequency, 1320, now + dur);
        setVal(f2.Q, 5.2, now);

        const lp = ctx.createBiquadFilter();
        lp.type = "lowpass";
        setVal(lp.frequency, 2400, now);

        const env = ctx.createGain();
        const scaledSheepGain = 0.11 * sfxVolumeScale;
        if (scaledSheepGain <= 0.0001) return false;
        setVal(env.gain, 0.0001, now);
        rampLin(env.gain, scaledSheepGain, now + 0.045);
        rampExp(env.gain, 0.0001, now + dur);

        osc.connect(f1);
        osc.connect(f2);
        f1.connect(lp);
        f2.connect(lp);
        lp.connect(env);
        env.connect(ctx.destination);

        osc.start(now);
        lfo.start(now);
        osc.stop(now + dur + 0.03);
        lfo.stop(now + dur + 0.03);
        return true;
      } catch (_) {
        return false;
      }
    }

    function synthDogBark(ctx) {
      try {
        const base = ctx.currentTime + 0.01;
        if (typeof ctx.createOscillator !== "function" || typeof ctx.createBiquadFilter !== "function") {
          playTone(ctx, { type: "sawtooth", startFreq: 420, endFreq: 200, startAt: base, dur: 0.10, peakGain: 0.07 });
          playTone(ctx, { type: "sawtooth", startFreq: 465, endFreq: 215, startAt: base + 0.14, dur: 0.11, peakGain: 0.075 });
          return true;
        }
        const barks = [
          { offset: 0.0, dur: 0.095, fStart: 420, fPeak: 480, fEnd: 195, formant: 680, gain: 0.125 },
          { offset: 0.145, dur: 0.11, fStart: 465, fPeak: 530, fEnd: 215, formant: 760, gain: 0.135 },
        ];
        const nBuf = getNoiseBuffer(ctx);
        for (const b of barks) {
          const t0 = base + b.offset;
          const osc = ctx.createOscillator();
          osc.type = "sawtooth";
          setVal(osc.frequency, b.fStart, t0);
          rampLin(osc.frequency, b.fPeak, t0 + 0.018);
          rampExp(osc.frequency, b.fEnd, t0 + b.dur);
          const bodyFilter = ctx.createBiquadFilter();
          bodyFilter.type = "bandpass";
          setVal(bodyFilter.frequency, b.formant, t0);
          setVal(bodyFilter.Q, 2.2, t0);
          const env = ctx.createGain();
          const scaledBarkGain = b.gain * sfxVolumeScale;
          if (scaledBarkGain <= 0.0001) continue;
          setVal(env.gain, 0.0001, t0);
          rampLin(env.gain, scaledBarkGain, t0 + 0.014);
          rampExp(env.gain, 0.0001, t0 + b.dur);
          osc.connect(bodyFilter);
          bodyFilter.connect(env);
          env.connect(ctx.destination);
          osc.start(t0);
          osc.stop(t0 + b.dur + 0.02);

          if (nBuf) {
            const noise = ctx.createBufferSource();
            noise.buffer = nBuf;
            const nGain = ctx.createGain();
            setVal(nGain.gain, 0.0001, t0);
            rampLin(nGain.gain, Math.max(0.0002, 0.05 * sfxVolumeScale), t0 + 0.008);
            rampExp(nGain.gain, 0.0001, t0 + 0.042);
            noise.connect(nGain);
            nGain.connect(ctx.destination);
            noise.start(t0);
            if (typeof noise.stop === "function") noise.stop(t0 + 0.05);
          }
        }
        return true;
      } catch (_) {
        return false;
      }
    }

    function synthWhistle(ctx) {
      try {
        const now = ctx.currentTime + 0.01;
        playTone(ctx, { type: "sine", startFreq: 920, endFreq: 1380, startAt: now, dur: 0.13, peakGain: 0.065 });
        playTone(ctx, { type: "sine", startFreq: 1120, endFreq: 1680, startAt: now + 0.14, dur: 0.17, peakGain: 0.07 });
        return true;
      } catch (_) {
        return false;
      }
    }

    function synthPetDingDong(ctx) {
      try {
        const now = ctx.currentTime + 0.01;
        playTone(ctx, { type: "triangle", startFreq: 1046.5, endFreq: 1046.5, startAt: now, dur: 0.11, peakGain: 0.055 });
        playTone(ctx, { type: "sine", startFreq: 1318.5, endFreq: 1318.5, startAt: now + 0.09, dur: 0.16, peakGain: 0.06 });
        return true;
      } catch (_) {
        return false;
      }
    }

    /* ---------------- 5 Zero-Footprint WebAudio Style Presets ---------------- */
    const PRESET_SYNTHS = {
      /* 1. shanshui: Ink-wash landscape — pentatonic guqin plucks, airy bamboo flute, jade chime */
      shanshui: {
        hero(ctx) {
          const t = ctx.currentTime + 0.01;
          playPluck(ctx, { freq: 392.0, slideTo: 440.0, startAt: t, dur: 0.30, peakGain: 0.072, brightness: 1900 });
          playPluck(ctx, { freq: 587.33, startAt: t + 0.09, dur: 0.34, peakGain: 0.064, brightness: 2300 });
          return true;
        },
        sheep(ctx) {
          const t = ctx.currentTime + 0.01;
          playTone(ctx, { type: "sine", startFreq: 659.25, endFreq: 668, startAt: t, dur: 0.19, peakGain: 0.052, attack: 0.032 });
          playTone(ctx, { type: "sine", startFreq: 783.99, endFreq: 778, startAt: t + 0.12, dur: 0.26, peakGain: 0.056, attack: 0.035 });
          playNoiseBurst(ctx, { startAt: t, dur: 0.14, peakGain: 0.016, filterType: "bandpass", startFreq: 1800, endFreq: 2100, Q: 4.0 });
          return true;
        },
        jump(ctx) {
          const t = ctx.currentTime + 0.01;
          playPluck(ctx, { freq: 880.0, startAt: t, dur: 0.16, peakGain: 0.056, brightness: 2800 });
          playPluck(ctx, { freq: 1046.5, startAt: t + 0.06, dur: 0.22, peakGain: 0.054, brightness: 3100 });
          return true;
        },
        score(ctx) {
          const t = ctx.currentTime + 0.01;
          playPluck(ctx, { freq: 659.25, startAt: t, dur: 0.22, peakGain: 0.058, brightness: 2400 });
          playPluck(ctx, { freq: 783.99, startAt: t + 0.075, dur: 0.24, peakGain: 0.062, brightness: 2700 });
          playPluck(ctx, { freq: 1046.5, startAt: t + 0.15, dur: 0.34, peakGain: 0.066, brightness: 3200 });
          return true;
        },
        tumble(ctx) {
          const t = ctx.currentTime + 0.01;
          playTone(ctx, { type: "triangle", startFreq: 293.66, endFreq: 196.0, startAt: t, dur: 0.22, peakGain: 0.07, filterType: "lowpass", filterFreq: 720, filterEndFreq: 280 });
          playNoiseBurst(ctx, { startAt: t + 0.02, dur: 0.09, peakGain: 0.025, filterType: "lowpass", startFreq: 520, endFreq: 220, Q: 1.2 });
          return true;
        },
        alert(ctx) {
          const t = ctx.currentTime + 0.01;
          playTone(ctx, { type: "sine", startFreq: 880.0, endFreq: 880.0, startAt: t, dur: 0.28, peakGain: 0.062, attack: 0.006 });
          playTone(ctx, { type: "sine", startFreq: 2420.0, endFreq: 2420.0, startAt: t, dur: 0.12, peakGain: 0.018, attack: 0.004 });
          playTone(ctx, { type: "sine", startFreq: 1318.51, endFreq: 1318.51, startAt: t + 0.12, dur: 0.34, peakGain: 0.064, attack: 0.006 });
          return true;
        },
        whistle(ctx) {
          const t = ctx.currentTime + 0.01;
          playTone(ctx, { type: "sine", startFreq: 587.33, endFreq: 783.99, startAt: t, dur: 0.16, peakGain: 0.052, attack: 0.025 });
          playTone(ctx, { type: "sine", startFreq: 783.99, endFreq: 880.0, startAt: t + 0.14, dur: 0.24, peakGain: 0.058, attack: 0.025 });
          return true;
        },
      },

      /* 2. arcade8bit: Retro 8-bit chiptune — square jump sweep, coin double-ding, pipe drop, knock thud */
      arcade8bit: {
        hero(ctx) {
          const t = ctx.currentTime + 0.01;
          playTone(ctx, { type: "square", startFreq: 523.25, endFreq: 523.25, startAt: t, dur: 0.06, peakGain: 0.048, attack: 0.004, filterType: "lowpass", filterFreq: 3200 });
          playTone(ctx, { type: "square", startFreq: 659.25, endFreq: 659.25, startAt: t + 0.06, dur: 0.06, peakGain: 0.05, attack: 0.004, filterType: "lowpass", filterFreq: 3400 });
          playTone(ctx, { type: "square", startFreq: 783.99, endFreq: 783.99, startAt: t + 0.12, dur: 0.11, peakGain: 0.052, attack: 0.004, filterType: "lowpass", filterFreq: 3600 });
          return true;
        },
        sheep(ctx) {
          const t = ctx.currentTime + 0.01;
          playTone(ctx, { type: "triangle", startFreq: 783.99, endFreq: 880.0, startAt: t, dur: 0.08, peakGain: 0.062, attack: 0.004 });
          playTone(ctx, { type: "square", startFreq: 1046.5, endFreq: 1046.5, startAt: t + 0.075, dur: 0.11, peakGain: 0.042, attack: 0.004, filterType: "lowpass", filterFreq: 3000 });
          return true;
        },
        jump(ctx) {
          const t = ctx.currentTime + 0.01;
          playTone(ctx, {
            type: "square",
            startFreq: 240,
            endFreq: 680,
            startAt: t,
            dur: 0.15,
            peakGain: 0.052,
            attack: 0.005,
            filterType: "lowpass",
            filterFreq: 3200,
          });
          return true;
        },
        score(ctx) {
          const t = ctx.currentTime + 0.01;
          // Classic retro coin two-tone ding (B5 -> E6)
          playTone(ctx, { type: "square", startFreq: 987.77, endFreq: 987.77, startAt: t, dur: 0.07, peakGain: 0.048, attack: 0.004, filterType: "lowpass", filterFreq: 3600 });
          playTone(ctx, { type: "square", startFreq: 1318.51, endFreq: 1318.51, startAt: t + 0.07, dur: 0.22, peakGain: 0.052, attack: 0.004, filterType: "lowpass", filterFreq: 3800 });
          playTone(ctx, { type: "sine", startFreq: 1318.51, endFreq: 1318.51, startAt: t + 0.07, dur: 0.24, peakGain: 0.032, attack: 0.004 });
          return true;
        },
        tumble(ctx) {
          const t = ctx.currentTime + 0.01;
          // Classic retro bonk & falling drop
          const steps = [349.23, 293.66, 220.0, 146.83];
          steps.forEach((f, idx) => {
            playTone(ctx, {
              type: "square",
              startFreq: f,
              endFreq: f * 0.92,
              startAt: t + idx * 0.055,
              dur: 0.06,
              peakGain: 0.048,
              attack: 0.004,
              filterType: "lowpass",
              filterFreq: 2200,
            });
          });
          playTone(ctx, { type: "triangle", startFreq: 150, endFreq: 72, startAt: t + 0.16, dur: 0.14, peakGain: 0.068, attack: 0.005 });
          return true;
        },
        alert(ctx) {
          const t = ctx.currentTime + 0.01;
          const notes = [1318.51, 1046.5, 1318.51, 1567.98];
          notes.forEach((f, idx) => {
            playTone(ctx, {
              type: "square",
              startFreq: f,
              endFreq: f,
              startAt: t + idx * 0.065,
              dur: 0.06,
              peakGain: 0.046,
              attack: 0.004,
              filterType: "lowpass",
              filterFreq: 3500,
            });
          });
          return true;
        },
        whistle(ctx) {
          const t = ctx.currentTime + 0.01;
          // Retro warp/pipe step cadence
          const steps = [783.99, 587.33, 440.0, 659.25];
          steps.forEach((f, idx) => {
            playTone(ctx, {
              type: "square",
              startFreq: f,
              endFreq: f * 0.88,
              startAt: t + idx * 0.06,
              dur: 0.058,
              peakGain: 0.046,
              attack: 0.004,
              filterType: "lowpass",
              filterFreq: 2800,
            });
          });
          return true;
        },
      },

      /* 3. xianxia: Eastern cultivation — crisp spirit sword ring, guzheng harmonics, array hum, jade slip chime */
      xianxia: {
        hero(ctx) {
          const t = ctx.currentTime + 0.01;
          // Crisp resonant sword ring + subtle air slash
          playNoiseBurst(ctx, { startAt: t, dur: 0.10, peakGain: 0.032, filterType: "bandpass", startFreq: 1400, endFreq: 3400, Q: 2.6 });
          playTone(ctx, { type: "sine", startFreq: 1318.51, endFreq: 1396.91, startAt: t + 0.015, dur: 0.30, peakGain: 0.055, attack: 0.006 });
          playTone(ctx, { type: "triangle", startFreq: 1975.53, endFreq: 1975.53, startAt: t + 0.015, dur: 0.22, peakGain: 0.034, attack: 0.005 });
          return true;
        },
        sheep(ctx) {
          const t = ctx.currentTime + 0.01;
          // Delicate guzheng overtone pluck
          playPluck(ctx, { freq: 587.33, startAt: t, dur: 0.26, peakGain: 0.058, brightness: 3000 });
          playPluck(ctx, { freq: 880.0, startAt: t + 0.075, dur: 0.30, peakGain: 0.054, brightness: 3400 });
          return true;
        },
        jump(ctx) {
          const t = ctx.currentTime + 0.01;
          // Sword-step wind + crystalline harmonic lift
          playNoiseBurst(ctx, { startAt: t, dur: 0.11, peakGain: 0.030, filterType: "bandpass", startFreq: 800, endFreq: 2600, Q: 2.2 });
          playTone(ctx, { type: "sine", startFreq: 880.0, endFreq: 1318.51, startAt: t + 0.01, dur: 0.16, peakGain: 0.052, attack: 0.008 });
          return true;
        },
        score(ctx) {
          const t = ctx.currentTime + 0.01;
          // Celestial 4-note guzheng glissando (D5 -> E5 -> A5 -> D6)
          const notes = [587.33, 659.25, 880.0, 1174.66];
          notes.forEach((f, idx) => {
            playPluck(ctx, { freq: f, startAt: t + idx * 0.055, dur: 0.28, peakGain: 0.056, brightness: 3400 });
          });
          return true;
        },
        tumble(ctx) {
          const t = ctx.currentTime + 0.01;
          // Deep spirit-array resonance drop
          playTone(ctx, { type: "triangle", startFreq: 174.61, endFreq: 98.0, startAt: t, dur: 0.28, peakGain: 0.075, attack: 0.012, filterType: "lowpass", filterFreq: 560, filterEndFreq: 200 });
          playTone(ctx, { type: "sine", startFreq: 261.63, endFreq: 146.83, startAt: t + 0.02, dur: 0.22, peakGain: 0.045, attack: 0.01 });
          return true;
        },
        alert(ctx) {
          const t = ctx.currentTime + 0.01;
          // Jade slip crisp crystalline triad
          playTone(ctx, { type: "sine", startFreq: 1174.66, endFreq: 1174.66, startAt: t, dur: 0.22, peakGain: 0.056, attack: 0.005 });
          playTone(ctx, { type: "sine", startFreq: 1760.0, endFreq: 1760.0, startAt: t + 0.085, dur: 0.24, peakGain: 0.058, attack: 0.005 });
          playTone(ctx, { type: "sine", startFreq: 2349.32, endFreq: 2349.32, startAt: t + 0.165, dur: 0.30, peakGain: 0.042, attack: 0.005 });
          return true;
        },
        whistle(ctx) {
          const t = ctx.currentTime + 0.01;
          // Resonant spirit bell summon
          playTone(ctx, { type: "sine", startFreq: 440.0, endFreq: 440.0, startAt: t, dur: 0.34, peakGain: 0.048, attack: 0.02 });
          playTone(ctx, { type: "sine", startFreq: 659.25, endFreq: 880.0, startAt: t + 0.06, dur: 0.26, peakGain: 0.052, attack: 0.02 });
          return true;
        },
      },

      /* 4. moba: Fantasy arena — wind slash, arcane warp energy, golden ward ping, knockback bass */
      moba: {
        hero(ctx) {
          const t = ctx.currentTime + 0.01;
          // Sharp gale-blade slash
          playNoiseBurst(ctx, { startAt: t, dur: 0.12, peakGain: 0.055, filterType: "bandpass", startFreq: 2600, endFreq: 680, Q: 1.9 });
          playTone(ctx, { type: "sawtooth", startFreq: 560, endFreq: 210, startAt: t + 0.01, dur: 0.13, peakGain: 0.052, attack: 0.006, filterType: "lowpass", filterFreq: 1900, filterEndFreq: 520 });
          return true;
        },
        sheep(ctx) {
          const t = ctx.currentTime + 0.01;
          // Arcane energy pulse hum
          playTone(ctx, { type: "sine", startFreq: 392.0, endFreq: 587.33, startAt: t, dur: 0.24, peakGain: 0.052, attack: 0.03 });
          playTone(ctx, { type: "triangle", startFreq: 587.33, endFreq: 783.99, startAt: t + 0.04, dur: 0.22, peakGain: 0.036, attack: 0.03, filterType: "lowpass", filterFreq: 2100 });
          return true;
        },
        jump(ctx) {
          const t = ctx.currentTime + 0.01;
          // Quick dash whoosh + upward kinetic sweep
          playNoiseBurst(ctx, { startAt: t, dur: 0.095, peakGain: 0.040, filterType: "highpass", startFreq: 1100, endFreq: 2400, Q: 1.5 });
          playTone(ctx, { type: "triangle", startFreq: 420, endFreq: 820, startAt: t + 0.005, dur: 0.14, peakGain: 0.056, attack: 0.008 });
          return true;
        },
        score(ctx) {
          const t = ctx.currentTime + 0.01;
          // Bright bounty/objective triad chime
          playTone(ctx, { type: "triangle", startFreq: 783.99, endFreq: 783.99, startAt: t, dur: 0.14, peakGain: 0.056, attack: 0.005 });
          playTone(ctx, { type: "triangle", startFreq: 987.77, endFreq: 987.77, startAt: t + 0.065, dur: 0.16, peakGain: 0.058, attack: 0.005 });
          playTone(ctx, { type: "sine", startFreq: 1567.98, endFreq: 1567.98, startAt: t + 0.13, dur: 0.28, peakGain: 0.060, attack: 0.005 });
          return true;
        },
        tumble(ctx) {
          const t = ctx.currentTime + 0.01;
          // Heavy knockback low bass impact
          playTone(ctx, { type: "sine", startFreq: 165, endFreq: 48, startAt: t, dur: 0.22, peakGain: 0.095, attack: 0.006 });
          playNoiseBurst(ctx, { startAt: t, dur: 0.10, peakGain: 0.042, filterType: "lowpass", startFreq: 680, endFreq: 180, Q: 1.2 });
          return true;
        },
        alert(ctx) {
          const t = ctx.currentTime + 0.01;
          // Golden ward / tactical signal ping + short echo
          playTone(ctx, { type: "sine", startFreq: 1567.98, endFreq: 2093.0, startAt: t, dur: 0.16, peakGain: 0.064, attack: 0.005 });
          playTone(ctx, { type: "sine", startFreq: 2093.0, endFreq: 2093.0, startAt: t + 0.11, dur: 0.24, peakGain: 0.044, attack: 0.005 });
          return true;
        },
        whistle(ctx) {
          const t = ctx.currentTime + 0.01;
          // Arcane warp rally tone
          playTone(ctx, { type: "triangle", startFreq: 392.0, endFreq: 587.33, startAt: t, dur: 0.16, peakGain: 0.056, attack: 0.018, filterType: "lowpass", filterFreq: 1800 });
          playTone(ctx, { type: "sine", startFreq: 587.33, endFreq: 783.99, startAt: t + 0.11, dur: 0.24, peakGain: 0.054, attack: 0.018 });
          return true;
        },
      },

      /* 5. cartoon: Lively 2D animation — rubbery boing, funny spring/slide-whistle tumble, cheerful pop */
      cartoon: {
        hero(ctx) {
          const t = ctx.currentTime + 0.01;
          // Playful whoosh-pop pounce
          playTone(ctx, { type: "sine", startFreq: 320, midFreq: 680, midAt: t + 0.08, endFreq: 480, startAt: t, dur: 0.18, peakGain: 0.068, attack: 0.008 });
          playTone(ctx, { type: "triangle", startFreq: 640, endFreq: 920, startAt: t + 0.10, dur: 0.09, peakGain: 0.042, attack: 0.005 });
          return true;
        },
        sheep(ctx) {
          const t = ctx.currentTime + 0.01;
          // Cheerful cartoon squeak-hop
          playTone(ctx, { type: "sine", startFreq: 520, midFreq: 720, midAt: t + 0.07, endFreq: 610, startAt: t, dur: 0.17, peakGain: 0.062, attack: 0.008 });
          playTone(ctx, { type: "sine", startFreq: 780, endFreq: 960, startAt: t + 0.10, dur: 0.11, peakGain: 0.048, attack: 0.006 });
          return true;
        },
        jump(ctx) {
          const t = ctx.currentTime + 0.01;
          // Classic cartoon rubbery boing!
          playTone(ctx, { type: "sine", startFreq: 220, midFreq: 660, midAt: t + 0.11, endFreq: 780, startAt: t, dur: 0.19, peakGain: 0.068, attack: 0.006 });
          playTone(ctx, { type: "triangle", startFreq: 330, endFreq: 920, startAt: t + 0.015, dur: 0.15, peakGain: 0.036, attack: 0.006 });
          return true;
        },
        score(ctx) {
          const t = ctx.currentTime + 0.01;
          // Joyful bouncy pop fanfare (C5 -> E5 -> G5 -> C6)
          const notes = [523.25, 659.25, 783.99, 1046.5];
          notes.forEach((f, idx) => {
            playTone(ctx, {
              type: idx === 3 ? "sine" : "triangle",
              startFreq: f,
              endFreq: f * 1.03,
              startAt: t + idx * 0.055,
              dur: idx === 3 ? 0.22 : 0.09,
              peakGain: 0.060,
              attack: 0.005,
            });
          });
          return true;
        },
        tumble(ctx) {
          const t = ctx.currentTime + 0.01;
          // Funny cartoon slide-whistle down + bouncy spring wobble!
          playTone(ctx, { type: "sine", startFreq: 880, endFreq: 240, startAt: t, dur: 0.20, peakGain: 0.064, attack: 0.006 });
          playTone(ctx, { type: "triangle", startFreq: 185, midFreq: 270, midAt: t + 0.22, endFreq: 165, startAt: t + 0.16, dur: 0.16, peakGain: 0.068, attack: 0.006 });
          return true;
        },
        alert(ctx) {
          const t = ctx.currentTime + 0.01;
          // Lively cartoon double xylophone ding-ding
          playTone(ctx, { type: "triangle", startFreq: 783.99, endFreq: 783.99, startAt: t, dur: 0.12, peakGain: 0.062, attack: 0.005 });
          playTone(ctx, { type: "sine", startFreq: 1046.5, endFreq: 1046.5, startAt: t + 0.09, dur: 0.14, peakGain: 0.064, attack: 0.005 });
          playTone(ctx, { type: "sine", startFreq: 1318.51, endFreq: 1318.51, startAt: t + 0.18, dur: 0.20, peakGain: 0.058, attack: 0.005 });
          return true;
        },
        whistle(ctx) {
          const t = ctx.currentTime + 0.01;
          // Playful cartoon slide-whistle rally
          playTone(ctx, { type: "sine", startFreq: 620, endFreq: 1460, startAt: t, dur: 0.14, peakGain: 0.060, attack: 0.008 });
          playTone(ctx, { type: "sine", startFreq: 980, endFreq: 1640, startAt: t + 0.14, dur: 0.16, peakGain: 0.062, attack: 0.008 });
          return true;
        },
      },
    };

    function playDefaultEvent(eventName) {
      if (eventName === "sheep" || eventName === "score") {
        return playRealOrFallback("sheep", EVENT_GAINS[eventName] || 0.66, synthSheepBaa);
      }
      if (eventName === "alert" || eventName === "hero" || eventName === "tumble") {
        return playRealOrFallback("dog", EVENT_GAINS[eventName] || 0.72, synthDogBark);
      }
      if (eventName === "whistle") {
        return playRealOrFallback("whistle", EVENT_GAINS.whistle, synthWhistle);
      }
      if (eventName === "jump") {
        const ctx = getAudioCtx();
        return ctx ? synthPetDingDong(ctx) : false;
      }
      return false;
    }

    function playScoreComboOrFallback(comboUrl, gainVal, fallbackFn) {
      const ctx = getAudioCtx();
      if (!ctx) return false;
      const seq = ++scoreComboPlaySeq;
      stopActiveScoreCombo(ctx);
      const cacheKey = `custom:${comboUrl}`;
      const cached = getCachedDecodedBuffer(cacheKey);
      if (cached) {
        if (playDecodedBuffer(ctx, cached, gainVal, "scoreCombo")) return true;
        return fallbackFn(ctx);
      }
      if (failedKeys.has(cacheKey) || !fetchFn || typeof ctx.decodeAudioData !== "function") {
        return fallbackFn(ctx);
      }
      loadUrlSample(cacheKey, comboUrl).then((buf) => {
        if (!enabled || seq !== scoreComboPlaySeq) return;
        if (
          !activeSkinAudio ||
          !Array.isArray(activeSkinAudio.scoreCombo) ||
          !activeSkinAudio.scoreCombo.includes(comboUrl)
        ) {
          return;
        }
        const liveCtx = getAudioCtx();
        if (!liveCtx) return;
        if (buf) {
          stopActiveScoreCombo(liveCtx);
          playDecodedBuffer(liveCtx, buf, gainVal, "scoreCombo");
        } else {
          fallbackFn(liveCtx);
        }
      });
      return true;
    }

    function extractComboTier(optsArg) {
      if (!optsArg || typeof optsArg !== "object") return 0;
      const raw = optsArg.combo !== undefined ? optsArg.combo : optsArg.streak;
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 1) return 0;
      return Math.floor(n);
    }

    function resolveScoreComboUrl(combo) {
      if (!activeSkinAudio || !Array.isArray(activeSkinAudio.scoreCombo) || activeSkinAudio.scoreCombo.length === 0) {
        return null;
      }
      if (!Number.isInteger(combo) || combo < 1) return null;
      const idx = Math.min(combo - 1, activeSkinAudio.scoreCombo.length - 1);
      return activeSkinAudio.scoreCombo[idx] || null;
    }

    function resolveEventSource(eventName, optsArg) {
      const ev = typeof eventName === "string" ? eventName.trim().toLowerCase() : "";
      if (!AUDIO_EVENT_SET.has(ev)) return null;
      if (ev === "score") {
        const combo = extractComboTier(optsArg);
        const comboUrl = resolveScoreComboUrl(combo);
        if (comboUrl) {
          return { tier: "combo", event: ev, url: comboUrl, combo, preset: activeSkinAudio.preset || null };
        }
      }
      const customUrl = activeSkinAudio && activeSkinAudio.files ? activeSkinAudio.files[ev] : null;
      if (customUrl) {
        return { tier: "file", event: ev, url: customUrl, preset: activeSkinAudio.preset || null };
      }
      const preset = activeSkinAudio && activeSkinAudio.preset && PRESET_SYNTHS[activeSkinAudio.preset]
        ? activeSkinAudio.preset
        : null;
      if (preset) {
        return { tier: "preset", event: ev, preset };
      }
      return { tier: "default", event: ev };
    }

    /* ---------------- Unified Skin-Aware Event Playback API ---------------- */
    function playEvent(eventName, optsArg) {
      const ev = typeof eventName === "string" ? eventName.trim().toLowerCase() : "";
      if (!AUDIO_EVENT_SET.has(ev)) return false;
      if (!enabled) return false;
      const force = Boolean(optsArg && optsArg.force);
      const ts = nowFn();

      if (ev === "sheep") {
        // Pending alert strictly outranks sheep completion audio within dogPrioritySuppressMs!
        if (!force && (ts - lastDogPriorityAt) < dogPrioritySuppressMs) return false;
        if (!force && (ts - lastBaaAt) < baaCooldownMs) return false;
        lastBaaAt = ts;
      } else if (ev === "alert") {
        if (!force && (ts - lastBarkAt) < barkCooldownMs) return false;
        lastBarkAt = ts;
        lastDogPriorityAt = ts;
        if (activeSheepSource) {
          try { activeSheepSource.stop(); } catch (_) {}
          activeSheepSource = null;
        }
      } else if (ev === "whistle") {
        if (!force && (ts - lastWhistleAt) < whistleCooldownMs) return false;
        lastWhistleAt = ts;
      } else {
        const prev = lastEventAt.has(ev) ? lastEventAt.get(ev) : -Infinity;
        if (!force && (ts - prev) < eventCooldownMs) return false;
        lastEventAt.set(ev, ts);
      }

      const presetName = activeSkinAudio && activeSkinAudio.preset && PRESET_SYNTHS[activeSkinAudio.preset]
        ? activeSkinAudio.preset
        : null;
      const presetFn = presetName ? PRESET_SYNTHS[presetName][ev] : null;
      const customUrl = activeSkinAudio && activeSkinAudio.files ? activeSkinAudio.files[ev] : null;

      // Priority 0 (score + combo/streak >= 1): tiered skin.json audio.scoreCombo
      if (ev === "score") {
        const combo = extractComboTier(optsArg);
        const comboUrl = resolveScoreComboUrl(combo);
        if (comboUrl) {
          const played = playScoreComboOrFallback(comboUrl, EVENT_GAINS.score || 0.68, (ctx) => {
            if (customUrl) {
              return playCustomUrlOrFallback(customUrl, ev, EVENT_GAINS[ev] || 0.68, (fbCtx) => {
                if (presetFn) {
                  try { return Boolean(presetFn(fbCtx)); } catch (_) { /* fall through */ }
                }
                return playDefaultEvent(ev);
              });
            }
            if (presetFn) {
              try { return Boolean(presetFn(ctx)); } catch (_) { /* fall through */ }
            }
            return playDefaultEvent(ev);
          });
          if (played) duckBgmForSfx(bgmDuckHoldMs);
          return played;
        }
      }

      // Priority 1: Skin custom audio file (falls back to preset -> default pasture on failure)
      if (customUrl) {
        const played = playCustomUrlOrFallback(customUrl, ev, EVENT_GAINS[ev] || 0.68, (ctx) => {
          if (presetFn) {
            try { return Boolean(presetFn(ctx)); } catch (_) { /* fall through */ }
          }
          return playDefaultEvent(ev);
        });
        if (played) duckBgmForSfx(bgmDuckHoldMs);
        return played;
      }

      // Priority 2: Skin WebAudio synthesis preset (zero fetch)
      if (presetFn) {
        const ctx = getAudioCtx();
        if (!ctx) return false;
        try {
          const played = Boolean(presetFn(ctx));
          if (played) duckBgmForSfx(bgmDuckHoldMs);
          return played;
        } catch (_) {
          const fallbackPlayed = playDefaultEvent(ev);
          if (fallbackPlayed) duckBgmForSfx(bgmDuckHoldMs);
          return fallbackPlayed;
        }
      }

      // Priority 3: Classic pasture original MP3s / default synth
      const defPlayed = playDefaultEvent(ev);
      if (defPlayed) duckBgmForSfx(bgmDuckHoldMs);
      return defPlayed;
    }

    function setSkinAudio(nextAudio) {
      scoreComboPlaySeq += 1;
      stopActiveScoreCombo(audioCtx);
      activeSkinAudio = normalizeSkinAudio(nextAudio);
      if (enabled) {
        preloadSkinFiles();
      }
      syncBgmPlayback();
      return activeSkinAudio;
    }

    /* ---------------- Backward-Compatible & Semantic Public Playback API ---------------- */
    function playSheepBaa(optsArg) {
      return playEvent("sheep", optsArg);
    }

    function playDogBark(optsArg) {
      return playEvent("alert", optsArg);
    }

    function playWhistle(optsArg) {
      return playEvent("whistle", optsArg);
    }

    function playHero(optsArg) {
      return playEvent("hero", optsArg);
    }

    function playJump(optsArg) {
      return playEvent("jump", optsArg);
    }

    function playScore(optsArg) {
      return playEvent("score", optsArg);
    }

    function playTumble(optsArg) {
      return playEvent("tumble", optsArg);
    }

    function playAlert(optsArg) {
      return playEvent("alert", optsArg);
    }

    /** Soft playful two-note ding-dong (or active skin's jump/pet cue). */
    function playPet(optsArg) {
      if (!enabled) return false;
      if (activeSkinAudio) {
        return playEvent("jump", { force: true, ...(optsArg || {}) });
      }
      const ctx = getAudioCtx();
      const ok = ctx ? synthPetDingDong(ctx) : false;
      if (ok) duckBgmForSfx(bgmDuckHoldMs);
      return ok;
    }

    /** Soft pentatonic wind-chime triad (kept for backward compatibility & subtle confirmations). */
    function playChime(kind) {
      const ctx = getAudioCtx();
      if (!ctx) return false;
      try {
        const now = ctx.currentTime + 0.01;
        const notes = kind === "attention"
          ? [880, 1174.66]
          : [783.99, 987.77, 1174.66, 1567.98];
        notes.forEach((freq, idx) => {
          playTone(ctx, {
            type: "sine",
            startFreq: freq,
            endFreq: freq,
            startAt: now + idx * 0.075,
            dur: 0.24,
            peakGain: 0.048,
          });
        });
        duckBgmForSfx(bgmDuckHoldMs);
        return true;
      } catch (_) {
        return false;
      }
    }

    function setEnabled(next) {
      enabled = Boolean(next);
      try {
        if (storage) storage.setItem(STORAGE_KEY, enabled ? "1" : "0");
      } catch (_) { /* ignore */ }
      if (enabled) {
        unlock();
        preloadAllLazy();
      } else {
        scoreComboPlaySeq += 1;
        stopActiveScoreCombo(audioCtx);
      }
      return enabled;
    }

    function toggle() {
      return setEnabled(!enabled);
    }

    function setBgmEnabled(next) {
      const wasEnabled = bgmEnabled;
      bgmEnabled = Boolean(next);
      try {
        if (storage) storage.setItem(BGM_STORAGE_KEY, bgmEnabled ? "1" : "0");
      } catch (_) { /* ignore */ }
      if (bgmEnabled) {
        bindFirstGestureUnlock();
      }
      syncBgmPlayback({ forceNewPick: !wasEnabled && bgmEnabled && getActivePlaylist().length > 1 });
      return bgmEnabled;
    }

    function toggleBgm() {
      return setBgmEnabled(!bgmEnabled);
    }

    function hasBgm() {
      return getActivePlaylist().length > 0;
    }

    function getCurrentBgmTrack() {
      const playlist = getActivePlaylist();
      if (playlist.length === 0 || bgmCurrentIndex < 0 || bgmCurrentIndex >= playlist.length) {
        return null;
      }
      const item = playlist[bgmCurrentIndex];
      return {
        src: item.src,
        title: item.title || deriveTrackTitle(item.src, bgmCurrentIndex),
        index: bgmCurrentIndex,
        total: playlist.length,
      };
    }

    function getBgmLoopMode() {
      return bgmLoopMode;
    }

    function setBgmLoopMode(nextMode) {
      const normalized = normalizeBgmLoopMode(nextMode);
      const changed = normalized !== bgmLoopMode;
      bgmLoopMode = normalized;
      try {
        if (storage) storage.setItem(BGM_LOOP_STORAGE_KEY, bgmLoopMode);
      } catch (_) { /* ignore */ }
      if (changed && bgmEnabled && hasBgm()) {
        syncBgmPlayback();
      } else {
        notifyBgmChange();
      }
      return bgmLoopMode;
    }

    function toggleBgmLoopMode() {
      return setBgmLoopMode(bgmLoopMode === "single" ? "playlist" : "single");
    }

    function nextBgmTrack() {
      return advanceBgmTrack(true);
    }

    function getBgmVolumeScale() {
      return bgmVolumeScale;
    }

    function setBgmVolumeScale(nextScale) {
      const n = Number(nextScale);
      const clamped = Number.isFinite(n) ? clamp01(n > 1 ? n / 100 : n) : 1.0;
      bgmVolumeScale = Math.round(clamped * 1000) / 1000;
      try {
        if (storage) storage.setItem(BGM_VOLUME_STORAGE_KEY, String(bgmVolumeScale));
      } catch (_) { /* ignore */ }
      const eff = getEffectiveBgmVolume();
      if (bgmEl && bgmPlaying) {
        fadeAudioVolume(bgmEl, eff, Math.min(80, bgmFadeMs));
      }
      if (bgmSeamlessSession && !bgmSeamlessSession.disposed) {
        rampBgmMasterGain(eff, Math.min(80, bgmFadeMs));
      }
      notifyBgmChange();
      return bgmVolumeScale;
    }

    function getSfxVolume() {
      return sfxVolumeScale;
    }

    function setSfxVolume(nextScale) {
      const n = Number(nextScale);
      const clamped = Number.isFinite(n) ? clamp01(n > 1 ? n / 100 : n) : 1.0;
      sfxVolumeScale = Math.round(clamped * 1000) / 1000;
      try {
        if (storage) storage.setItem(SFX_VOLUME_STORAGE_KEY, String(sfxVolumeScale));
      } catch (_) { /* ignore */ }
      return sfxVolumeScale;
    }

    function getBgmState() {
      const playlist = getActivePlaylist();
      return {
        enabled: bgmEnabled,
        available: playlist.length > 0,
        url: bgmUrl || (activeSkinAudio && activeSkinAudio.bgm ? activeSkinAudio.bgm : null),
        volume: activeSkinAudio ? activeSkinAudio.bgmVolume : DEFAULT_BGM_VOLUME,
        volumeScale: bgmVolumeScale,
        effectiveVolume: getEffectiveBgmVolume(),
        playing: bgmPlaying,
        ducked: bgmDucked,
        pendingUnlock: bgmPendingUnlock,
        hiddenPaused: bgmHiddenPaused,
        loopMode: bgmLoopMode,
        seamlessActive: Boolean(bgmSeamlessSession && !bgmSeamlessSession.disposed),
        trackCount: playlist.length,
        track: getCurrentBgmTrack(),
      };
    }

    function onBgmChange(listener) {
      if (typeof listener !== "function") return () => {};
      bgmListeners.add(listener);
      return () => { bgmListeners.delete(listener); };
    }

    if (bgmEnabled && hasBgm()) {
      syncBgmPlayback();
    }

    return {
      isEnabled: () => enabled,
      setEnabled,
      toggle,
      isBgmEnabled: () => bgmEnabled,
      setBgmEnabled,
      toggleBgm,
      getBgmLoopMode,
      setBgmLoopMode,
      toggleBgmLoopMode,
      getBgmVolumeScale,
      setBgmVolumeScale,
      getSfxVolume,
      setSfxVolume,
      hasBgm,
      getCurrentBgmTrack,
      nextBgmTrack,
      getBgmState,
      onBgmChange,
      unlock,
      preloadAllLazy,
      setSkinAudio,
      getSkinAudio: () => activeSkinAudio,
      getDecodedCacheSize: () => decodedBuffers.size,
      getBgmDecodedCacheSize: () => bgmDecodedCache.size,
      resolveEventSource,
      playEvent,
      playHero,
      playJump,
      playScore,
      playTumble,
      playAlert,
      playSheepBaa,
      playDogBark,
      playWhistle,
      playPet,
      playChime,
    };
  }

  const api = Object.freeze({
    STORAGE_KEY,
    BGM_STORAGE_KEY,
    BGM_LOOP_STORAGE_KEY,
    BGM_VOLUME_STORAGE_KEY,
    SFX_VOLUME_STORAGE_KEY,
    BGM_LOOP_MODES,
    DEFAULT_BGM_LOOP_MODE,
    DEFAULT_BGM_VOLUME,
    MIN_BGM_VOLUME,
    MAX_BGM_VOLUME,
    MAX_BGM_PLAYLIST_ITEMS,
    MAX_BGM_TITLE_LEN,
    MAX_SCORE_COMBO_ITEMS,
    DEFAULT_BGM_FADE_MS,
    DEFAULT_BGM_CROSSFADE_SEC,
    DEFAULT_BGM_DUCK_FACTOR,
    AUDIO_URLS,
    AUDIO_PRESETS,
    AUDIO_EVENTS,
    DEFAULT_BAA_COOLDOWN_MS,
    DEFAULT_BARK_COOLDOWN_MS,
    DEFAULT_WHISTLE_COOLDOWN_MS,
    DEFAULT_EVENT_COOLDOWN_MS,
    DEFAULT_DOG_PRIORITY_SUPPRESS_MS,
    MAX_DECODED_BUFFERS,
    MAX_BGM_DECODED_BUFFERS,
    clampBgmVolume,
    normalizeBgmLoopMode,
    createEqualPowerCurves,
    analyzeLoopBounds,
    isSafeAudioUrl,
    normalizeSkinAudio,
    createSoundEngine,
  });
  global.ColliePastureSound = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);

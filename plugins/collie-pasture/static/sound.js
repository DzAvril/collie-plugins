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
    if (!preset && Object.keys(files).length === 0) return null;
    return Object.freeze({
      preset,
      files: Object.freeze(files),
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

    let enabled = false;
    try {
      if (storage && storage.getItem(STORAGE_KEY) === "1") {
        enabled = true;
      }
    } catch (_) {
      enabled = false;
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
    let unlockBound = false;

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
      if (!enabled || !activeSkinAudio || !activeSkinAudio.files) return;
      for (const url of Object.values(activeSkinAudio.files)) {
        if (url) loadUrlSample(`custom:${url}`, url);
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

    function playDecodedBuffer(ctx, buf, gainVal, sampleKey) {
      if (!ctx || !buf) return false;
      try {
        const src = ctx.createBufferSource();
        src.buffer = buf;
        const gain = ctx.createGain();
        setVal(gain.gain, gainVal ?? 0.68, ctx.currentTime);
        src.connect(gain);
        gain.connect(ctx.destination);
        if (sampleKey === "sheep") {
          activeSheepSource = src;
          src.onended = () => { if (activeSheepSource === src) activeSheepSource = null; };
        }
        src.start(0);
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
      if (!enabled) return false;
      const ctx = getAudioCtx();
      if (!ctx) return false;
      if (ctx.state === "suspended" && typeof ctx.resume === "function") {
        ctx.resume().catch(() => {});
      }
      return true;
    }

    function bindFirstGestureUnlock() {
      if (unlockBound || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
      unlockBound = true;
      const onGesture = () => {
        if (enabled) unlock();
        if (audioCtx && audioCtx.state === "running") {
          window.removeEventListener("pointerdown", onGesture, true);
          window.removeEventListener("keydown", onGesture, true);
        }
      };
      window.addEventListener("pointerdown", onGesture, true);
      window.addEventListener("keydown", onGesture, true);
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
      setVal(gain.gain, 0.0001, startAt);
      rampLin(gain.gain, peakGain, startAt + atk);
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
      setVal(gain.gain, 0.0001, startAt);
      rampLin(gain.gain, peakGain, startAt + Math.min(0.015, dur * 0.25));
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
        setVal(env.gain, 0.0001, now);
        rampLin(env.gain, 0.11, now + 0.045);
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
          setVal(env.gain, 0.0001, t0);
          rampLin(env.gain, b.gain, t0 + 0.014);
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
            rampLin(nGain.gain, 0.05, t0 + 0.008);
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

    function resolveEventSource(eventName) {
      const ev = typeof eventName === "string" ? eventName.trim().toLowerCase() : "";
      if (!AUDIO_EVENT_SET.has(ev)) return null;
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

      // Priority 1: Skin custom audio file (falls back to preset -> default pasture on failure)
      if (customUrl) {
        return playCustomUrlOrFallback(customUrl, ev, EVENT_GAINS[ev] || 0.68, (ctx) => {
          if (presetFn) {
            try { return Boolean(presetFn(ctx)); } catch (_) { /* fall through */ }
          }
          return playDefaultEvent(ev);
        });
      }

      // Priority 2: Skin WebAudio synthesis preset (zero fetch)
      if (presetFn) {
        const ctx = getAudioCtx();
        if (!ctx) return false;
        try {
          return Boolean(presetFn(ctx));
        } catch (_) {
          return playDefaultEvent(ev);
        }
      }

      // Priority 3: Classic pasture original MP3s / default synth
      return playDefaultEvent(ev);
    }

    function setSkinAudio(nextAudio) {
      activeSkinAudio = normalizeSkinAudio(nextAudio);
      if (enabled) {
        preloadSkinFiles();
      }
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
      return ctx ? synthPetDingDong(ctx) : false;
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
      }
      return enabled;
    }

    function toggle() {
      return setEnabled(!enabled);
    }

    return {
      isEnabled: () => enabled,
      setEnabled,
      toggle,
      unlock,
      preloadAllLazy,
      setSkinAudio,
      getSkinAudio: () => activeSkinAudio,
      getDecodedCacheSize: () => decodedBuffers.size,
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
    AUDIO_URLS,
    AUDIO_PRESETS,
    AUDIO_EVENTS,
    DEFAULT_BAA_COOLDOWN_MS,
    DEFAULT_BARK_COOLDOWN_MS,
    DEFAULT_WHISTLE_COOLDOWN_MS,
    DEFAULT_EVENT_COOLDOWN_MS,
    DEFAULT_DOG_PRIORITY_SUPPRESS_MS,
    MAX_DECODED_BUFFERS,
    isSafeAudioUrl,
    normalizeSkinAudio,
    createSoundEngine,
  });
  global.ColliePastureSound = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);

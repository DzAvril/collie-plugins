/* Natural Pasture Sound Effects (Lazy-Loaded Real Audio with Web Audio Synthesis Fallback, Default Muted):
   - Strictly muted by default; never fetches or plays audio without explicit user opt-in
   - Persists opt-in state in localStorage["collie.pasture.sound"]
   - Lazy-loads compact real MP3 samples on first opt-in / play (zero initial page-load penalty):
     * ./audio/sheep-baa.mp3  — real sheep bleat ("咩~") on task completion
     * ./audio/dog-bark.mp3   — real crisp double dog bark ("汪！汪！") on new pending decision
     * ./audio/whistle.mp3    — real shepherd whistle on Whistle Rally
   - Graceful fallback to Web Audio synthesis if fetch/decode fails; preserves anti-spam cooldowns
*/
(function (global) {
  "use strict";

  const STORAGE_KEY = "collie.pasture.sound";
  const DEFAULT_BAA_COOLDOWN_MS = 1800;
  const DEFAULT_BARK_COOLDOWN_MS = 2500;
  const DEFAULT_WHISTLE_COOLDOWN_MS = 1000;
  const DEFAULT_DOG_PRIORITY_SUPPRESS_MS = 2000;

  const AUDIO_URLS = Object.freeze({
    sheep: "./audio/sheep-baa.mp3",
    dog: "./audio/dog-bark.mp3",
    whistle: "./audio/whistle.mp3",
  });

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
    const dogPrioritySuppressMs = Number(cfg.dogPrioritySuppressMs ?? DEFAULT_DOG_PRIORITY_SUPPRESS_MS);

    let enabled = false;
    try {
      if (storage && storage.getItem(STORAGE_KEY) === "1") {
        enabled = true;
      }
    } catch (_) {
      enabled = false;
    }

    let audioCtx = null;
    let noiseBuffer = null;
    let lastBaaAt = -Infinity;
    let lastBarkAt = -Infinity;
    let lastWhistleAt = -Infinity;
    let lastDogPriorityAt = -Infinity;
    let activeSheepSource = null;
    let unlockBound = false;

    // Lazy-loaded decoded AudioBuffer cache & in-flight promise dedup (never fetched while muted!)
    const decodedBuffers = new Map(); // key -> AudioBuffer
    const loadingPromises = new Map(); // key -> Promise<AudioBuffer | null>
    const failedKeys = new Set();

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

    function loadSample(key) {
      if (!enabled) return Promise.resolve(null);
      if (decodedBuffers.has(key)) return Promise.resolve(decodedBuffers.get(key));
      if (failedKeys.has(key)) return Promise.resolve(null);
      if (loadingPromises.has(key)) return loadingPromises.get(key);
      const url = AUDIO_URLS[key];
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
          decodedBuffers.set(key, buf);
          loadingPromises.delete(key);
          return buf;
        })
        .catch(() => {
          failedKeys.add(key);
          loadingPromises.delete(key);
          return null;
        });

      loadingPromises.set(key, p);
      return p;
    }

    function preloadAllLazy() {
      if (!enabled) return;
      loadSample("sheep");
      loadSample("dog");
      loadSample("whistle");
    }

    function playDecodedBuffer(ctx, buf, gainVal, sampleKey) {
      if (!ctx || !buf) return false;
      try {
        const src = ctx.createBufferSource();
        src.buffer = buf;
        const gain = ctx.createGain();
        gain.gain.setValueAtTime(gainVal ?? 0.68, ctx.currentTime);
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
      const cached = decodedBuffers.get(key);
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
        // Re-check dog priority if sheep finished decoding right after a dog bark!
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
      if (noiseBuffer && noiseBuffer.sampleRate === ctx.sampleRate) return noiseBuffer;
      const len = Math.max(1, Math.floor(ctx.sampleRate * 0.12));
      const buf = ctx.createBuffer(1, len, ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < len; i++) {
        data[i] = Math.random() * 2 - 1;
      }
      noiseBuffer = buf;
      return buf;
    }

    function playTone(ctx, { type, startFreq, endFreq, startAt, dur, peakGain }) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type || "sine";
      osc.frequency.setValueAtTime(startFreq, startAt);
      if (endFreq && endFreq !== startFreq) {
        osc.frequency.exponentialRampToValueAtTime(endFreq, startAt + dur);
      }
      gain.gain.setValueAtTime(0.0001, startAt);
      gain.gain.linearRampToValueAtTime(peakGain || 0.06, startAt + Math.min(0.025, dur * 0.25));
      gain.gain.exponentialRampToValueAtTime(0.0001, startAt + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(startAt);
      osc.stop(startAt + dur + 0.02);
    }

    /* ---------------- Fallback Synthesizers (used only if MP3 load/decode fails) ---------------- */
    function synthSheepBaa(ctx) {
      try {
        const now = ctx.currentTime + 0.01;
        const dur = 0.46;
        const osc = ctx.createOscillator();
        osc.type = "sawtooth";
        osc.frequency.setValueAtTime(215, now);
        osc.frequency.linearRampToValueAtTime(248, now + 0.09);
        osc.frequency.exponentialRampToValueAtTime(222, now + 0.30);
        osc.frequency.exponentialRampToValueAtTime(188, now + dur);

        const lfo = ctx.createOscillator();
        const lfoDepth = ctx.createGain();
        lfo.type = "sine";
        lfo.frequency.setValueAtTime(7.6, now);
        lfoDepth.gain.setValueAtTime(13.5, now);
        lfo.connect(lfoDepth);
        lfoDepth.connect(osc.frequency);

        const f1 = ctx.createBiquadFilter();
        f1.type = "bandpass";
        f1.frequency.setValueAtTime(620, now);
        f1.frequency.linearRampToValueAtTime(560, now + dur);
        f1.Q.setValueAtTime(4.0, now);

        const f2 = ctx.createBiquadFilter();
        f2.type = "bandpass";
        f2.frequency.setValueAtTime(1520, now);
        f2.frequency.linearRampToValueAtTime(1320, now + dur);
        f2.Q.setValueAtTime(5.2, now);

        const lp = ctx.createBiquadFilter();
        lp.type = "lowpass";
        lp.frequency.setValueAtTime(2400, now);

        const env = ctx.createGain();
        env.gain.setValueAtTime(0.0001, now);
        env.gain.linearRampToValueAtTime(0.11, now + 0.045);
        env.gain.exponentialRampToValueAtTime(0.0001, now + dur);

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
        const barks = [
          { offset: 0.0, dur: 0.095, fStart: 420, fPeak: 480, fEnd: 195, formant: 680, gain: 0.125 },
          { offset: 0.145, dur: 0.11, fStart: 465, fPeak: 530, fEnd: 215, formant: 760, gain: 0.135 },
        ];
        const nBuf = getNoiseBuffer(ctx);
        for (const b of barks) {
          const t0 = base + b.offset;
          const osc = ctx.createOscillator();
          osc.type = "sawtooth";
          osc.frequency.setValueAtTime(b.fStart, t0);
          osc.frequency.linearRampToValueAtTime(b.fPeak, t0 + 0.018);
          osc.frequency.exponentialRampToValueAtTime(b.fEnd, t0 + b.dur);
          const bodyFilter = ctx.createBiquadFilter();
          bodyFilter.type = "bandpass";
          bodyFilter.frequency.setValueAtTime(b.formant, t0);
          bodyFilter.Q.setValueAtTime(2.2, t0);
          const env = ctx.createGain();
          env.gain.setValueAtTime(0.0001, t0);
          env.gain.linearRampToValueAtTime(b.gain, t0 + 0.014);
          env.gain.exponentialRampToValueAtTime(0.0001, t0 + b.dur);
          osc.connect(bodyFilter);
          bodyFilter.connect(env);
          env.connect(ctx.destination);
          osc.start(t0);
          osc.stop(t0 + b.dur + 0.02);

          const noise = ctx.createBufferSource();
          noise.buffer = nBuf;
          const nGain = ctx.createGain();
          nGain.gain.setValueAtTime(0.0001, t0);
          nGain.gain.linearRampToValueAtTime(0.05, t0 + 0.008);
          nGain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.042);
          noise.connect(nGain);
          nGain.connect(ctx.destination);
          noise.start(t0);
          noise.stop(t0 + 0.05);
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

    /* ---------------- Public Playback API (Priority: Dog Bark > Sheep Baa) ---------------- */
    function playSheepBaa(optsArg) {
      const force = Boolean(optsArg && optsArg.force);
      if (!enabled) return false;
      const ts = nowFn();
      // Dog bark (pending decision alert) strictly outranks sheep baa within dogPrioritySuppressMs!
      if (!force && (ts - lastDogPriorityAt) < dogPrioritySuppressMs) return false;
      if (!force && (ts - lastBaaAt) < baaCooldownMs) return false;
      lastBaaAt = ts;
      return playRealOrFallback("sheep", 0.66, synthSheepBaa);
    }

    function playDogBark(optsArg) {
      const force = Boolean(optsArg && optsArg.force);
      if (!enabled) return false;
      const ts = nowFn();
      if (!force && (ts - lastBarkAt) < barkCooldownMs) return false;
      lastBarkAt = ts;
      lastDogPriorityAt = ts;
      // Interrupt any currently playing sheep baa so the shepherd dog bark is crystal clear
      if (activeSheepSource) {
        try { activeSheepSource.stop(); } catch (_) {}
        activeSheepSource = null;
      }
      return playRealOrFallback("dog", 0.72, synthDogBark);
    }

    function playWhistle(optsArg) {
      const force = Boolean(optsArg && optsArg.force);
      if (!enabled) return false;
      const ts = nowFn();
      if (!force && (ts - lastWhistleAt) < whistleCooldownMs) return false;
      lastWhistleAt = ts;
      return playRealOrFallback("whistle", 0.58, synthWhistle);
    }

    /** Soft playful two-note ding-dong (for double-click petting easter egg). */
    function playPet() {
      const ctx = getAudioCtx();
      if (!ctx) return false;
      try {
        const now = ctx.currentTime + 0.01;
        playTone(ctx, { type: "triangle", startFreq: 1046.5, endFreq: 1046.5, startAt: now, dur: 0.11, peakGain: 0.055 });
        playTone(ctx, { type: "sine", startFreq: 1318.5, endFreq: 1318.5, startAt: now + 0.09, dur: 0.16, peakGain: 0.06 });
        return true;
      } catch (_) {
        return false;
      }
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
    DEFAULT_BAA_COOLDOWN_MS,
    DEFAULT_BARK_COOLDOWN_MS,
    DEFAULT_WHISTLE_COOLDOWN_MS,
    DEFAULT_DOG_PRIORITY_SUPPRESS_MS,
    createSoundEngine,
  });
  global.ColliePastureSound = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);

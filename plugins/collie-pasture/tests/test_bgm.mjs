import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const sprites = require(path.join(ROOT, "static/sprites.js"));
const soundMod = require(path.join(ROOT, "static/sound.js"));

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    _map: map,
  };
}

function createFakeTimers() {
  let now = 1000;
  let nextId = 1;
  const timeouts = new Map();
  const intervals = new Map();

  function setTimeoutFn(fn, ms) {
    const id = nextId++;
    timeouts.set(id, { fn, at: now + Math.max(0, Number(ms) || 0) });
    return id;
  }
  function clearTimeoutFn(id) {
    timeouts.delete(id);
  }
  function setIntervalFn(fn, ms) {
    const id = nextId++;
    const step = Math.max(1, Number(ms) || 1);
    intervals.set(id, { fn, step, at: now + step });
    return id;
  }
  function clearIntervalFn(id) {
    intervals.delete(id);
  }
  function advance(ms) {
    const target = now + ms;
    while (true) {
      let nextTime = Infinity;
      let kind = null;
      let pickId = null;
      for (const [id, t] of timeouts.entries()) {
        if (t.at <= target && t.at < nextTime) {
          nextTime = t.at;
          kind = "timeout";
          pickId = id;
        }
      }
      for (const [id, iv] of intervals.entries()) {
        if (iv.at <= target && iv.at < nextTime) {
          nextTime = iv.at;
          kind = "interval";
          pickId = id;
        }
      }
      if (kind === null) break;
      now = nextTime;
      if (kind === "timeout") {
        const entry = timeouts.get(pickId);
        timeouts.delete(pickId);
        if (entry) entry.fn();
      } else {
        const entry = intervals.get(pickId);
        if (entry) {
          entry.at = now + entry.step;
          entry.fn();
        }
      }
    }
    now = target;
  }
  return {
    now: () => now,
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
    setInterval: setIntervalFn,
    clearInterval: clearIntervalFn,
    advance,
  };
}

function createFakeAudioFactory(opts = {}) {
  const created = [];
  let rejectNextPlay = Boolean(opts.rejectNextPlay);
  const createAudio = (url) => {
    const listeners = new Map();
    const el = {
      src: url,
      loop: false,
      preload: "auto",
      volume: 1,
      paused: true,
      playCalls: 0,
      pauseCalls: 0,
      loadCalls: 0,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        if (listeners.has(type)) listeners.get(type).delete(fn);
      },
      dispatch(type) {
        const set = listeners.get(type);
        if (set) {
          for (const fn of [...set]) fn();
        }
        if (type === "ended" && typeof this.onended === "function") {
          this.onended();
        }
      },
      play() {
        this.playCalls += 1;
        if (rejectNextPlay) {
          rejectNextPlay = false;
          this.paused = true;
          return Promise.reject(Object.assign(new Error("Autoplay blocked"), { name: "NotAllowedError" }));
        }
        this.paused = false;
        return Promise.resolve();
      },
      pause() {
        this.pauseCalls += 1;
        this.paused = true;
      },
      load() {
        this.loadCalls += 1;
      },
    };
    created.push(el);
    return el;
  };
  return {
    created,
    createAudio,
    setRejectNextPlay(v) { rejectNextPlay = Boolean(v); },
  };
}

function createFakeAudioContextCtor() {
  return class FakeAudioContext {
    constructor() {
      this.state = "running";
      this.currentTime = 0;
      this.sampleRate = 44100;
      this.destination = {};
    }
    resume() {
      this.state = "running";
      return Promise.resolve();
    }
    createOscillator() {
      return {
        type: "sine",
        frequency: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {},
        start() {},
        stop() {},
      };
    }
    createGain() {
      return {
        gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {},
      };
    }
    createBiquadFilter() {
      return {
        type: "lowpass",
        frequency: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} },
        Q: { setValueAtTime() {} },
        connect() {},
      };
    }
    createBuffer(ch, len, sr) {
      return { sampleRate: sr, getChannelData: () => new Float32Array(len) };
    }
    createBufferSource() {
      return { buffer: null, connect() {}, start() {}, stop() {}, onended: null };
    }
  };
}

function createEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      if (listeners.has(type)) listeners.get(type).delete(fn);
    },
    dispatch(type) {
      const set = listeners.get(type);
      if (!set) return;
      for (const fn of [...set]) fn();
    },
  };
}

test("BGM protocol: sprites.js forwards audio.bgm & bgmVolume with clamping and backward compatibility", () => {
  // Built-in skins keep backward compatibility: pasture audio=null, shanshui bgm=null
  assert.equal(sprites.BUILTIN_SKINS.pasture.audio, null);
  assert.equal(sprites.BUILTIN_SKINS.shanshui.audio.preset, "shanshui");
  assert.equal(sprites.BUILTIN_SKINS.shanshui.audio.bgm, null);
  assert.equal(sprites.BUILTIN_SKINS.shanshui.audio.bgmVolume, 0.2);

  // External skin with bgm + preset + volume clamping
  const registered = sprites.registerExternalSkins([
    {
      id: "bgm-pack",
      name: "BGM Pack",
      backdrops: { day: "./skins/bgm-pack/bg.webp" },
      audio: {
        preset: "xianxia",
        bgm: "./skins/bgm-pack/audio/bgm.mp3",
        bgmVolume: 0.32,
      },
    },
    {
      id: "bgm-only-clamp",
      name: "BGM Only",
      backdrops: { day: "./skins/bgm-only-clamp/bg.webp" },
      audio: {
        bgm: "./skins/bgm-only-clamp/audio/loop.ogg",
        bgmVolume: 0.99,
      },
    },
    {
      id: "bgm-default-vol",
      name: "BGM Default Vol",
      backdrops: { day: "./skins/bgm-default-vol/bg.webp" },
      audio: {
        bgm: "./skins/bgm-default-vol/audio/loop.wav",
      },
    },
    {
      id: "no-bgm-legacy",
      name: "No BGM",
      backdrops: { day: "./skins/no-bgm-legacy/bg.webp" },
    },
  ]);

  const byId = Object.fromEntries(registered.map((s) => [s.id, s]));
  assert.equal(byId["bgm-pack"].audio.preset, "xianxia");
  assert.equal(byId["bgm-pack"].audio.bgm, "./skins/bgm-pack/audio/bgm.mp3");
  assert.equal(byId["bgm-pack"].audio.bgmVolume, 0.32);

  assert.equal(byId["bgm-only-clamp"].audio.preset, null);
  assert.equal(byId["bgm-only-clamp"].audio.bgm, "./skins/bgm-only-clamp/audio/loop.ogg");
  assert.equal(byId["bgm-only-clamp"].audio.bgmVolume, 0.5);

  assert.equal(byId["bgm-default-vol"].audio.bgm, "./skins/bgm-default-vol/audio/loop.wav");
  assert.equal(byId["bgm-default-vol"].audio.bgmVolume, 0.2);

  assert.equal(byId["no-bgm-legacy"].audio, null);
  sprites.unregisterExternalSkins();
});

test("BGM engine: default muted (zero fetch/Audio), independent of SFX toggle, loop & fade in/out", async () => {
  const storage = createMemoryStorage();
  const timers = createFakeTimers();
  const audioFactory = createFakeAudioFactory();
  const FakeAudioCtx = createFakeAudioContextCtor();
  const fetched = [];

  const engine = soundMod.createSoundEngine({
    storage,
    now: timers.now,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    createAudio: audioFactory.createAudio,
    AudioContext: FakeAudioCtx,
    fetch: (url) => { fetched.push(url); return Promise.resolve({ ok: false }); },
    window: createEventTarget(),
    document: Object.assign(createEventTarget(), { hidden: false }),
    bgmFadeMs: 400,
  });

  // 1. Default muted: bgm=false, sfx=false
  assert.equal(engine.isBgmEnabled(), false);
  assert.equal(engine.isEnabled(), false);
  assert.equal(engine.hasBgm(), false);

  // Set skin audio with BGM while BGM is muted -> 0 Audio elements, 0 fetches!
  engine.setSkinAudio({
    preset: "xianxia",
    bgm: "./skins/demo/audio/bgm.mp3",
    bgmVolume: 0.28,
  });
  assert.equal(engine.hasBgm(), true);
  assert.equal(audioFactory.created.length, 0, "Muted BGM must not create Audio element or fetch");
  assert.equal(fetched.length, 0);

  // 2. Enabling SFX does NOT enable BGM
  engine.setEnabled(true);
  assert.equal(engine.isEnabled(), true);
  assert.equal(engine.isBgmEnabled(), false);
  assert.equal(audioFactory.created.length, 0, "Enabling SFX must not start BGM");

  // 3. Disabling SFX then enabling BGM works independently (BGM on, SFX off)
  engine.setEnabled(false);
  engine.setBgmEnabled(true);
  assert.equal(engine.isEnabled(), false);
  assert.equal(engine.isBgmEnabled(), true);
  assert.equal(storage.getItem(soundMod.BGM_STORAGE_KEY), "1");
  assert.equal(storage.getItem(soundMod.STORAGE_KEY), "0");

  await Promise.resolve();
  assert.equal(audioFactory.created.length, 1);
  const track1 = audioFactory.created[0];
  assert.equal(track1.src, "./skins/demo/audio/bgm.mp3");
  assert.equal(track1.loop, true);
  assert.equal(track1.paused, false);
  assert.equal(engine.getBgmState().playing, true);
  assert.ok(track1.volume < 0.28, "Fade-in should start from 0 before advancing timers");

  // Advance through 400ms fade-in
  timers.advance(450);
  assert.ok(Math.abs(track1.volume - 0.28) < 0.005, `Expected fade-in volume ~0.28, got ${track1.volume}`);

  // 4. Turning off BGM smoothly fades out and pauses
  engine.setBgmEnabled(false);
  assert.equal(storage.getItem(soundMod.BGM_STORAGE_KEY), "0");
  assert.equal(engine.getBgmState().playing, false);
  timers.advance(200);
  assert.ok(track1.volume > 0 && track1.volume < 0.28, "Fade-out should ramp smoothly mid-way");
  timers.advance(250);
  assert.equal(track1.volume, 0);
  assert.equal(track1.paused, true);
});

test("BGM engine: skin switching cross-fades to new track and fades out cleanly on skin without BGM", async () => {
  const storage = createMemoryStorage();
  const timers = createFakeTimers();
  const audioFactory = createFakeAudioFactory();

  const engine = soundMod.createSoundEngine({
    storage,
    now: timers.now,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    createAudio: audioFactory.createAudio,
    window: createEventTarget(),
    document: Object.assign(createEventTarget(), { hidden: false }),
    bgmFadeMs: 400,
  });

  engine.setSkinAudio({ bgm: "./skins/a/audio/bgm-a.mp3", bgmVolume: 0.22 });
  engine.setBgmEnabled(true);
  await Promise.resolve();
  timers.advance(450);

  const trackA = audioFactory.created[0];
  assert.equal(trackA.paused, false);
  assert.ok(Math.abs(trackA.volume - 0.22) < 0.005);

  // Switch to skin B with different BGM
  engine.setSkinAudio({ bgm: "./skins/b/audio/bgm-b.ogg", bgmVolume: 0.36 });
  await Promise.resolve();
  assert.equal(audioFactory.created.length, 2);
  const trackB = audioFactory.created[1];
  assert.equal(trackB.src, "./skins/b/audio/bgm-b.ogg");
  assert.equal(trackB.loop, true);

  timers.advance(450);
  assert.equal(trackA.volume, 0);
  assert.equal(trackA.paused, true);
  assert.equal(trackB.paused, false);
  assert.ok(Math.abs(trackB.volume - 0.36) < 0.005);

  // Switch to built-in skin without BGM (pasture -> null)
  engine.setSkinAudio(null);
  assert.equal(engine.hasBgm(), false);
  assert.equal(engine.getBgmState().playing, false);
  timers.advance(450);
  assert.equal(trackB.volume, 0);
  assert.equal(trackB.paused, true);
});

test("BGM engine: SFX ducking reduces BGM by ~45% during any SFX event and restores smoothly", async () => {
  const storage = createMemoryStorage();
  const timers = createFakeTimers();
  const audioFactory = createFakeAudioFactory();
  const FakeAudioCtx = createFakeAudioContextCtor();

  const engine = soundMod.createSoundEngine({
    storage,
    now: timers.now,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    createAudio: audioFactory.createAudio,
    AudioContext: FakeAudioCtx,
    window: createEventTarget(),
    document: Object.assign(createEventTarget(), { hidden: false }),
    bgmFadeMs: 400,
    bgmDuckFactor: 0.55,
    bgmDuckHoldMs: 500,
    bgmDuckFadeInMs: 50,
    bgmDuckFadeOutMs: 200,
  });

  engine.setSkinAudio({
    preset: "cartoon",
    bgm: "./skins/demo/audio/bgm.mp3",
    bgmVolume: 0.30,
  });
  engine.setEnabled(true);
  engine.setBgmEnabled(true);
  await Promise.resolve();
  timers.advance(450);

  const track = audioFactory.created[0];
  assert.ok(Math.abs(track.volume - 0.30) < 0.005);

  // Trigger each SFX event and verify ducking + smooth restore
  for (const ev of ["hero", "sheep", "alert", "whistle", "jump", "score", "tumble"]) {
    const played = engine.playEvent(ev, { force: true });
    assert.equal(played, true, `Event ${ev} should play`);
    assert.equal(engine.getBgmState().ducked, true, `BGM should be ducked during ${ev}`);
    timers.advance(100);
    assert.ok(
      Math.abs(track.volume - 0.30 * 0.55) < 0.01,
      `Expected ducked volume ~0.165 for ${ev}, got ${track.volume}`
    );
    timers.advance(700);
    assert.equal(engine.getBgmState().ducked, false, `BGM ducking should end after ${ev}`);
    assert.ok(
      Math.abs(track.volume - 0.30) < 0.01,
      `Expected restored volume ~0.30 after ${ev}, got ${track.volume}`
    );
  }
});

test("BGM engine: autoplay policy fallback unlocks on first gesture & visibilitychange pauses/resumes", async () => {
  const storage = createMemoryStorage({ [soundMod.BGM_STORAGE_KEY]: "1" });
  const timers = createFakeTimers();
  const audioFactory = createFakeAudioFactory({ rejectNextPlay: true });
  const win = createEventTarget();
  const doc = Object.assign(createEventTarget(), { hidden: false, visibilityState: "visible" });

  const engine = soundMod.createSoundEngine({
    storage,
    now: timers.now,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    createAudio: audioFactory.createAudio,
    window: win,
    document: doc,
    bgmFadeMs: 400,
  });

  // Page refresh with BGM=1: browser blocks autoplay -> zero crash, pendingUnlock=true
  engine.setSkinAudio({ bgm: "./skins/demo/audio/bgm.mp3", bgmVolume: 0.24 });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(engine.getBgmState().pendingUnlock, true);
  assert.equal(engine.getBgmState().playing, false);

  // First user gesture unlocks and starts playing with fade-in
  win.dispatch("pointerdown");
  await Promise.resolve();
  timers.advance(450);
  const track = audioFactory.created[0];
  assert.equal(engine.getBgmState().pendingUnlock, false);
  assert.equal(engine.getBgmState().playing, true);
  assert.equal(track.paused, false);
  assert.ok(Math.abs(track.volume - 0.24) < 0.005);

  // Tab hidden -> pauses immediately
  doc.hidden = true;
  doc.visibilityState = "hidden";
  doc.dispatch("visibilitychange");
  assert.equal(track.paused, true);
  assert.equal(engine.getBgmState().hiddenPaused, true);
  assert.equal(engine.getBgmState().playing, false);

  // Tab visible -> resumes with fade-in
  doc.hidden = false;
  doc.visibilityState = "visible";
  doc.dispatch("visibilitychange");
  await Promise.resolve();
  timers.advance(450);
  assert.equal(track.paused, false);
  assert.equal(engine.getBgmState().hiddenPaused, false);
  assert.equal(engine.getBgmState().playing, true);
  assert.ok(Math.abs(track.volume - 0.24) < 0.005);
});

test("BGM top-bar UI wiring in index.html, style.css, and app.js", () => {
  const html = fs.readFileSync(path.join(ROOT, "static/index.html"), "utf8");
  const css = fs.readFileSync(path.join(ROOT, "static/style.css"), "utf8");
  const app = fs.readFileSync(path.join(ROOT, "static/app.js"), "utf8");

  assert.ok(html.includes('id="btn-bgm"'), "index.html must include #btn-bgm button");
  assert.ok(html.includes('id="btn-bgm-next"'), "index.html must include #btn-bgm-next button");
  assert.ok(html.includes('id="bgm-icon-off"') && html.includes('id="bgm-icon-on"'), "index.html must include BGM on/off SVG icons");
  assert.ok(html.indexOf('id="btn-sound"') < html.indexOf('id="btn-bgm"'), "#btn-bgm should sit beside #btn-sound");
  assert.ok(html.indexOf('id="btn-bgm"') < html.indexOf('id="btn-bgm-next"'), "#btn-bgm-next should sit beside #btn-bgm");
  assert.ok(css.includes(".btn-bgm.is-unavailable"), "style.css must style unavailable BGM button state");
  assert.ok(css.includes(".btn-bgm-next"), "style.css must style compact .btn-bgm-next button");
  assert.ok(app.includes("function syncBgmBtn()"), "app.js must define syncBgmBtn()");
  assert.ok(app.includes("sound.toggleBgm()"), "app.js must wire #btn-bgm click to sound.toggleBgm()");
  assert.ok(app.includes("sound.nextBgmTrack()"), "app.js must wire next track switch to sound.nextBgmTrack()");
  assert.ok(app.includes("sound.getCurrentBgmTrack"), "app.js must read current track for tooltip");
  assert.ok(app.includes('addEventListener("contextmenu"'), "app.js must support right-click quick track skip on #btn-bgm");
  assert.ok(app.includes("当前皮肤暂无背景音乐"), "app.js must show unavailable tooltip when skin has no BGM");
});

test("BGM playlist protocol: sprites.js normalizes bgmPlaylist (array/object/mixed/dedup/cap) & keeps audio.bgm", () => {
  assert.deepEqual(sprites.BUILTIN_SKINS.shanshui.audio.bgmPlaylist, []);

  const manyTracks = Array.from({ length: 24 }, (_, i) => ({
    src: `./skins/pl-cap/audio/t${i}.mp3`,
    title: `Track ${i + 1}`,
  }));

  const registered = sprites.registerExternalSkins([
    {
      id: "pl-mixed",
      name: "Playlist Mixed",
      backdrops: { day: "./skins/pl-mixed/bg.webp" },
      audio: {
        preset: "arcade8bit",
        bgm: "./skins/pl-mixed/audio/ground.mp3",
        bgmList: [
          { src: "./skins/pl-mixed/audio/ground.mp3", title: "Ground Stage BGM" },
          "./skins/pl-mixed/audio/underground.ogg",
          { src: "./skins/pl-mixed/audio/castle.wav", title: "X".repeat(80) },
        ],
        bgmVolume: 0.26,
      },
    },
    {
      id: "pl-cap",
      name: "Playlist Cap",
      backdrops: { day: "./skins/pl-cap/bg.webp" },
      audio: {
        bgm: manyTracks,
      },
    },
  ]);

  const byId = Object.fromEntries(registered.map((s) => [s.id, s]));
  assert.equal(byId["pl-mixed"].audio.bgm, "./skins/pl-mixed/audio/ground.mp3");
  assert.equal(byId["pl-mixed"].audio.bgmPlaylist.length, 3);
  assert.deepEqual(byId["pl-mixed"].audio.bgmPlaylist[0], {
    src: "./skins/pl-mixed/audio/ground.mp3",
    title: "Ground Stage BGM",
  });
  assert.deepEqual(byId["pl-mixed"].audio.bgmPlaylist[1], {
    src: "./skins/pl-mixed/audio/underground.ogg",
    title: "",
  });
  assert.equal(byId["pl-mixed"].audio.bgmPlaylist[2].title.length, 64);

  assert.equal(byId["pl-cap"].audio.bgmPlaylist.length, 20);
  assert.equal(byId["pl-cap"].audio.bgm, "./skins/pl-cap/audio/t0.mp3");
  sprites.unregisterExternalSkins();
});

test("BGM multi-track engine: strict lazy single load, shuffle-bag without repeats, ended auto-advance, nextBgmTrack cross-fade & ducking", async () => {
  const storage = createMemoryStorage();
  const timers = createFakeTimers();
  const audioFactory = createFakeAudioFactory();
  const FakeAudioCtx = createFakeAudioContextCtor();
  const doc = Object.assign(createEventTarget(), { hidden: false, visibilityState: "visible" });
  let randStep = 0;
  const deterministicRandom = () => {
    randStep += 1;
    return ((randStep * 37) % 100) / 100;
  };

  const playlist = [
    { src: "./skins/retro-arcade/audio/meadow-stage.mp3", title: "Meadow Stage BGM" },
    { src: "./skins/retro-arcade/audio/cavern-stage.mp3", title: "Cavern Stage BGM" },
    { src: "./skins/retro-arcade/audio/bonus-stage.mp3", title: "Bonus Stage Theme" },
    { src: "./skins/retro-arcade/audio/fortress-stage.mp3", title: "" },
  ];

  const engine = soundMod.createSoundEngine({
    storage,
    now: timers.now,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    createAudio: audioFactory.createAudio,
    AudioContext: FakeAudioCtx,
    window: createEventTarget(),
    document: doc,
    random: deterministicRandom,
    bgmFadeMs: 480,
    bgmDuckFactor: 0.55,
    bgmDuckHoldMs: 500,
    bgmDuckFadeInMs: 50,
    bgmDuckFadeOutMs: 200,
  });

  // 1. Muted: zero Audio elements created even with 4-track playlist
  engine.setSkinAudio({
    preset: "arcade8bit",
    bgmPlaylist: playlist,
    bgmVolume: 0.25,
  });
  assert.equal(engine.hasBgm(), true);
  assert.equal(engine.getBgmState().trackCount, 4);
  assert.equal(engine.getCurrentBgmTrack(), null);
  assert.equal(audioFactory.created.length, 0, "Muted multi-track BGM must create 0 Audio elements");

  // 2. Enable BGM: strictly loads ONLY 1 track (not all 4), loop=false
  engine.setBgmEnabled(true);
  await Promise.resolve();
  assert.equal(audioFactory.created.length, 1, "Multi-track BGM must lazily load only the active track");
  const firstEl = audioFactory.created[0];
  assert.equal(firstEl.loop, false, "Multi-track BGM must set loop=false so ended triggers rotation");
  timers.advance(520);
  assert.ok(Math.abs(firstEl.volume - 0.25) < 0.01);

  const firstTrack = engine.getCurrentBgmTrack();
  assert.ok(firstTrack);
  assert.equal(firstTrack.total, 4);
  assert.ok(firstTrack.index >= 0 && firstTrack.index < 4);
  assert.ok(firstTrack.title.length > 0);

  // 3. Shuffle-bag via 'ended': plays all 4 unique tracks in round 1, and round 2 never repeats last track of round 1
  const playedRound1 = [firstTrack.src];
  let prevSrc = firstTrack.src;
  for (let step = 0; step < 3; step += 1) {
    const curEl = audioFactory.created[audioFactory.created.length - 1];
    curEl.dispatch("ended");
    await Promise.resolve();
    timers.advance(520);
    const t = engine.getCurrentBgmTrack();
    assert.ok(t);
    assert.notEqual(t.src, prevSrc, "Ended auto-advance must not repeat the same track consecutively");
    playedRound1.push(t.src);
    prevSrc = t.src;
  }
  assert.equal(new Set(playedRound1).size, 4, "Shuffle-bag must play every track once before reshuffling");
  // Fallback derived title for empty-title track (fortress-stage.mp3 -> "fortress stage")
  const emptyTitleTrack = playlist[3];
  assert.ok(playedRound1.includes(emptyTitleTrack.src));

  // Cross into round 2: must NOT repeat the last track of round 1
  audioFactory.created[audioFactory.created.length - 1].dispatch("ended");
  await Promise.resolve();
  timers.advance(520);
  const round2First = engine.getCurrentBgmTrack();
  assert.ok(round2First);
  assert.notEqual(round2First.src, prevSrc, "Reshuffled round must avoid repeating the last track of previous round");

  // 4. Manual nextBgmTrack(): smooth 480ms cross-fade out old + fade in new
  const beforeManualEl = audioFactory.created[audioFactory.created.length - 1];
  const beforeManualTrack = engine.getCurrentBgmTrack();
  const nextTrack = engine.nextBgmTrack();
  assert.ok(nextTrack);
  assert.notEqual(nextTrack.src, beforeManualTrack.src, "Manual nextBgmTrack must switch to a different track");
  await Promise.resolve();
  const afterManualEl = audioFactory.created[audioFactory.created.length - 1];
  assert.notEqual(afterManualEl, beforeManualEl);
  timers.advance(240);
  assert.ok(beforeManualEl.volume > 0 && beforeManualEl.volume < 0.25, "Old track should be fading out mid-crossfade");
  assert.ok(afterManualEl.volume > 0 && afterManualEl.volume < 0.25, "New track should be fading in mid-crossfade");
  timers.advance(300);
  assert.equal(beforeManualEl.volume, 0);
  assert.equal(beforeManualEl.paused, true);
  assert.ok(Math.abs(afterManualEl.volume - 0.25) < 0.01);

  // 5. SFX ducking still works on multi-track BGM
  engine.setEnabled(true);
  const sfxPlayed = engine.playEvent("score", { force: true });
  assert.equal(sfxPlayed, true);
  assert.equal(engine.getBgmState().ducked, true);
  timers.advance(100);
  assert.ok(Math.abs(afterManualEl.volume - 0.25 * 0.55) < 0.015);
  timers.advance(700);
  assert.equal(engine.getBgmState().ducked, false);
  assert.ok(Math.abs(afterManualEl.volume - 0.25) < 0.015);

  // 6. Visibility pause/resume preserves current track without skipping
  const trackBeforeHide = engine.getCurrentBgmTrack();
  doc.hidden = true;
  doc.visibilityState = "hidden";
  doc.dispatch("visibilitychange");
  assert.equal(afterManualEl.paused, true);
  doc.hidden = false;
  doc.visibilityState = "visible";
  doc.dispatch("visibilitychange");
  await Promise.resolve();
  timers.advance(520);
  assert.equal(engine.getCurrentBgmTrack().src, trackBeforeHide.src);
  assert.equal(afterManualEl.paused, false);

  // 7. Single-track skin: nextBgmTrack() is a no-op and loop remains true
  engine.setSkinAudio({ bgm: "./skins/solo/audio/only.mp3", bgmVolume: 0.2 });
  await Promise.resolve();
  timers.advance(520);
  const soloEl = audioFactory.created[audioFactory.created.length - 1];
  assert.equal(soloEl.loop, true);
  assert.equal(engine.nextBgmTrack(), null);
});

function createSyntheticAudioBuffer(durationSec, sampleRate, envFn) {
  const length = Math.round(durationSec * sampleRate);
  const data = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const t = i / sampleRate;
    const amp = envFn(t, durationSec);
    // 220Hz sine wave modulated by envelope
    data[i] = amp * Math.sin(2 * Math.PI * 220 * t);
  }
  return {
    duration: durationSec,
    sampleRate,
    length,
    numberOfChannels: 1,
    getChannelData: () => data,
  };
}

function createSeamlessFakeAudioContextCtor(decodedByUrl, opts = {}) {
  const instances = [];
  class SeamlessFakeAudioContext {
    constructor() {
      this.state = opts.initialState || "running";
      this.currentTime = 0;
      this.sampleRate = 8000;
      this.destination = { kind: "destination" };
      this.sources = [];
      this.gains = [];
      this.decodeCalls = 0;
      instances.push(this);
    }
    resume() {
      if (opts.rejectResume) {
        return Promise.reject(new Error("NotAllowedError"));
      }
      this.state = "running";
      return Promise.resolve();
    }
    decodeAudioData(arrBuf) {
      this.decodeCalls += 1;
      if (opts.failDecode) {
        return Promise.reject(new Error("decodeAudioData failed"));
      }
      const key = arrBuf && arrBuf._url ? arrBuf._url : "";
      const buf = decodedByUrl.get(key);
      if (!buf) return Promise.reject(new Error(`No mock buffer for ${key}`));
      return Promise.resolve(buf);
    }
    createGain() {
      const events = [];
      const gainParam = {
        value: 1,
        events,
        setValueAtTime(v, t) { this.value = v; events.push({ op: "set", v, t }); },
        linearRampToValueAtTime(v, t) { this.value = v; events.push({ op: "lin", v, t }); },
        exponentialRampToValueAtTime(v, t) { this.value = v; events.push({ op: "exp", v, t }); },
        cancelScheduledValues(t) { events.push({ op: "cancel", t }); },
        setValueCurveAtTime(curve, t, dur) {
          this.value = curve[curve.length - 1];
          events.push({ op: "curve", curve: Float32Array.from(curve), t, dur });
        },
      };
      const node = {
        gain: gainParam,
        connectedTo: [],
        disconnected: false,
        connect(dst) { this.connectedTo.push(dst); },
        disconnect() { this.disconnected = true; },
      };
      this.gains.push(node);
      return node;
    }
    createBufferSource() {
      const node = {
        buffer: null,
        started: false,
        stopped: false,
        disconnected: false,
        startArgs: null,
        stopArgs: null,
        onended: null,
        connectedTo: [],
        connect(dst) { this.connectedTo.push(dst); },
        disconnect() { this.disconnected = true; },
        start(when, offset) {
          this.started = true;
          this.startArgs = { when, offset };
        },
        stop(when) {
          this.stopped = true;
          this.stopArgs = { when };
        },
      };
      this.sources.push(node);
      return node;
    }
    createOscillator() {
      return {
        type: "sine",
        frequency: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {},
        start() {},
        stop() {},
      };
    }
    createBiquadFilter() {
      return {
        type: "lowpass",
        frequency: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} },
        Q: { setValueAtTime() {} },
        connect() {},
      };
    }
    createBuffer(ch, len, sr) {
      return { sampleRate: sr, getChannelData: () => new Float32Array(len) };
    }
  }
  return { Ctor: SeamlessFakeAudioContext, instances };
}

test("BGM seamless math: equal-power curves are monotonic with constant energy (cos^2+sin^2=1)", () => {
  const { fadeIn, fadeOut } = soundMod.createEqualPowerCurves(64);
  assert.equal(fadeIn.length, 64);
  assert.equal(fadeOut.length, 64);
  assert.equal(fadeIn[0], 0);
  assert.equal(fadeIn[63], 1);
  assert.equal(fadeOut[0], 1);
  assert.equal(fadeOut[63], 0);

  for (let i = 0; i < 64; i += 1) {
    if (i > 0) {
      assert.ok(fadeIn[i] >= fadeIn[i - 1], `fadeIn must be monotonic at ${i}`);
      assert.ok(fadeOut[i] <= fadeOut[i - 1], `fadeOut must be monotonic at ${i}`);
    }
    const energy = fadeIn[i] * fadeIn[i] + fadeOut[i] * fadeOut[i];
    assert.ok(Math.abs(energy - 1) < 1e-5, `Expected constant energy 1 at ${i}, got ${energy}`);
  }
});

test("BGM seamless math: analyzeLoopBounds detects head/tail fade boundaries and guards short/silent clips", () => {
  // 50s track with 0.2s padding, 2.0s fade-in, steady body, 2.2s fade-out, 0.2s padding
  const buf50 = createSyntheticAudioBuffer(50, 8000, (t, dur) => {
    if (t < 0.2 || t > dur - 0.2) return 0;
    if (t < 2.2) return ((t - 0.2) / 2.0) * 0.8;
    if (t > dur - 2.4) return ((dur - 0.2 - t) / 2.2) * 0.8;
    return 0.8;
  });
  const bounds50 = soundMod.analyzeLoopBounds(buf50, { crossfadeSec: 3.5 });
  assert.equal(bounds50.trimmed, true);
  assert.ok(bounds50.trimStart >= 0.8 && bounds50.trimStart <= 2.2, `Unexpected trimStart: ${bounds50.trimStart}`);
  assert.ok(bounds50.trimEnd >= 47.5 && bounds50.trimEnd <= 49.4, `Unexpected trimEnd: ${bounds50.trimEnd}`);
  assert.equal(bounds50.crossfadeSec, 3.5);
  assert.ok(bounds50.trimEnd - bounds50.crossfadeSec > bounds50.trimStart);

  // Short 8s track: crossfadeSec must be capped at <= 20% of effectiveSpan
  const buf8 = createSyntheticAudioBuffer(8, 8000, () => 0.7);
  const bounds8 = soundMod.analyzeLoopBounds(buf8, { crossfadeSec: 3.5 });
  assert.ok(bounds8.crossfadeSec <= bounds8.effectiveSpan * 0.20 + 0.001, `Crossfade ${bounds8.crossfadeSec} exceeded 20% of ${bounds8.effectiveSpan}`);

  // Very short 2s track & silent track: safe non-throwing bounds
  const buf2 = createSyntheticAudioBuffer(2, 8000, () => 0.5);
  const bounds2 = soundMod.analyzeLoopBounds(buf2);
  assert.equal(bounds2.trimStart, 0);
  assert.equal(bounds2.trimEnd, 2);
  assert.ok(bounds2.crossfadeSec <= 0.5);

  const bufSilent = createSyntheticAudioBuffer(20, 8000, () => 0);
  const boundsSilent = soundMod.analyzeLoopBounds(bufSilent);
  assert.equal(boundsSilent.trimmed, false);
  assert.equal(boundsSilent.trimStart, 0);
  assert.equal(boundsSilent.trimEnd, 20);
});

test("BGM loop mode: playlist/single toggle, localStorage persistence, and #btn-bgm-loop UI wiring", () => {
  const storage = createMemoryStorage();
  const engine = soundMod.createSoundEngine({
    storage,
    window: createEventTarget(),
    document: Object.assign(createEventTarget(), { hidden: false }),
  });

  // Default mode is playlist
  assert.equal(engine.getBgmLoopMode(), "playlist");
  assert.equal(engine.getBgmState().loopMode, "playlist");

  // Toggle to single -> persisted to collie.pasture.bgmLoop
  assert.equal(engine.toggleBgmLoopMode(), "single");
  assert.equal(storage.getItem(soundMod.BGM_LOOP_STORAGE_KEY), "single");
  assert.equal(engine.getBgmState().loopMode, "single");

  // Invalid values normalize back to playlist
  assert.equal(engine.setBgmLoopMode("invalid-value"), "playlist");
  assert.equal(storage.getItem(soundMod.BGM_LOOP_STORAGE_KEY), "playlist");

  // Restoring from persisted storage
  const storage2 = createMemoryStorage({ [soundMod.BGM_LOOP_STORAGE_KEY]: "single" });
  const engine2 = soundMod.createSoundEngine({
    storage: storage2,
    window: createEventTarget(),
    document: Object.assign(createEventTarget(), { hidden: false }),
  });
  assert.equal(engine2.getBgmLoopMode(), "single");

  // Verify UI wiring in index.html, style.css, app.js
  const html = fs.readFileSync(path.join(ROOT, "static/index.html"), "utf8");
  const css = fs.readFileSync(path.join(ROOT, "static/style.css"), "utf8");
  const app = fs.readFileSync(path.join(ROOT, "static/app.js"), "utf8");
  assert.ok(html.includes('id="btn-bgm-loop"'), "index.html must include #btn-bgm-loop");
  assert.ok(html.includes('id="bgm-loop-icon-playlist"') && html.includes('id="bgm-loop-icon-single"'), "index.html must include playlist & single loop icons");
  assert.ok(css.includes(".btn-bgm-loop") && css.includes(".btn-bgm-loop.is-single"), "style.css must style .btn-bgm-loop and single active state");
  assert.ok(app.includes("sound.toggleBgmLoopMode"), "app.js must wire #btn-bgm-loop click to toggleBgmLoopMode");
  assert.ok(app.includes("单曲无限循环"), "app.js must expose clear tooltip/toast for single infinite loop");
});

test("BGM seamless WebAudio engine: lazy single decode, dual-track equal-power scheduling, next-track cleanup, ducking & fallback", async () => {
  const bufA = createSyntheticAudioBuffer(48, 8000, (t, dur) => {
    if (t < 2.0) return (t / 2.0) * 0.8;
    if (t > dur - 2.0) return ((dur - t) / 2.0) * 0.8;
    return 0.8;
  });
  const bufB = createSyntheticAudioBuffer(52, 8000, (t, dur) => {
    if (t < 1.8) return (t / 1.8) * 0.75;
    if (t > dur - 2.2) return ((dur - t) / 2.2) * 0.75;
    return 0.75;
  });
  const decodedByUrl = new Map([
    ["./skins/pack/audio/a.mp3", bufA],
    ["./skins/pack/audio/b.mp3", bufB],
  ]);

  const storage = createMemoryStorage({ [soundMod.BGM_LOOP_STORAGE_KEY]: "single" });
  const timers = createFakeTimers();
  const audioFactory = createFakeAudioFactory();
  const fakeCtxMod = createSeamlessFakeAudioContextCtor(decodedByUrl);
  const doc = Object.assign(createEventTarget(), { hidden: false, visibilityState: "visible" });
  const fetchedUrls = [];
  const fetchMock = (url) => {
    fetchedUrls.push(url);
    return Promise.resolve({
      ok: true,
      arrayBuffer: () => Promise.resolve({ _url: url }),
    });
  };

  let randTick = 0;
  const engine = soundMod.createSoundEngine({
    storage,
    now: timers.now,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    createAudio: audioFactory.createAudio,
    AudioContext: fakeCtxMod.Ctor,
    fetch: fetchMock,
    window: createEventTarget(),
    document: doc,
    random: () => { randTick += 1; return (randTick % 2) * 0.4; },
    bgmFadeMs: 400,
    bgmCrossfadeSec: 3.5,
    bgmDuckFactor: 0.55,
    bgmDuckHoldMs: 500,
    bgmDuckFadeInMs: 60,
    bgmDuckFadeOutMs: 200,
  });

  const playlist = [
    { src: "./skins/pack/audio/a.mp3", title: "Track A" },
    { src: "./skins/pack/audio/b.mp3", title: "Track B" },
  ];
  engine.setSkinAudio({ preset: "xianxia", bgmPlaylist: playlist, bgmVolume: 0.30 });
  assert.equal(fetchedUrls.length, 0, "Muted BGM must never fetch");

  // Enable BGM in single-loop mode -> strictly fetches ONLY the active track!
  engine.setBgmEnabled(true);
  await new Promise((r) => setImmediate(r));

  assert.equal(fetchedUrls.length, 1, "Must lazily fetch only 1 track, never preload entire playlist");
  assert.equal(engine.getBgmDecodedCacheSize(), 1);
  assert.equal(engine.getBgmState().seamlessActive, true);
  assert.equal(engine.getBgmState().playing, true);
  assert.equal(audioFactory.created.length, 0, "Seamless WebAudio mode should not create HTMLAudioElement when decode succeeds");

  const ctx = fakeCtxMod.instances[0];
  assert.equal(ctx.sources.length, 1, "Pass 1 BufferSource should be scheduled");
  const pass1 = ctx.sources[0];
  assert.equal(pass1.startArgs.offset, 0, "First pass should start gently from 0s");
  // Find pass1's track gain node (connected target of pass1)
  const pass1Gain = pass1.connectedTo[0];
  const pass1OutCurve = pass1Gain.gain.events.find((e) => e.op === "curve");
  assert.ok(pass1OutCurve, "Pass 1 must schedule equal-power fade-out curve");
  assert.ok(pass1OutCurve.curve[0] === 1 && pass1OutCurve.curve[pass1OutCurve.curve.length - 1] === 0);

  // Advance audio clock + timers to trigger lookahead scheduling of Pass 2
  const xfadeAt = pass1OutCurve.t;
  ctx.currentTime = xfadeAt - 1.0;
  timers.advance(Math.ceil((xfadeAt + 1) * 1000));

  assert.equal(ctx.sources.length, 2, "Pass 2 BufferSource must be scheduled before Pass 1 ends");
  const pass2 = ctx.sources[1];
  assert.ok(pass2.startArgs.offset > 0.5, `Pass 2 must start from trimmed steady-state offset, got ${pass2.startArgs.offset}`);
  assert.ok(Math.abs(pass2.startArgs.when - xfadeAt) < 0.05, "Pass 2 start must align with Pass 1 fade-out start");
  const pass2Gain = pass2.connectedTo[0];
  const pass2Curves = pass2Gain.gain.events.filter((e) => e.op === "curve");
  assert.equal(pass2Curves.length, 2, "Pass 2 must schedule both equal-power fade-in and fade-out curves");
  assert.equal(pass2Curves[0].curve[0], 0);
  assert.equal(pass2Curves[0].curve[pass2Curves[0].curve.length - 1], 1);

  // SFX ducking in WebAudio seamless mode ramps master gain down and back up
  engine.setEnabled(true);
  const masterGain = ctx.gains[0];
  assert.equal(engine.playEvent("score", { force: true }), true);
  assert.equal(engine.getBgmState().ducked, true);
  assert.ok(Math.abs(masterGain.gain.value - 0.30 * 0.55) < 0.01, `Expected ducked master gain ~0.165, got ${masterGain.gain.value}`);
  timers.advance(700);
  assert.equal(engine.getBgmState().ducked, false);
  assert.ok(Math.abs(masterGain.gain.value - 0.30) < 0.01, `Expected restored master gain ~0.30, got ${masterGain.gain.value}`);

  // Clicking nextBgmTrack() in single mode switches to the other track and cleans up old nodes
  const trackBeforeNext = engine.getCurrentBgmTrack();
  const switched = engine.nextBgmTrack();
  assert.ok(switched && switched.src !== trackBeforeNext.src);
  await new Promise((r) => setImmediate(r));
  timers.advance(500);
  assert.equal(pass1.stopped, true, "Old pass 1 must be stopped on track switch");
  assert.equal(pass1.disconnected, true, "Old pass 1 must be disconnected on track switch");
  assert.equal(pass2.stopped, true, "Old pass 2 must be stopped on track switch");
  assert.equal(pass2.disconnected, true, "Old pass 2 must be disconnected on track switch");
  assert.equal(engine.getBgmState().seamlessActive, true, "New track must continue in seamless single-loop mode");

  // Visibility pause stops active sources and resumes cleanly on visible
  const sourcesBeforeHide = ctx.sources.length;
  doc.hidden = true;
  doc.visibilityState = "hidden";
  doc.dispatch("visibilitychange");
  assert.equal(engine.getBgmState().playing, false);
  assert.equal(engine.getBgmState().hiddenPaused, true);
  assert.equal(ctx.sources[sourcesBeforeHide - 1].disconnected, true);

  doc.hidden = false;
  doc.visibilityState = "visible";
  doc.dispatch("visibilitychange");
  await new Promise((r) => setImmediate(r));
  assert.equal(engine.getBgmState().playing, true);
  assert.equal(engine.getBgmState().seamlessActive, true);
  assert.ok(ctx.sources.length > sourcesBeforeHide, "Resuming from hidden must schedule a fresh source");

  // Switching to skin without BGM cleans up all nodes cleanly
  const lastActiveSource = ctx.sources[ctx.sources.length - 1];
  engine.setSkinAudio(null);
  timers.advance(500);
  assert.equal(engine.getBgmState().seamlessActive, false);
  assert.equal(lastActiveSource.disconnected, true);

  // Fallback test: when decodeAudioData fails, gracefully degrades to HTMLAudioElement loop=true without errors
  const failCtxMod = createSeamlessFakeAudioContextCtor(new Map(), { failDecode: true });
  const fallbackAudioFactory = createFakeAudioFactory();
  const fallbackEngine = soundMod.createSoundEngine({
    storage: createMemoryStorage({ [soundMod.BGM_LOOP_STORAGE_KEY]: "single" }),
    now: timers.now,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    createAudio: fallbackAudioFactory.createAudio,
    AudioContext: failCtxMod.Ctor,
    fetch: fetchMock,
    window: createEventTarget(),
    document: Object.assign(createEventTarget(), { hidden: false }),
    bgmFadeMs: 200,
  });
  fallbackEngine.setSkinAudio({ bgm: "./skins/broken/audio/fail.mp3", bgmVolume: 0.25 });
  fallbackEngine.setBgmEnabled(true);
  await new Promise((r) => setImmediate(r));
  timers.advance(250);
  assert.equal(fallbackAudioFactory.created.length, 1, "Decode failure must gracefully fall back to HTMLAudioElement");
  assert.equal(fallbackAudioFactory.created[0].loop, true);
  assert.equal(fallbackAudioFactory.created[0].paused, false);
  assert.equal(fallbackEngine.getBgmState().playing, true);
  assert.equal(fallbackEngine.getBgmState().seamlessActive, false);
});

test("PR #12 review fixes: suspended WebAudio autoplay unlock (BGM on / SFX off), no duplicate gesture resume, fi clamp, sprites isSafeAudioUrl & topbar visibility", async () => {
  // 1. sprites.js normalizeBgmPlaylist enforces isSafeAudioUrl(src)
  const regSafe = sprites.registerExternalSkins([
    {
      id: "bgm-url-guard",
      name: "BGM URL Guard",
      backdrops: { day: "./skins/bgm-url-guard/bg.webp" },
      audio: {
        bgm: "https://evil.example/track.mp3",
        bgmList: [
          "//cdn.evil.example/a.mp3",
          "./skins/pack/../../etc/passwd.mp3",
          "./skins/pack/audio/not-audio.png",
          "javascript:alert(1).mp3",
          { src: "./skins/pack/audio/safe-1.mp3", title: "Safe 1" },
          { src: "./audio/safe-2.ogg", title: "Safe 2" },
        ],
      },
    },
  ]);
  const sanitized = regSafe[0].audio.bgmPlaylist;
  assert.deepEqual(
    sanitized.map((t) => ({ src: t.src, title: t.title })),
    [
      { src: "./skins/pack/audio/safe-1.mp3", title: "Safe 1" },
      { src: "./audio/safe-2.ogg", title: "Safe 2" },
    ],
    "normalizeBgmPlaylist must reject external URLs, .. traversal, and non-audio extensions"
  );
  sprites.registerExternalSkins([]);

  // 2. Suspended WebAudio ctx.resume() hanging outside user gesture (BGM ON, SFX OFF)
  const bufShort = createSyntheticAudioBuffer(40, 8000, () => 0.7);
  let resumeCalls = 0;
  let allowResume = false;
  class HangingSuspendedAudioContext {
    constructor() {
      this.state = "suspended";
      this.currentTime = 0;
      this.sampleRate = 8000;
      this.destination = {};
      this.sources = [];
      this.gains = [];
    }
    resume() {
      resumeCalls += 1;
      if (!allowResume) {
        // Simulate Chrome/Safari hanging pending promise outside user gesture
        return new Promise(() => {});
      }
      this.state = "running";
      return Promise.resolve();
    }
    decodeAudioData() {
      return Promise.resolve(bufShort);
    }
    createGain() {
      const events = [];
      const gain = {
        value: 1,
        events,
        setValueAtTime(v, t) { this.value = v; events.push({ op: "set", v, t }); },
        linearRampToValueAtTime(v, t) { this.value = v; events.push({ op: "lin", v, t }); },
        setValueCurveAtTime(curve, t, dur) { events.push({ op: "curve", curve, t, dur }); },
        cancelScheduledValues(t) { events.push({ op: "cancel", t }); },
      };
      const node = { gain, connect() {}, disconnect() {} };
      this.gains.push(node);
      return node;
    }
    createBufferSource() {
      const src = {
        buffer: null,
        started: false,
        start(when, offset) { this.started = true; this.when = when; this.offset = offset; },
        stop() {},
        connect() {},
        disconnect() {},
      };
      this.sources.push(src);
      return src;
    }
  }

  const win1 = createEventTarget();
  const doc1 = Object.assign(createEventTarget(), { hidden: false, visibilityState: "visible" });
  const timers1 = createFakeTimers();
  const storage1 = createMemoryStorage({
    [soundMod.BGM_STORAGE_KEY]: "1",
    [soundMod.BGM_LOOP_STORAGE_KEY]: "single",
  });
  const engine1 = soundMod.createSoundEngine({
    storage: storage1,
    now: timers1.now,
    setTimeout: timers1.setTimeout,
    clearTimeout: timers1.clearTimeout,
    setInterval: timers1.setInterval,
    clearInterval: timers1.clearInterval,
    createAudio: createFakeAudioFactory().createAudio,
    AudioContext: HangingSuspendedAudioContext,
    fetch: () => Promise.resolve({ ok: true, arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)) }),
    window: win1,
    document: doc1,
    bgmFadeMs: 200,
    bgmCrossfadeSec: 2.0,
  });
  assert.equal(engine1.isEnabled(), false, "SFX must be disabled");
  assert.equal(engine1.isBgmEnabled(), true, "BGM must be enabled from storage");
  engine1.setSkinAudio({ bgm: "./skins/pack/audio/solo.mp3", bgmVolume: 0.25 });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(engine1.getBgmState().pendingUnlock, true, "Must set bgmPendingUnlock=true before hanging ctx.resume()");
  assert.equal(engine1.getBgmState().playing, false);

  // First user click unlocks AudioContext and launches seamless BGM
  allowResume = true;
  win1.dispatch("pointerdown");
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(engine1.getBgmState().playing, true, "First user gesture must unlock and start seamless BGM");
  assert.equal(engine1.getBgmState().pendingUnlock, false);

  // 3. When BOTH SFX and BGM are enabled, onFirstGesture must not invoke resumeBgmFromGesture twice
  const win2 = createEventTarget();
  const doc2 = Object.assign(createEventTarget(), { hidden: false, visibilityState: "visible" });
  const audioFactory2 = createFakeAudioFactory({ rejectNextPlay: true });
  const engine2 = soundMod.createSoundEngine({
    storage: createMemoryStorage({
      [soundMod.STORAGE_KEY]: "1",
      [soundMod.BGM_STORAGE_KEY]: "1",
    }),
    now: timers1.now,
    setTimeout: timers1.setTimeout,
    clearTimeout: timers1.clearTimeout,
    setInterval: timers1.setInterval,
    clearInterval: timers1.clearInterval,
    createAudio: audioFactory2.createAudio,
    AudioContext: createFakeAudioContextCtor(),
    window: win2,
    document: doc2,
    bgmFadeMs: 100,
  });
  engine2.setSkinAudio({
    bgmPlaylist: [
      { src: "./skins/pack/audio/1.mp3", title: "One" },
      { src: "./skins/pack/audio/2.mp3", title: "Two" },
    ],
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(engine2.getBgmState().pendingUnlock, true);
  const elBeforeGesture = audioFactory2.created[0];
  const playsBefore = elBeforeGesture.playCalls;
  win2.dispatch("pointerdown");
  await new Promise((r) => setImmediate(r));
  assert.equal(
    elBeforeGesture.playCalls - playsBefore,
    1,
    "onFirstGesture must call resumeBgmFromGesture only once when both SFX and BGM are enabled"
  );

  // 4. scheduleSeamlessPass clamps fi to Math.max(0, bodyDur - 0.02) to avoid NotSupportedError overlap
  const veryShortBuf = createSyntheticAudioBuffer(2.5, 8000, () => 0.8);
  let overlapError = null;
  let observedRampEnd = null;
  let observedCurveStart = null;
  class StrictCurveAudioContext {
    constructor() {
      this.state = "running";
      this.currentTime = 1.0;
      this.sampleRate = 8000;
      this.destination = {};
    }
    resume() { return Promise.resolve(); }
    decodeAudioData() { return Promise.resolve(veryShortBuf); }
    createGain() {
      let lastRampEnd = -Infinity;
      const gain = {
        value: 1,
        setValueAtTime(v) { this.value = v; },
        linearRampToValueAtTime(v, t) {
          this.value = v;
          lastRampEnd = t;
          observedRampEnd = t;
        },
        setValueCurveAtTime(_curve, t) {
          observedCurveStart = t;
          if (lastRampEnd >= t) {
            overlapError = new Error("NotSupportedError: overlapping automation curve");
            throw overlapError;
          }
        },
        cancelScheduledValues() {},
      };
      return { gain, connect() {}, disconnect() {} };
    }
    createBufferSource() {
      return { buffer: null, start() {}, stop() {}, connect() {}, disconnect() {} };
    }
  }
  const engine3 = soundMod.createSoundEngine({
    storage: createMemoryStorage({ [soundMod.BGM_LOOP_STORAGE_KEY]: "single" }),
    now: timers1.now,
    setTimeout: timers1.setTimeout,
    clearTimeout: timers1.clearTimeout,
    setInterval: timers1.setInterval,
    clearInterval: timers1.clearInterval,
    createAudio: createFakeAudioFactory().createAudio,
    AudioContext: StrictCurveAudioContext,
    fetch: () => Promise.resolve({ ok: true, arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)) }),
    window: createEventTarget(),
    document: Object.assign(createEventTarget(), { hidden: false }),
    bgmFadeMs: 4000, // intentionally much larger than bodyDur (~1.9s)
    bgmCrossfadeSec: 0.6,
  });
  engine3.setSkinAudio({ bgm: "./skins/pack/audio/short.mp3" });
  engine3.setBgmEnabled(true);
  await new Promise((r) => setImmediate(r));
  assert.equal(overlapError, null, "Clamped fade-in must never overlap fade-out setValueCurveAtTime");
  assert.ok(observedRampEnd !== null && observedCurveStart !== null);
  assert.ok(
    observedRampEnd <= observedCurveStart - 0.019,
    `Fade-in end (${observedRampEnd}) must be clamped <= crossfadeAt - 0.02 (${observedCurveStart - 0.02})`
  );

  // 5. app.js topbar button visibility: #btn-bgm hidden when !avail && !on, #btn-bgm-loop hidden on single-track skins
  const appSrc = fs.readFileSync(path.join(ROOT, "static/app.js"), "utf8");
  assert.ok(appSrc.includes("const showBtn = avail || on;"), "app.js must hide #btn-bgm when !avail && !on");
  assert.ok(appSrc.includes("const showLoop = on && avail && isMulti;"), "app.js must restrict #btn-bgm-loop to on && avail && isMulti");
});

import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const soundMod = require("../static/sound.js");
const spritesMod = require("../static/sprites.js");
const gameMod = require("../static/game.js");

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(String(k), String(v)); },
    removeItem(k) { map.delete(k); },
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
    dispatch(type, ev) {
      const set = listeners.get(type);
      if (!set) return;
      for (const fn of [...set]) fn(ev || { type });
    },
  };
}

function createFakeAudioContextCtor() {
  const createdContexts = [];
  class FakeAudioContext {
    constructor() {
      this.state = "running";
      this.currentTime = 1.0;
      this.sampleRate = 44100;
      this.destination = { kind: "destination" };
      this.bufferSources = [];
      this.oscillators = [];
      createdContexts.push(this);
    }
    resume() {
      this.state = "running";
      return Promise.resolve();
    }
    createGain() {
      const param = {
        value: 1,
        calls: [],
        setValueAtTime(v, t) { this.value = v; this.calls.push(["set", v, t]); },
        linearRampToValueAtTime(v, t) { this.value = v; this.calls.push(["lin", v, t]); },
        exponentialRampToValueAtTime(v, t) { this.value = v; this.calls.push(["exp", v, t]); },
        cancelScheduledValues(t) { this.calls.push(["cancel", t]); },
      };
      return {
        gain: param,
        connect() {},
      };
    }
    createBufferSource() {
      const src = {
        buffer: null,
        started: false,
        stopped: false,
        stopAt: null,
        onended: null,
        connect() {},
        start(when) { this.started = true; this.startAt = when; },
        stop(when) { this.stopped = true; this.stopAt = when; },
      };
      this.bufferSources.push(src);
      return src;
    }
    createOscillator() {
      const osc = {
        type: "sine",
        frequency: {
          setValueAtTime() {},
          linearRampToValueAtTime() {},
          exponentialRampToValueAtTime() {},
        },
        connect() {},
        start() {},
        stop() {},
      };
      this.oscillators.push(osc);
      return osc;
    }
    createBiquadFilter() {
      return {
        type: "lowpass",
        frequency: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} },
        Q: { setValueAtTime() {} },
        connect() {},
      };
    }
    createBuffer(_ch, len, sr) {
      return { sampleRate: sr, length: len, getChannelData: () => new Float32Array(len) };
    }
    decodeAudioData(arr) {
      // Tag decoded buffer with the URL string encoded in arr
      const tag = new TextDecoder().decode(new Uint8Array(arr));
      return Promise.resolve({ tag, duration: 0.9 });
    }
  }
  FakeAudioContext.createdContexts = createdContexts;
  return FakeAudioContext;
}

function createFakeFetch(failUrls = new Set()) {
  const fetched = [];
  const fetchFn = (url) => {
    fetched.push(url);
    if (failUrls.has(url)) {
      return Promise.resolve({ ok: false, status: 404 });
    }
    const bytes = new TextEncoder().encode(url);
    return Promise.resolve({
      ok: true,
      status: 200,
      arrayBuffer: () => Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)),
    });
  };
  fetchFn.fetched = fetched;
  return fetchFn;
}

test("sprites.js normalizes audio.scoreCombo (validates URLs, caps at 12, backward compatible)", () => {
  const many = Array.from({ length: 15 }, (_, i) => `./skins/combo-test/audio/tier-${i + 1}.mp3`);
  const registered = spritesMod.registerExternalSkins([
    {
      id: "combo-test",
      name: "Combo Test",
      backdrops: { day: "./skins/combo-test/day.webp" },
      audio: {
        scoreCombo: [
          ...many.slice(0, 2),
          "https://evil.example/x.mp3",
          "./skins/combo-test/../secret.mp3",
          "./skins/combo-test/audio/bad.js",
          ...many.slice(2),
        ],
      },
    },
    {
      id: "plain-test",
      name: "Plain Test",
      backdrops: { day: "./skins/plain-test/day.webp" },
      audio: {
        preset: "moba",
        files: { score: "./skins/plain-test/audio/score.mp3" },
      },
    },
  ]);

  assert.equal(registered.length, 2);
  const comboAudio = spritesMod.getSkinAudioConfig("combo-test");
  assert.ok(comboAudio);
  assert.equal(comboAudio.scoreCombo.length, 12);
  assert.equal(comboAudio.scoreCombo[0], "./skins/combo-test/audio/tier-1.mp3");
  assert.equal(comboAudio.scoreCombo[11], "./skins/combo-test/audio/tier-12.mp3");

  const plainAudio = spritesMod.getSkinAudioConfig("plain-test");
  assert.ok(plainAudio);
  assert.deepEqual(plainAudio.scoreCombo, []);

  spritesMod.unregisterExternalSkins();
});

test("sound.js scoreCombo tier selection (1..6, 6+ clamp), streak alias, non-overlapping stop & BGM ducking", async () => {
  const storage = createMemoryStorage();
  const FakeAudioCtx = createFakeAudioContextCtor();
  const fakeFetch = createFakeFetch();
  const bgmAudio = {
    loop: true,
    volume: 0.2,
    paused: false,
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
  };

  const comboUrls = [
    "./skins/arcade/audio/combo-1.mp3",
    "./skins/arcade/audio/combo-2.mp3",
    "./skins/arcade/audio/combo-3.mp3",
    "./skins/arcade/audio/combo-4.mp3",
    "./skins/arcade/audio/combo-5.mp3",
    "./skins/arcade/audio/combo-6.mp3",
  ];

  const engine = soundMod.createSoundEngine({
    storage,
    fetch: fakeFetch,
    AudioContext: FakeAudioCtx,
    createAudio: () => bgmAudio,
    window: createEventTarget(),
    document: Object.assign(createEventTarget(), { hidden: false, visibilityState: "visible" }),
    bgmFadeMs: 0,
  });

  engine.setSkinAudio({
    preset: "moba",
    files: { score: "./skins/arcade/audio/default-score.mp3" },
    scoreCombo: comboUrls,
    bgm: "./skins/arcade/audio/bgm.mp3",
    bgmVolume: 0.2,
  });

  // Muted gate: zero fetches, returns false
  assert.equal(engine.playEvent("score", { force: true, combo: 1 }), false);
  assert.equal(fakeFetch.fetched.length, 0);

  // Enable sound & BGM
  engine.setBgmEnabled(true);
  engine.setEnabled(true);
  // Wait for preloaded scoreCombo buffers to decode
  await new Promise((r) => setTimeout(r, 20));
  const ctx = FakeAudioCtx.createdContexts[0];
  assert.ok(ctx);

  // resolveEventSource reflects combo tier & clamps 6+
  assert.equal(engine.resolveEventSource("score", { combo: 1 }).url, comboUrls[0]);
  assert.equal(engine.resolveEventSource("score", { combo: 3 }).url, comboUrls[2]);
  assert.equal(engine.resolveEventSource("score", { streak: 5 }).url, comboUrls[4]);
  assert.equal(engine.resolveEventSource("score", { combo: 6 }).url, comboUrls[5]);
  assert.equal(engine.resolveEventSource("score", { combo: 9 }).url, comboUrls[5]);
  assert.equal(engine.resolveEventSource("score").tier, "file");

  // Rapid consecutive combo 1 -> 2 -> 3 -> 6 -> 8: each new tier stops the previous active source!
  const tiers = [1, 2, 3, 4, 5, 6, 8];
  const expected = [0, 1, 2, 3, 4, 5, 5];
  for (let i = 0; i < tiers.length; i += 1) {
    const ok = engine.playEvent("score", { force: true, combo: tiers[i] });
    assert.equal(ok, true);
    const cur = ctx.bufferSources[ctx.bufferSources.length - 1];
    assert.equal(cur.buffer.tag, comboUrls[expected[i]]);
    assert.equal(cur.stopped, false, "Newly started combo tier must not be stopped yet");
    if (i > 0) {
      const prev = ctx.bufferSources[ctx.bufferSources.length - 2];
      assert.equal(prev.stopped, true, `Previous combo tier ${tiers[i - 1]} must be stopped before playing tier ${tiers[i]}`);
    }
  }

  // BGM ducking should be active after scoreCombo SFX
  assert.equal(engine.getBgmState().ducked, true);

  // Without combo, falls back to audio.files.score
  assert.equal(engine.playEvent("score", { force: true }), true);
  assert.equal(ctx.bufferSources[ctx.bufferSources.length - 1].buffer.tag, "./skins/arcade/audio/default-score.mp3");
});

test("sound.js scoreCombo falls back cleanly when omitted or fetch fails, and cancels stale async decode", async () => {
  const storage = createMemoryStorage();
  const FakeAudioCtx = createFakeAudioContextCtor();
  const resolvers = new Map();
  const controllableFetch = (url) => new Promise((resolve) => {
    resolvers.set(url, resolve);
  });

  const engine = soundMod.createSoundEngine({
    storage,
    fetch: controllableFetch,
    AudioContext: FakeAudioCtx,
    window: createEventTarget(),
    document: Object.assign(createEventTarget(), { hidden: false, visibilityState: "visible" }),
  });

  engine.setEnabled(true);
  // Set skin with scoreCombo; preload will start fetches, which we control
  engine.setSkinAudio({
    preset: "moba",
    scoreCombo: [
      "./skins/arcade/audio/c1.mp3",
      "./skins/arcade/audio/c2.mp3",
    ],
  });

  // Trigger combo 1, then immediately trigger combo 2 before combo 1 finishes loading
  assert.equal(engine.playEvent("score", { force: true, combo: 1 }), true);
  assert.equal(engine.playEvent("score", { force: true, combo: 2 }), true);
  await Promise.resolve();

  const enc = (s) => {
    const b = new TextEncoder().encode(s);
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  };
  // Resolve combo 2 first, then resolve stale combo 1
  resolvers.get("./skins/arcade/audio/c2.mp3")({ ok: true, arrayBuffer: () => Promise.resolve(enc("./skins/arcade/audio/c2.mp3")) });
  await new Promise((r) => setTimeout(r, 15));
  resolvers.get("./skins/arcade/audio/c1.mp3")({ ok: true, arrayBuffer: () => Promise.resolve(enc("./skins/arcade/audio/c1.mp3")) });
  await new Promise((r) => setTimeout(r, 15));

  const ctx = FakeAudioCtx.createdContexts[0];
  assert.equal(ctx.bufferSources.length, 1, "Stale combo 1 decode must NOT play after combo 2");
  assert.equal(ctx.bufferSources[0].buffer.tag, "./skins/arcade/audio/c2.mp3");

  // Skin without scoreCombo falls back to files.score / preset / default
  const failFetch = createFakeFetch(new Set(["./skins/broken/audio/bad-combo.mp3"]));
  const engine2 = soundMod.createSoundEngine({
    storage: createMemoryStorage(),
    fetch: failFetch,
    AudioContext: FakeAudioCtx,
    window: createEventTarget(),
    document: Object.assign(createEventTarget(), { hidden: false, visibilityState: "visible" }),
  });
  engine2.setEnabled(true);
  engine2.setSkinAudio({
    preset: "moba",
    scoreCombo: ["./skins/broken/audio/bad-combo.mp3"],
  });
  await new Promise((r) => setTimeout(r, 15));
  const ctx2 = FakeAudioCtx.createdContexts[FakeAudioCtx.createdContexts.length - 1];
  const oscBefore = ctx2.oscillators.length;
  assert.equal(engine2.playEvent("score", { force: true, combo: 1 }), true);
  assert.ok(ctx2.oscillators.length > oscBefore, "Failed scoreCombo URL must gracefully fall back to preset synth");
});

test("game.js leapfrog passes incrementing combo on consecutive vaults and resets combo on tumble / new session", () => {
  const scoreCalls = [];
  const mockSound = {
    playEvent(ev, opts) {
      if (ev === "score") scoreCalls.push({ ev, ...(opts || {}) });
      return true;
    },
  };

  const session2 = gameMod.createLeapfrogSession({
    skinId: "pasture",
    storage: createMemoryStorage(),
    sound: mockSound,
    startX: 900,
    startY: 700,
    rng: () => 0.5,
  });

  // Sync 3 sheep right at (900, 700) so jumping vaults all 3 in sequence!
  const closeSheep = [
    { key: "k1", title: "S1", x: 900, y: 700, state: "scheduled" },
    { key: "k2", title: "S2", x: 905, y: 700, state: "scheduled" },
    { key: "k3", title: "S3", x: 910, y: 700, state: "scheduled" },
  ];
  // Trigger jump BEFORE syncing sheep so player is already ascending when sheep appear
  const jumpRes = session2.triggerAction(910, 700);
  assert.equal(jumpRes.triggered, true);
  // Step enough for z > vaultClearZ (34)
  for (let i = 0; i < 6; i += 1) {
    session2.step(0.016, { liveSheep: [] });
  }
  // Now present the 3 close sheep while player is high in the air -> 3 vaults in a row!
  session2.step(0.016, { liveSheep: closeSheep });
  assert.equal(scoreCalls.length, 3);
  assert.deepEqual(
    scoreCalls.map((c) => ({ force: c.force, combo: c.combo })),
    [
      { force: true, combo: 1 },
      { force: true, combo: 2 },
      { force: true, combo: 3 },
    ],
  );

  // Land on the ground, wait for sheep cooldowns to expire, then bump into a sheep to tumble -> combo resets to 0
  for (let i = 0; i < 60; i += 1) {
    session2.step(0.02, { liveSheep: closeSheep });
  }
  // Place a brand new sheep directly at player's grounded position to guarantee a tumble
  const snapGrounded = session2.getState();
  const bumpSheep = { key: "k_bump", title: "Bump", x: snapGrounded.player.x, y: snapGrounded.player.y, state: "scheduled" };
  session2.step(0.016, { liveSheep: [bumpSheep] });
  assert.equal(session2.getHudSnapshot().combo, 0, "Tumble must reset combo to 0");
  assert.ok(session2.getHudSnapshot().tumbles >= 1, "Tumble must increment tumbles");

  // Wait out tumble + invuln timers, then jump over a fresh sheep -> combo restarts at 1
  for (let i = 0; i < 120; i += 1) {
    session2.step(0.02, { liveSheep: [] });
  }
  const snapAfter = session2.getState();
  assert.equal(session2.triggerAction(snapAfter.player.x, snapAfter.player.y).triggered, true);
  for (let i = 0; i < 6; i += 1) {
    session2.step(0.016, { liveSheep: [] });
  }
  const snapAir = session2.getState();
  const afterTumbleSheep = { key: "k_after", title: "After", x: snapAir.player.x, y: snapAir.player.y, state: "scheduled" };
  session2.step(0.016, { liveSheep: [afterTumbleSheep] });
  assert.equal(scoreCalls.length, 4);
  assert.equal(scoreCalls[3].combo, 1, "First vault after tumble must emit combo: 1");

  // Starting a brand new session starts combo at 0 -> first vault emits combo: 1
  const session3 = gameMod.createLeapfrogSession({
    skinId: "pasture",
    storage: createMemoryStorage(),
    sound: mockSound,
    startX: 900,
    startY: 700,
    rng: () => 0.5,
  });
  assert.equal(session3.getHudSnapshot().combo, 0);
  session3.triggerAction(900, 700);
  for (let i = 0; i < 6; i += 1) session3.step(0.016, { liveSheep: [] });
  const snap3 = session3.getState();
  session3.step(0.016, { liveSheep: [{ key: "k_new", title: "New", x: snap3.player.x, y: snap3.player.y, state: "scheduled" }] });
  assert.equal(scoreCalls.length, 5);
  assert.equal(scoreCalls[4].combo, 1, "New game session must start combo from 1");
});

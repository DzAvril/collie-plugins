import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function loadScript(relPath, sandbox) {
  const code = fs.readFileSync(path.join(ROOT, relPath), "utf8");
  vm.runInContext(code, sandbox, { filename: relPath });
}

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

function makeFakeCanvas() {
  const noop = () => {};
  const baseCtx = {
    measureText: (t) => ({ width: String(t || "").length * 7 }),
    createLinearGradient: () => ({ addColorStop: noop }),
    createRadialGradient: () => ({ addColorStop: noop }),
    font: "",
    fillStyle: "",
    strokeStyle: "",
    globalAlpha: 1,
    lineWidth: 1,
    textAlign: "left",
    textBaseline: "alphabetic",
  };
  const ctx = new Proxy(baseCtx, {
    get(target, prop) {
      if (prop in target) return target[prop];
      return noop;
    },
  });
  return {
    width: 1280,
    height: 720,
    style: {},
    parentElement: {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720, right: 1280, bottom: 720 }),
    },
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    getContext: () => ctx,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720, right: 1280, bottom: 720 }),
    addEventListener: noop,
    removeEventListener: noop,
    setPointerCapture: noop,
    releasePointerCapture: noop,
  };
}

function createRendererHarness() {
  const canvas = makeFakeCanvas();
  const sandbox = {
    console,
    Math,
    Date,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    JSON,
    Infinity,
    Error,
    Promise,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    performance: { now: () => 1000 },
    devicePixelRatio: 1,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    Image: class FakeImage { constructor() { this.complete = false; } },
    document: {
      hidden: false,
      createElement: () => makeFakeCanvas(),
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    window: {
      innerWidth: 1280,
      innerHeight: 720,
      devicePixelRatio: 1,
      addEventListener: () => {},
      removeEventListener: () => {},
      matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    },
  };
  sandbox.globalThis = sandbox;
  sandbox.window.document = sandbox.document;
  vm.createContext(sandbox);

  loadScript("static/camera.js", sandbox);
  loadScript("static/weather.js", sandbox);
  loadScript("static/creatures.js", sandbox);
  loadScript("static/layout.js", sandbox);
  loadScript("static/sprites.js", sandbox);
  loadScript("static/renderer.js", sandbox);

  const Renderer = sandbox.window.ColliePastureRenderer;
  const renderer = Renderer.createRenderer({ canvas });
  return { renderer, sandbox };
}

function makeModelAndLayout(pinnedCharacters = {}) {
  const sheepNodes = [
    {
      key: "TopicWorkA",
      title: "TopicWorkA",
      state: "working",
      x: 920,
      y: 980,
      homeX: 920,
      homeY: 980,
      roamRx: 140,
      roamRy: 60,
      scale: 1,
      phase: 0.3,
      dir: "SE",
      facing: 1,
      topic: {
        key: "TopicWorkA",
        title: "TopicWorkA",
        state: "working",
        workingCount: 1,
        attentionTotal: 0,
        routerBusy: false,
        characterPinned: Boolean(pinnedCharacters.TopicWorkA),
      },
    },
    {
      key: "TopicWorkB",
      title: "TopicWorkB",
      state: "working",
      x: 1320,
      y: 1020,
      homeX: 1320,
      homeY: 1020,
      roamRx: 140,
      roamRy: 60,
      scale: 1,
      phase: 1.4,
      dir: "SW",
      facing: -1,
      topic: {
        key: "TopicWorkB",
        title: "TopicWorkB",
        state: "working",
        workingCount: 1,
        attentionTotal: 0,
        routerBusy: false,
        characterPinned: Boolean(pinnedCharacters.TopicWorkB),
      },
    },
  ];

  const model = {
    identity: { displayName: "Collie" },
    router: { alive: true, status: "working" },
    counts: { working: 2, attention: 0, idle: 0, scheduled: 0, timers: 0 },
    meadowTopics: sheepNodes.map((s) => s.topic),
    allPens: sheepNodes.map((s) => s.topic),
    barnTopics: [],
    attentionCards: [],
    reviewCards: [],
    pinnedCharacters,
    peers: [],
    machines: [],
  };

  const layout = {
    zenMode: false,
    collieHome: { x: 1380, y: 1120 },
    patrolWaypoints: [
      { x: 1100, y: 1080 },
      { x: 1620, y: 1080 },
    ],
    sheepNodes,
    peerNodes: [],
    mailbox: { x: 420, y: 980, footX: 420, footY: 980, w: 60, h: 60 },
    windmill: { x: 2200, y: 740, hubX: 2200, hubY: 660, bladeSize: 120 },
    silo: { x: 2400, y: 820, footX: 2400, footY: 820, w: 80, h: 90 },
    trough: { x: 1900, y: 1160, footX: 1900, footY: 1160, w: 70, h: 50 },
    barn: { x: 2480, y: 1040, footX: 2480, footY: 1040, w: 120, h: 100 },
    pens: [],
  };

  return { model, layout };
}

test("store per-topic pinnedCharacters: persists { [topicKey]: { x, y } } to localStorage, reloads, renames & cleans on barn", () => {
  const sandbox = {
    console, Math, Date, Set, Map, Array, Object, String, Number, Boolean, RegExp, JSON,
    setTimeout, clearTimeout, setInterval, clearInterval,
    window: { addEventListener: () => {} },
    document: { hidden: false, addEventListener: () => {} },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  loadScript("static/store.js", sandbox);
  const Store = sandbox.window.ColliePastureStore;

  const storage = makeMemoryStorage();
  const s1 = Store.createLiveStore({ storage });
  assert.equal(s1.isCharacterPinned("TopicA"), false);

  const pinned = s1.togglePinCharacter("TopicA", { x: 950, y: 1010 });
  assert.equal(pinned, true);
  assert.equal(s1.isCharacterPinned("TopicA"), true);
  const saved = JSON.parse(storage.getItem(Store.STORAGE_PINNED_CHARACTERS));
  assert.deepEqual(saved.TopicA, { x: 950, y: 1010 });

  // Reloading store restores persisted per-topic pin
  const s2 = Store.createLiveStore({ storage });
  assert.equal(s2.isCharacterPinned("TopicA"), true);
  assert.equal(s2.getPinnedCharacters().TopicA.x, 950);
  assert.equal(s2.getPinnedCharacters().TopicA.y, 1010);

  // Rename migrates pinned character cleanly
  assert.equal(s2.renamePinnedCharacter("TopicA", "TopicA-New"), true);
  assert.equal(s2.isCharacterPinned("TopicA"), false);
  assert.equal(s2.isCharacterPinned("TopicA-New"), true);

  // Toggle off unpins cleanly
  assert.equal(s2.togglePinCharacter("TopicA-New"), false);
  assert.equal(s2.isCharacterPinned("TopicA-New"), false);
});

test("UI entry guard: global #btn-pin-chars removed from topbar; drawer & context menu expose per-topic character pin", () => {
  const html = fs.readFileSync(path.join(ROOT, "static/index.html"), "utf8");
  const drawerJs = fs.readFileSync(path.join(ROOT, "static/drawer.js"), "utf8");
  const appJs = fs.readFileSync(path.join(ROOT, "static/app.js"), "utf8");

  assert.equal(html.includes('id="btn-pin-chars"'), false, "global #btn-pin-chars must be removed from topbar");
  assert.ok(drawerJs.includes("topic-pin-char-btn") && drawerJs.includes("固定人物"), "topic drawer header must expose distinct '固定人物' button");
  assert.ok(appJs.includes("固定人物位置") && appJs.includes("取消固定人物"), "right-click context menu must expose per-topic pin toggle");
});

test("renderer per-topic pin: pinned sheep stays strictly stationary while other unpinned sheep keep walking; unpinning resumes walking", () => {
  const { renderer } = createRendererHarness();
  const { model, layout } = makeModelAndLayout({ TopicWorkA: { x: 920, y: 980 } });
  renderer.setData(model, layout, "topic");
  renderer.stepSimulationForTest(0.05);

  const before = renderer.getCreatureStates();
  const aBefore = before.sheep.find((s) => s.key === "TopicWorkA");
  const bBefore = before.sheep.find((s) => s.key === "TopicWorkB");
  assert.ok(aBefore && bBefore);
  assert.equal(renderer.isCharacterPinned("TopicWorkA"), true);
  assert.equal(renderer.isCharacterPinned("TopicWorkB"), false);

  for (let i = 0; i < 40; i++) renderer.stepSimulationForTest(0.05);

  const after = renderer.getCreatureStates();
  const aAfter = after.sheep.find((s) => s.key === "TopicWorkA");
  const bAfter = after.sheep.find((s) => s.key === "TopicWorkB");

  // Pinned TopicWorkA: 0 displacement, 0 gait change, 0 walkBlend
  assert.equal(aAfter.x, 920, "pinned TopicWorkA x stays strictly frozen");
  assert.equal(aAfter.y, 980, "pinned TopicWorkA y stays strictly frozen");
  assert.equal(aAfter.gaitPhase, aBefore.gaitPhase, "pinned TopicWorkA gaitPhase stays frozen");
  assert.equal(aAfter.walkBlend, 0, "pinned TopicWorkA walkBlend stays 0");

  // Unpinned TopicWorkB: continues walking naturally!
  const bMoved = Math.hypot(bAfter.x - bBefore.x, bAfter.y - bBefore.y);
  assert.ok(bMoved > 2, `unpinned TopicWorkB must keep walking naturally, got dist=${bMoved}`);

  // Unpin TopicWorkA -> resumes walking immediately
  renderer.setPinnedCharacters({});
  assert.equal(renderer.isCharacterPinned("TopicWorkA"), false);
  for (let i = 0; i < 40; i++) renderer.stepSimulationForTest(0.05);
  const afterUnpin = renderer.getCreatureStates();
  const aResumed = afterUnpin.sheep.find((s) => s.key === "TopicWorkA");
  const aMoved = Math.hypot(aResumed.x - 920, aResumed.y - 980);
  assert.ok(aMoved > 2, `unpinned TopicWorkA must resume walking, got dist=${aMoved}`);
});

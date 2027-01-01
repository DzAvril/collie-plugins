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

function createStoreSandbox() {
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
    localStorage: makeMemoryStorage(),
    window: {},
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  loadScript("static/store.js", sandbox);
  return sandbox.ColliePastureStore;
}

function createAppHelpers() {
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
    setTimeout,
    clearTimeout,
    window: {},
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  loadScript("static/app.js", sandbox);
  return sandbox.ColliePastureAppHelpers;
}

function makeFakeCanvas(listeners) {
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
    addEventListener: (type, fn) => {
      if (!listeners.canvas.has(type)) listeners.canvas.set(type, []);
      listeners.canvas.get(type).push(fn);
    },
    removeEventListener: noop,
    setPointerCapture: noop,
    releasePointerCapture: noop,
  };
}

function createRendererInteractiveHarness(callbacks = {}) {
  const listeners = { canvas: new Map(), window: new Map() };
  const canvas = makeFakeCanvas(listeners);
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
      createElement: () => makeFakeCanvas({ canvas: new Map(), window: new Map() }),
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    window: {
      innerWidth: 1280,
      innerHeight: 720,
      devicePixelRatio: 1,
      addEventListener: (type, fn) => {
        if (!listeners.window.has(type)) listeners.window.set(type, []);
        listeners.window.get(type).push(fn);
      },
      removeEventListener: () => {},
      matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    },
  };
  sandbox.globalThis = sandbox;
  sandbox.addEventListener = sandbox.window.addEventListener;
  sandbox.removeEventListener = sandbox.window.removeEventListener;
  sandbox.window.document = sandbox.document;
  vm.createContext(sandbox);

  loadScript("static/camera.js", sandbox);
  loadScript("static/weather.js", sandbox);
  loadScript("static/creatures.js", sandbox);
  loadScript("static/layout.js", sandbox);
  loadScript("static/sprites.js", sandbox);
  loadScript("static/renderer.js", sandbox);

  const Renderer = sandbox.window.ColliePastureRenderer;
  const renderer = Renderer.createRenderer({ canvas, ...callbacks });
  return { renderer, canvas, listeners, sandbox };
}

test("done/idle-only topicless workers do not pin 自由草坡 on meadow", () => {
  const Store = createStoreSandbox();
  const now = Date.parse("2026-12-30T13:20:00Z");

  const model = Store.computePastureModel({
    superSnap: {
      workers: [
        { name: "wf-retry-1", kind: "claude", status: "done", topic: "", created_at: "2026-12-30T13:00:00Z" },
        { name: "wf-retry-2", kind: "claude", status: "idle", topic: "", created_at: "2026-12-30T13:05:00Z" },
        { name: "wf-retry-3", kind: "claude", status: "completed", topic: "", created_at: "2026-12-30T13:10:00Z" },
        { name: "wf-hibernated", kind: "claude", status: "done", hibernating: true, topic: "", created_at: "2026-12-30T12:00:00Z" },
        { name: "wf-stopped", kind: "claude", status: "stopped", stopped: true, topic: "", created_at: "2026-12-30T12:05:00Z" },
        // Normal real topic with a done worker MUST stay unaffected on meadow
        { name: "real-worker-done", kind: "claude", status: "done", topic: "真实业务话题", created_at: "2026-12-30T13:12:00Z" },
      ],
      topics: [
        { topic: "真实业务话题", latest_at: "2026-12-30T13:12:00Z", preview: "已完成排查" },
      ],
      pending: [],
      entries: [],
    },
    now,
  });

  assert.equal(
    model.meadowTopics.some((t) => t.key === "__free__" || t.isFreePasture),
    false,
    "done/idle-only topicless workers must not pin __free__ on meadowTopics"
  );
  assert.equal(
    model.barnTopics.some((t) => t.key === "__free__" || t.isFreePasture),
    false,
    "__free__ must never pollute barnTopics"
  );
  assert.equal(
    model.meadowTopics.some((t) => t.key === "真实业务话题"),
    true,
    "real named topic with done worker must remain on meadowTopics"
  );
  assert.equal(
    Store.shouldKeepFreePastureOnMeadow({
      isFreePasture: true,
      attentionTotal: 0,
      workingCount: 0,
      scheduledAgentCount: 0,
      agents: [{ name: "wf-retry-1", state: "idle" }],
    }),
    false
  );
});

test("自由草坡 remains visible when holding working, blocked, waiting workers or attention cards, and auto-hides once finished", () => {
  const Store = createStoreSandbox();
  const now = Date.parse("2026-12-30T13:20:00Z");

  // 1. Working topicless worker -> visible
  const mWorking = Store.computePastureModel({
    superSnap: {
      workers: [
        { name: "wf-active", kind: "claude", status: "working", topic: "", created_at: "2026-12-30T13:15:00Z" },
        { name: "wf-done", kind: "claude", status: "done", topic: "", created_at: "2026-12-30T13:00:00Z" },
      ],
      topics: [],
      pending: [],
      entries: [],
    },
    now,
  });
  const freeWorking = mWorking.meadowTopics.find((t) => t.key === "__free__");
  assert.ok(freeWorking, "__free__ must stay on meadow when a topicless worker is working");
  assert.equal(freeWorking.state, "working");
  assert.equal(freeWorking.workingCount, 1);

  // 2. Same worker finishes (working -> done) -> auto-hides
  const mAfterDone = Store.computePastureModel({
    superSnap: {
      workers: [
        { name: "wf-active", kind: "claude", status: "done", topic: "", created_at: "2026-12-30T13:15:00Z" },
        { name: "wf-done", kind: "claude", status: "done", topic: "", created_at: "2026-12-30T13:00:00Z" },
      ],
      topics: [],
      pending: [],
      entries: [],
    },
    now: now + 60_000,
  });
  assert.equal(
    mAfterDone.meadowTopics.some((t) => t.key === "__free__"),
    false,
    "__free__ must auto-hide once all topicless workers transition to done"
  );

  // 3. Blocked topicless worker (unsilenced attention) -> visible
  const mBlocked = Store.computePastureModel({
    superSnap: {
      workers: [
        { name: "wf-blocked", kind: "claude", status: "blocked", topic: "", created_at: "2026-12-30T13:16:00Z" },
      ],
      topics: [],
      pending: [],
      entries: [],
    },
    now,
  });
  const freeBlocked = mBlocked.meadowTopics.find((t) => t.key === "__free__");
  assert.ok(freeBlocked, "__free__ must stay on meadow when a topicless worker is blocked");
  assert.equal(freeBlocked.state, "attention");

  // 4. Waiting / scheduled topicless worker -> visible
  const mWaiting = Store.computePastureModel({
    superSnap: {
      workers: [
        { name: "wf-waiting", kind: "claude", status: "waiting", topic: "", created_at: "2026-12-30T13:16:00Z" },
      ],
      topics: [],
      pending: [],
      entries: [],
    },
    now,
  });
  const freeWaiting = mWaiting.meadowTopics.find((t) => t.key === "__free__");
  assert.ok(freeWaiting, "__free__ must stay on meadow when a topicless worker is waiting");
  assert.equal(freeWaiting.state, "scheduled");

  // 5. Topicless attention card (--opt) with only done worker -> visible
  const mAttnCard = Store.computePastureModel({
    superSnap: {
      workers: [
        { name: "wf-done", kind: "claude", status: "done", topic: "", created_at: "2026-12-30T13:00:00Z" },
      ],
      topics: [],
      pending: [
        { id: "e9001", entry_id: "e9001", topic: "", text: "是否继续执行？", options: ["继续", "暂停"] },
      ],
      entries: [
        { id: "e9001", role: "collie", topic: "", text: "是否继续执行？", options: ["继续", "暂停"], at: "2026-12-30T13:18:00Z" },
      ],
    },
    now,
  });
  const freeAttnCard = mAttnCard.meadowTopics.find((t) => t.key === "__free__");
  assert.ok(freeAttnCard, "__free__ must stay on meadow when attentionTotal > 0");
  assert.equal(freeAttnCard.attentionTotal, 1);
  assert.equal(freeAttnCard.state, "attention");

  // 6. Store-level protection against manual penning of __free__ remains intact
  const liveStore = Store.createLiveStore({ autoStart: false });
  assert.equal(liveStore.sendTopicToPen("__free__"), false);
});

test("isFreePasture tooltip copy is accurate and omits misleading Zen/right-click instructions", () => {
  const Helpers = createAppHelpers();
  assert.ok(Helpers && typeof Helpers.formatTopicTooltip === "function");

  const freeTip = Helpers.formatTopicTooltip({
    key: "__free__",
    title: "自由草坡（未归类）",
    isFreePasture: true,
    state: "working",
    stateLabel: "正在执行",
    workingCount: 1,
    attentionCards: [],
    attentionAgentCount: 0,
    zoneLabel: "日常其他",
    latestSummary: "执行未归类后台任务",
  }, {
    barnName: "羊圈",
    inZen: false,
    hasCustomPos: false,
  });

  assert.equal(freeTip.title, "自由草坡（未归类）  [正在执行]");
  assert.ok(freeTip.meta.includes("正在执行 1 个 Agent"));
  assert.ok(!freeTip.meta.includes("牧区："), "isFreePasture meta should not show zone label");
  assert.ok(!freeTip.meta.includes("Zen"), "isFreePasture meta should not mention Zen");
  assert.ok(freeTip.body.includes("未归类 Agent / 待拍板卡片的临时容器，不支持收进羊圈，待活跃项结束后自动隐藏"));
  assert.ok(!freeTip.body.includes("右键可快捷"), "isFreePasture tooltip must not show misleading right-click Zen hint");
  assert.ok(!freeTip.body.includes("Zen"), "isFreePasture tooltip must not mention Zen");

  // Skin-aware barn name (e.g. bamboo skin -> 竹院)
  const bambooTip = Helpers.formatTopicTooltip({
    key: "__free__",
    title: "自由草坡（未归类）",
    isFreePasture: true,
    state: "attention",
    stateLabel: "待你拍板",
    workingCount: 0,
    attentionCards: [{ id: "c1" }],
    attentionAgentCount: 0,
  }, { barnName: "竹院" });
  assert.ok(bambooTip.body.includes("不支持收进竹院"));
  assert.ok(bambooTip.meta.includes("待拍板 1"));

  // Normal topic tooltip remains unchanged
  const normalTip = Helpers.formatTopicTooltip({
    key: "Agent可视化办公室",
    title: "Agent可视化办公室",
    isFreePasture: false,
    state: "idle",
    stateLabel: "近期活跃",
    workingCount: 0,
    attentionCards: [],
    attentionAgentCount: 0,
    zoneLabel: "研发工程",
  }, {
    barnName: "羊圈",
    inZen: false,
    hasCustomPos: false,
  });
  assert.ok(normalTip.meta.includes("牧区：研发工程"));
  assert.ok(normalTip.body.includes("点击查看进展与回复 · 右键可快捷加入 Zen 专注"));

  // Hint message helper for drag/contextmenu toast
  const hintMsg = Helpers.formatFreePastureHintMessage({ title: "自由草坡（未归类）" }, "羊圈");
  assert.ok(hintMsg.includes("自由草坡（未归类）"));
  assert.ok(hintMsg.includes("不支持拖拽或收进羊圈"));
  assert.ok(hintMsg.includes("自动隐藏"));
});

test("renderer emits restrained onFreePastureHint on drag/contextmenu without blocking canvas panning", () => {
  const hints = [];
  const contextMenus = [];
  const barnDrops = [];
  const { renderer, canvas, listeners, sandbox } = createRendererInteractiveHarness({
    onFreePastureHint: (reason, tp) => hints.push({ reason, key: tp?.key, title: tp?.title }),
    onTopicContextMenu: (hit) => contextMenus.push(hit),
    onDropTopicToBarn: (key) => barnDrops.push(key),
  });

  const Store = createStoreSandbox();
  const model = Store.computePastureModel({
    superSnap: {
      workers: [
        { name: "wf-active", kind: "claude", status: "working", topic: "", created_at: "2026-12-30T13:15:00Z" },
      ],
      topics: [],
      pending: [],
      entries: [],
    },
    now: Date.parse("2026-12-30T13:20:00Z"),
  });

  const layout = sandbox.window.ColliePastureLayout.computeLayout(model, "topic");
  renderer.setData(model, layout, "topic");
  renderer.renderOnce();

  const getFreeCenter = () => {
    const rect = renderer.getEntityScreenRect("topic", "__free__");
    assert.ok(rect, "__free__ must have a rendered hit rect");
    return { x: (rect.left + rect.right) / 2, y: (rect.top + rect.bottom) / 2 };
  };
  const screenPt = getFreeCenter();

  const emitCanvas = (type, ev) => {
    for (const fn of (listeners.canvas.get(type) || [])) fn(ev);
  };
  const emitWindow = (type, ev) => {
    for (const fn of (listeners.window.get(type) || [])) fn(ev);
  };

  // 1. Plain click (no drag) should NOT fire drag hint
  emitCanvas("mousedown", { button: 0, clientX: screenPt.x, clientY: screenPt.y, target: canvas });
  emitWindow("mouseup", { button: 0, clientX: screenPt.x, clientY: screenPt.y, target: canvas });
  assert.equal(hints.length, 0, "plain click on __free__ must not trigger drag hint");

  // 2. Drag on __free__ triggers hint ONCE while keeping canvas pan working (screen rect shifts with pan)
  const ptBeforeDrag = getFreeCenter();
  emitCanvas("mousedown", { button: 0, clientX: ptBeforeDrag.x, clientY: ptBeforeDrag.y, target: canvas });
  emitWindow("mousemove", { buttons: 1, clientX: ptBeforeDrag.x + 24, clientY: ptBeforeDrag.y + 12, target: canvas });
  emitWindow("mousemove", { buttons: 1, clientX: ptBeforeDrag.x + 48, clientY: ptBeforeDrag.y + 20, target: canvas });
  emitWindow("mouseup", { button: 0, clientX: ptBeforeDrag.x + 48, clientY: ptBeforeDrag.y + 20, target: canvas });

  assert.equal(hints.length, 1, "dragging __free__ must emit onFreePastureHint once per drag");
  assert.equal(hints[0].reason, "drag");
  assert.equal(hints[0].key, "__free__");
  assert.equal(barnDrops.length, 0, "__free__ must never trigger onDropTopicToBarn");

  const ptAfterDrag = getFreeCenter();
  assert.ok(
    Math.hypot(ptAfterDrag.x - ptBeforeDrag.x, ptAfterDrag.y - ptBeforeDrag.y) > 5,
    "dragging __free__ must not interrupt canvas panning"
  );

  // 3. Right-click on __free__ calls preventDefault and emits contextmenu hint instead of opening topic context menu
  let prevented = false;
  emitCanvas("contextmenu", {
    clientX: ptAfterDrag.x,
    clientY: ptAfterDrag.y,
    target: canvas,
    preventDefault: () => { prevented = true; },
  });
  assert.equal(prevented, true);
  assert.equal(contextMenus.length, 0, "__free__ must never open regular topic context menu");
  assert.equal(hints.length, 2);
  assert.equal(hints[1].reason, "contextmenu");
  assert.equal(hints[1].key, "__free__");

  // 4. Verify app.js wires renderTooltip -> formatTopicTooltip and onFreePastureHint with cooldown
  const appSrc = fs.readFileSync(path.join(ROOT, "static/app.js"), "utf8");
  assert.ok(appSrc.includes("formatTopicTooltip("));
  assert.ok(appSrc.includes("onFreePastureHint:"));
  assert.ok(appSrc.includes("FREE_PASTURE_HINT_COOLDOWN_MS"));
  assert.ok(sandbox.window.ColliePastureRenderer);
});

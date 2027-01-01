import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const Store = require(path.join(ROOT, "static/store.js"));
const Drawer = require(path.join(ROOT, "static/drawer.js"));

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    _map: map,
  };
}

function makeFakeElement(tag, docRef) {
  const attrs = new Map();
  const listeners = new Map();
  const classSet = new Set();
  const el = {
    nodeType: 1,
    tagName: String(tag || "div").toUpperCase(),
    id: "",
    _className: "",
    get className() { return this._className; },
    set className(v) {
      this._className = String(v || "");
      classSet.clear();
      for (const c of this._className.split(/\s+/).filter(Boolean)) classSet.add(c);
    },
    _text: "",
    get textContent() {
      if (this.children.length) return this.children.map((c) => c.textContent || "").join("");
      return this._text;
    },
    set textContent(v) {
      this._text = String(v ?? "");
      this.children.length = 0;
    },
    value: "",
    type: "",
    title: "",
    href: "",
    target: "",
    rel: "",
    disabled: false,
    hidden: false,
    rows: 1,
    dataset: {},
    style: {},
    children: [],
    parentNode: null,
    get parentElement() { return this.parentNode; },
    ownerDocument: docRef || null,
    scrollTop: 0,
    clientHeight: 320,
    scrollHeight: 420,
    offsetWidth: 410,
    offsetHeight: 420,
    classList: {
      add(...cs) { cs.forEach((c) => c && classSet.add(c)); el._className = [...classSet].join(" "); },
      remove(...cs) { cs.forEach((c) => c && classSet.delete(c)); el._className = [...classSet].join(" "); },
      toggle(c, force) {
        const on = force === undefined ? !classSet.has(c) : Boolean(force);
        if (on) classSet.add(c); else classSet.delete(c);
        el._className = [...classSet].join(" ");
        return on;
      },
      contains(c) { return classSet.has(c); },
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    removeAttribute(k) { attrs.delete(k); },
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    removeEventListener(ev, fn) {
      const list = listeners.get(ev);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(ev) {
      const e = typeof ev === "string" ? { type: ev } : ev;
      if (!e.target) e.target = this;
      if (typeof e.preventDefault !== "function") e.preventDefault = () => {};
      if (typeof e.stopPropagation !== "function") e.stopPropagation = () => {};
      for (const fn of (listeners.get(e.type) || []).slice()) fn(e);
    },
    click(opts) { this.dispatchEvent({ type: "click", isTrusted: true, ...(opts || {}) }); },
    appendChild(child) {
      if (!child) return child;
      if (child._isFrag) {
        for (const c of child.children.slice()) this.appendChild(c);
        child.children.length = 0;
        return child;
      }
      if (child.parentNode && Array.isArray(child.parentNode.children)) {
        const idx = child.parentNode.children.indexOf(child);
        if (idx >= 0) child.parentNode.children.splice(idx, 1);
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    append(...nodes) { for (const n of nodes) this.appendChild(n); },
    prepend(child) {
      if (!child) return;
      child.parentNode = this;
      this.children.unshift(child);
    },
    replaceChildren(...nodes) {
      this.children.forEach((c) => { c.parentNode = null; });
      this.children.length = 0;
      this.append(...nodes);
    },
    remove() {
      if (this.parentNode && Array.isArray(this.parentNode.children)) {
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
      }
      this.parentNode = null;
    },
    focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; },
    blur() {},
    scrollTo({ top }) { this.scrollTop = Number(top) || 0; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 1280, height: 720, right: 1280, bottom: 720 }; },
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    matches(sel) {
      const s = String(sel || "").trim();
      if (!s) return false;
      if (s.includes(",")) return s.split(",").some((p) => this.matches(p));
      const clsMatches = s.match(/\.([a-zA-Z0-9_-]+)/g) || [];
      for (const cm of clsMatches) {
        if (!this.classList.contains(cm.slice(1))) return false;
      }
      if (clsMatches.length > 0) return true;
      return this.tagName === s.toUpperCase();
    },
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.matches && cur.matches(sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const ch of (n.children || [])) {
          if (ch.nodeType === 1 && ch.matches && ch.matches(sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
  };
  return el;
}

function makeFakeDoc() {
  const doc = {
    activeElement: null,
    hidden: false,
    body: null,
    createElement(tag) { return makeFakeElement(tag, doc); },
    createElementNS(_ns, tag) { return makeFakeElement(tag, doc); },
    createTextNode(t) { return { nodeType: 3, textContent: String(t ?? ""), children: [], parentNode: null }; },
    createDocumentFragment() {
      const f = makeFakeElement("#frag", doc);
      f._isFrag = true;
      return f;
    },
    getElementById() { return null; },
    querySelector() { return null; },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.body = makeFakeElement("body", doc);
  return doc;
}

function createHarness({ initialSuperSnap, zenMode = false, actionsOverrides = {} }) {
  const doc = makeFakeDoc();
  const storage = createMemoryStorage();
  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Set,
    Map,
    Array,
    Object,
    Number,
    String,
    Boolean,
    RegExp,
    Error,
    Promise,
    URL: { createObjectURL: () => "blob:typing-test", revokeObjectURL: () => {} },
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame: () => {},
    localStorage: storage,
    document: doc,
    window: null,
    innerWidth: 1440,
    innerHeight: 900,
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    getSelection: () => null,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  for (const rel of ["static/store.js", "static/markdown.js", "static/settings.js", "static/drawer.js"]) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), "utf8"), sandbox, { filename: rel });
  }

  const StoreMod = sandbox.ColliePastureStore;
  const DrawerMod = sandbox.ColliePastureDrawer;
  const liveStore = StoreMod.createLiveStore({ storage, zenMode });
  liveStore.state.superSnap = initialSuperSnap;
  liveStore.recompute("init");

  const stage = doc.createElement("div");
  const root = doc.createElement("div");
  const headEl = doc.createElement("div");
  const arrowEl = doc.createElement("div");
  const titleEl = doc.createElement("h2");
  const subEl = doc.createElement("div");
  const extraEl = doc.createElement("span");
  const agentsEl = doc.createElement("div");
  const bodyEl = doc.createElement("div");
  const footEl = doc.createElement("div");
  const pinBtn = doc.createElement("button");
  const widenBtn = doc.createElement("button");
  const closeBtn = doc.createElement("button");
  root.append(arrowEl, headEl, agentsEl, bodyEl, footEl);
  headEl.append(titleEl, subEl, extraEl, pinBtn, widenBtn, closeBtn);
  stage.append(root);
  doc.body.append(stage);

  const sentPayloads = [];
  const drawer = DrawerMod.createDrawer({
    root,
    headEl,
    arrowEl,
    titleEl,
    subEl,
    extraEl,
    agentsEl,
    bodyEl,
    footEl,
    pinBtn,
    widenBtn,
    closeBtn,
    storage,
    store: liveStore,
    actions: {
      whistleSay: async (_ev, payload) => {
        sentPayloads.push(payload);
        return { entry: { id: `e_sent_${sentPayloads.length}`, at: new Date().toISOString(), topic: payload.topic } };
      },
      getTopicView: async () => null,
      ...actionsOverrides,
    },
    toast() {},
  });

  liveStore.subscribe(() => drawer.refreshIfOpen());
  return { doc, stage, root, bodyEl, footEl, liveStore, drawer, DrawerMod, sentPayloads };
}

test("1. Pure resolveTopicTypingState: per-topic attribution, 3-tier health, queued/waking/offline & strict isolation", () => {
  const now = Date.UTC(2026, 11, 30, 8, 0, 0);
  const iso = (agoSec) => new Date(now - agoSec * 1000).toISOString();

  const makeModel = (overrides = {}) => Store.computePastureModel({
    superSnap: {
      router: {
        alive: true,
        status: "working",
        turn_kind: "chat",
        replied: false,
        health: "active",
        turn_started_at: iso(12),
        last_progress_at: iso(2),
        thinking_topics: ["e10", "TopicA"],
        ...(overrides.router || {}),
      },
      paused: Boolean(overrides.paused),
      msg_states: overrides.msg_states || {},
      topics: overrides.topics || [
        { topic: "TopicA", root_id: "e10", latest_at: iso(10), router_busy: true, router_busy_since: iso(12) },
        { topic: "TopicB", root_id: "e20", latest_at: iso(30), router_busy: false },
      ],
      entries: overrides.entries || [
        { id: "e10", role: "user", topic: "TopicA", text: "查一下 TopicA", at: iso(12) },
        { id: "e20", role: "user", topic: "TopicB", text: "TopicB 问题", at: iso(30) },
      ],
      workers: [],
    },
    sseOffline: Boolean(overrides.sseOffline),
    nowMs: now,
  });

  // 1a. TopicA active working -> compact 3-dot bouncing state; TopicB -> strictly null (zero cross-talk)
  const m1 = makeModel();
  const penA = m1.allPens.find((p) => p.key === "TopicA");
  const penB = m1.allPens.find((p) => p.key === "TopicB");
  const stA = Drawer.resolveTopicTypingState(penA, m1, { nowMs: now });
  const stB = Drawer.resolveTopicTypingState(penB, m1, { nowMs: now });
  assert.ok(stA);
  assert.equal(stA.phase, "working");
  assert.equal(stA.health, "active");
  assert.equal(Drawer.isCompactTopicTypingState(stA), true);
  assert.equal(stB, null, "TopicB must NEVER show typing indicator when only TopicA is busy");

  // 1b. msg_states queued & waking
  const mQueued = makeModel({
    router: { alive: true, status: "idle", thinking_topics: [] },
    topics: [
      { topic: "TopicA", root_id: "e10", latest_at: iso(10), router_busy: false },
      { topic: "TopicB", root_id: "e20", latest_at: iso(30), router_busy: false },
    ],
    msg_states: { e20: { state: "queued", since: iso(4) } },
  });
  const qA = Drawer.resolveTopicTypingState(mQueued.allPens.find((p) => p.key === "TopicA"), mQueued, { nowMs: now });
  const qB = Drawer.resolveTopicTypingState(mQueued.allPens.find((p) => p.key === "TopicB"), mQueued, { nowMs: now });
  assert.equal(qA, null);
  assert.equal(qB.phase, "queued");
  assert.equal(Drawer.isCompactTopicTypingState(qB), true);

  const mWaking = makeModel({
    router: { alive: false, status: "starting", thinking_topics: [] },
    topics: [{ topic: "TopicB", root_id: "e20", latest_at: iso(30), router_busy: false }],
    msg_states: { e20: { state: "queued", since: iso(3) } },
  });
  const wB = Drawer.resolveTopicTypingState(mWaking.allPens.find((p) => p.key === "TopicB"), mWaking, { nowMs: now });
  assert.equal(wB.phase, "waking");
  assert.equal(Drawer.isCompactTopicTypingState(wB), true);

  // 1c. Slow & Stuck progressive disclosure tiers
  const mSlow = makeModel({
    router: { health: "slow", turn_started_at: iso(95), last_progress_at: iso(70) },
  });
  const slowA = Drawer.resolveTopicTypingState(mSlow.allPens.find((p) => p.key === "TopicA"), mSlow, { nowMs: now });
  assert.equal(slowA.phase, "working");
  assert.equal(slowA.health, "slow");
  assert.equal(Drawer.isCompactTopicTypingState(slowA), false);

  const mStuck = makeModel({
    router: { health: "stuck", turn_started_at: iso(300), last_progress_at: iso(240), pane_id: "router-pane-1" },
  });
  const stuckA = Drawer.resolveTopicTypingState(mStuck.allPens.find((p) => p.key === "TopicA"), mStuck, { nowMs: now });
  assert.equal(stuckA.phase, "working");
  assert.equal(stuckA.health, "stuck");
  assert.equal(stuckA.paneId, "router-pane-1");
  assert.equal(Drawer.isCompactTopicTypingState(stuckA), false);

  // 1d. Offline, paused, blocked/dreaming guards
  const mOffline = makeModel({ sseOffline: true });
  assert.equal(Drawer.resolveTopicTypingState(mOffline.allPens.find((p) => p.key === "TopicA"), mOffline, { nowMs: now }).phase, "offline");
  const mPaused = makeModel({ paused: true });
  assert.equal(Drawer.resolveTopicTypingState(mPaused.allPens.find((p) => p.key === "TopicA"), mPaused, { nowMs: now }), null);
  const mDream = makeModel({ router: { status: "dreaming" } });
  assert.equal(Drawer.resolveTopicTypingState(mDream.allPens.find((p) => p.key === "TopicA"), mDream, { nowMs: now }), null);
});

test("2. Topic drawer renders 1:1 iMessage 3-dot bouncing pill, progressive slow/stuck tiers & avoids animation restart flicker", () => {
  const now = Date.now();
  const iso = (agoSec) => new Date(now - agoSec * 1000).toISOString();

  const { bodyEl, liveStore, drawer } = createHarness({
    initialSuperSnap: {
      router: { alive: true, status: "working", turn_kind: "chat", health: "active", turn_started_at: iso(0), last_progress_at: iso(0), thinking_topics: ["e1", "Alpha"] },
      topics: [
        { topic: "Alpha", root_id: "e1", latest_at: iso(1), router_busy: true },
        { topic: "Beta", root_id: "e2", latest_at: iso(20), router_busy: false },
      ],
      entries: [
        { id: "e1", role: "user", topic: "Alpha", text: "你好", at: iso(1) },
        { id: "e2", role: "user", topic: "Beta", text: "闲聊", at: iso(20) },
      ],
      workers: [],
    },
  });

  // Open Alpha -> compact 3-dot bouncing pill visible!
  drawer.open("topic", "Alpha");
  const row = bodyEl.querySelector(".topic-typing-row");
  assert.ok(row, "Topic drawer must mount .topic-typing-row");
  assert.equal(row.hidden, false);
  assert.equal(row.classList.contains("is-compact"), true);
  assert.equal(row.classList.contains("is-active"), true);
  const bubble = row.querySelector(".im-bubble");
  assert.ok(bubble && bubble.classList.contains("is-compact") && bubble.classList.contains("is-active"));
  const dots = row.querySelector(".im-dots");
  assert.ok(dots);
  assert.equal(dots.children.length, 3, "Must render exact 3 bouncing dots");
  assert.equal(bubble.textContent.trim(), "", "Compact 3-dot pill must have zero visible text");
  assert.ok(bubble.title.includes("正在处理"), "Hover title must preserve dynamic status copy");

  // Repeat SSE refresh with identical state -> exact same .im-dots DOM node preserved (zero CSS animation flicker)
  liveStore.recompute("sse-noop");
  assert.equal(row.querySelector(".im-dots"), dots, "Unchanged typing state must NOT rebuild .im-dots DOM node");

  // Transition to slow -> expands full text + amber dots + elapsed meta
  liveStore.state.superSnap = {
    ...liveStore.state.superSnap,
    router: { ...liveStore.state.superSnap.router, health: "slow", turn_started_at: iso(90), last_progress_at: iso(70) },
  };
  liveStore.recompute("slow");
  assert.equal(row.hidden, false);
  assert.equal(row.classList.contains("is-slow"), true);
  assert.equal(row.classList.contains("is-compact"), false);
  assert.ok(row.querySelector(".im-dots.is-slow"));
  assert.ok(row.textContent.includes("处理较久"));

  // Transition to stuck -> expands alert icon + paused label + terminal link
  liveStore.state.superSnap = {
    ...liveStore.state.superSnap,
    router: { ...liveStore.state.superSnap.router, health: "stuck", turn_started_at: iso(240), last_progress_at: iso(180), pane_id: "router-p9" },
  };
  liveStore.recompute("stuck");
  assert.equal(row.classList.contains("is-stuck"), true);
  assert.ok(row.textContent.includes("疑似卡住"));
  assert.ok(row.textContent.includes("动效已暂停"));
  const termLink = row.querySelector(".im-act.is-term");
  assert.ok(termLink && termLink.href.includes("router-p9"));

  // Collie finishes replying -> disappears immediately (0ms)
  liveStore.state.superSnap = {
    ...liveStore.state.superSnap,
    router: { alive: true, status: "idle", replied: true, thinking_topics: [] },
    topics: [
      { topic: "Alpha", root_id: "e1", latest_at: iso(0), router_busy: false },
      { topic: "Beta", root_id: "e2", latest_at: iso(20), router_busy: false },
    ],
    entries: [
      ...liveStore.state.superSnap.entries,
      { id: "e3", role: "collie", topic: "Alpha", text: "搞定了！", at: iso(0) },
    ],
  };
  liveStore.recompute("done");
  assert.equal(row.hidden, true, "Typing indicator must hide immediately when Router finishes");

  // Switch to idle Beta -> stays hidden
  drawer.open("topic", "Beta");
  assert.equal(bodyEl.querySelector(".topic-typing-row").hidden, true);
});

test("3. Multi-pinned drawers & Zen mode: strict per-topic isolation and optimistic local-send feedback", async () => {
  const now = Date.now();
  const iso = (agoSec) => new Date(now - agoSec * 1000).toISOString();

  const { stage, liveStore, drawer } = createHarness({
    zenMode: true,
    initialSuperSnap: {
      router: { alive: true, status: "idle", thinking_topics: [] },
      topics: [
        { topic: "ZenA", root_id: "e100", latest_at: iso(20), router_busy: false },
        { topic: "ZenB", root_id: "e200", latest_at: iso(25), router_busy: false },
      ],
      entries: [
        { id: "e100", role: "user", topic: "ZenA", text: "Zen A 消息", at: iso(20) },
        { id: "e200", role: "user", topic: "ZenB", text: "Zen B 消息", at: iso(25) },
      ],
      workers: [],
    },
  });
  liveStore.addZenTopic("ZenA");
  liveStore.addZenTopic("ZenB");

  try {
    // Pin both ZenA and ZenB side by side
    assert.equal(drawer.pinTopic("ZenA"), true);
    assert.equal(drawer.pinTopic("ZenB"), true);

    const pinnedRoots = stage.children.filter((n) => n.classList && n.classList.contains("is-pinned"));
    assert.equal(pinnedRoots.length, 2);
    const rootA = pinnedRoots.find((n) => n.dataset.pinnedTopic === "ZenA");
    const rootB = pinnedRoots.find((n) => n.dataset.pinnedTopic === "ZenB");
    const rowA = rootA.querySelector(".topic-typing-row");
    const rowB = rootB.querySelector(".topic-typing-row");
    assert.equal(rowA.hidden, true);
    assert.equal(rowB.hidden, true);

    // Send a reply inside pinned ZenA -> ONLY ZenA shows optimistic 3-dot queued pill; ZenB stays hidden!
    const taA = rootA.querySelector(".reply-textarea");
    const sendA = rootA.querySelector(".reply-send-btn");
    taA.value = "请帮我检查 ZenA";
    sendA.dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(rowA.hidden, false, "Sending reply in ZenA must immediately show optimistic 3-dot pill in ZenA");
    assert.equal(rowA.querySelector(".im-dots").children.length, 3);
    assert.equal(rowB.hidden, true, "Optimistic send in ZenA must NEVER leak into pinned ZenB");

    // SSE reports ZenA router_busy: true -> ZenA promotes to active bouncing 3-dot; ZenB still hidden!
    liveStore.state.superSnap = {
      ...liveStore.state.superSnap,
      router: { alive: true, status: "working", turn_kind: "chat", health: "active", thinking_topics: ["e100", "ZenA"] },
      topics: [
        { topic: "ZenA", root_id: "e100", latest_at: iso(1), router_busy: true },
        { topic: "ZenB", root_id: "e200", latest_at: iso(25), router_busy: false },
      ],
    };
    liveStore.recompute("zenA-busy");
    assert.equal(rowA.hidden, false);
    assert.equal(rowA.classList.contains("is-active"), true);
    assert.equal(rowB.hidden, true, "ZenB must stay strictly hidden while only ZenA is busy");

    // ZenA finishes with a Collie reply, while ZenB starts processing -> ZenA hides at 0ms, ZenB shows 3-dot pill!
    liveStore.state.superSnap = {
      ...liveStore.state.superSnap,
      router: { alive: true, status: "working", turn_kind: "chat", health: "active", thinking_topics: ["e200", "ZenB"] },
      topics: [
        { topic: "ZenA", root_id: "e100", latest_at: iso(0), router_busy: false },
        { topic: "ZenB", root_id: "e200", latest_at: iso(0), router_busy: true },
      ],
      entries: [
        ...liveStore.state.superSnap.entries,
        { id: "e101", role: "collie", topic: "ZenA", text: "ZenA 已完成", at: iso(0) },
      ],
    };
    liveStore.recompute("zenB-busy");
    assert.equal(rowA.hidden, true, "ZenA must hide at 0ms when its reply arrives");
    assert.equal(rowB.hidden, false, "ZenB must show 3-dot pill when ZenB becomes busy");
    assert.equal(rowB.querySelector(".im-dots").children.length, 3);
  } finally {
    // Clean up pinned drawers (stops any timers cleanly)
    drawer.closePinnedTopic("ZenA");
    drawer.closePinnedTopic("ZenB");
  }
});

test("4. CSS 1:1 contract: exact im-dot-bounce curve, stagger delays, reduced-motion & forced-colors rules", () => {
  const css = fs.readFileSync(path.join(ROOT, "static/style.css"), "utf8");
  assert.ok(css.includes("@keyframes im-dot-bounce"), "Must define @keyframes im-dot-bounce");
  assert.ok(css.includes("@keyframes im-dot-breathe"), "Must define @keyframes im-dot-breathe");
  assert.ok(css.includes("1.28s cubic-bezier(.38, .08, .28, 1) infinite"), "Must match Collie 1.28s bounce easing curve");
  assert.ok(css.includes("animation-delay: 160ms"), "2nd dot must stagger by 160ms");
  assert.ok(css.includes("animation-delay: 320ms"), "3rd dot must stagger by 320ms");
  assert.ok(css.includes("translateY(-3.5px)"), "Bounce amplitude must match -3.5px");
  assert.ok(css.includes("prefers-reduced-motion: reduce") && css.includes(".im-dots span { animation: none; }"));
  assert.ok(css.includes("forced-colors: active"));
});

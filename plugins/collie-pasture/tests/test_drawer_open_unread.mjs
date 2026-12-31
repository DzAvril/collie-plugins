import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

function loadScript(relPath, sandbox) {
  const code = fs.readFileSync(path.join(ROOT, relPath), "utf8");
  vm.runInContext(code, sandbox, { filename: relPath });
}

function makeFakeElement(tag) {
  const attrs = new Map();
  const listeners = new Map();
  const classSet = new Set();
  const el = {
    tagName: String(tag || "div").toUpperCase(),
    _className: "",
    get className() { return this._className; },
    set className(v) {
      this._className = String(v || "");
      classSet.clear();
      for (const c of this._className.split(/\s+/).filter(Boolean)) classSet.add(c);
    },
    textContent: "",
    innerHTML: "",
    value: "",
    type: "",
    title: "",
    disabled: false,
    hidden: false,
    rows: 1,
    dataset: {},
    style: {},
    children: [],
    parentNode: null,
    _scrollTop: 0,
    _clientHeight: 320,
    get scrollTop() { return this._scrollTop; },
    set scrollTop(v) { this._scrollTop = Number(v) || 0; },
    get clientHeight() { return this._clientHeight; },
    set clientHeight(v) { this._clientHeight = Number(v) || 0; },
    get scrollHeight() {
      const countMsgs = (node) => {
        let c = 0;
        if (node.className && String(node.className).includes("chat-msg") && !String(node.className).includes("chat-msg-")) c += 1;
        for (const ch of (node.children || [])) c += countMsgs(ch);
        return c;
      };
      return 80 + countMsgs(this) * 60;
    },
    classList: {
      add(...cls) { for (const c of cls) if (c) classSet.add(c); el.className = Array.from(classSet).join(" "); },
      remove(...cls) { for (const c of cls) classSet.delete(c); el.className = Array.from(classSet).join(" "); },
      toggle(c, force) {
        const on = force === undefined ? !classSet.has(c) : Boolean(force);
        if (on) classSet.add(c); else classSet.delete(c);
        el.className = Array.from(classSet).join(" ");
        return on;
      },
      contains(c) { return classSet.has(c) || String(el.className || "").split(/\s+/).includes(c); },
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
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
      const type = typeof ev === "string" ? ev : ev.type;
      const list = listeners.get(type) || [];
      for (const fn of list.slice()) fn(typeof ev === "string" ? { type } : ev);
    },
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
      for (const ch of this.children) ch.parentNode = null;
      this.children.length = 0;
      for (const n of nodes) this.appendChild(n);
    },
    remove() {
      if (this.parentNode && Array.isArray(this.parentNode.children)) {
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
      }
      this.parentNode = null;
    },
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    focus() {},
    blur() {},
    getBoundingClientRect() {
      return { left: 100, top: 100, right: 560, bottom: 520, width: 460, height: 420 };
    },
    querySelector(sel) {
      const cls = sel.startsWith(".") ? sel.slice(1) : null;
      const walk = (node) => {
        for (const ch of (node.children || [])) {
          if (cls && ch.classList && ch.classList.contains(cls)) return ch;
          const sub = walk(ch);
          if (sub) return sub;
        }
        return null;
      };
      return walk(this);
    },
    querySelectorAll(sel) {
      const out = [];
      const cls = sel.startsWith(".") ? sel.slice(1) : null;
      const walk = (node) => {
        for (const ch of (node.children || [])) {
          if (cls && ch.classList && ch.classList.contains(cls)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    },
  };
  return el;
}

function createHarness(initialSuperSnap, opts) {
  const cfg = opts || {};
  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
    removeItem: (k) => { mem.delete(k); },
  };
  const docListeners = new Map();
  const fakeDocument = {
    hidden: false,
    activeElement: null,
    body: makeFakeElement("body"),
    createElement: (tag) => makeFakeElement(tag),
    createElementNS: (_ns, tag) => makeFakeElement(tag),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t || ""), parentNode: null }),
    createDocumentFragment: () => ({ _isFrag: true, children: [], appendChild(c) { this.children.push(c); return c; } }),
    getElementById: () => null,
    addEventListener(ev, fn) {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
    removeEventListener(ev, fn) {
      const list = docListeners.get(ev);
      if (!list) return;
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    dispatchEvent(ev) {
      const type = typeof ev === "string" ? ev : ev.type;
      for (const fn of (docListeners.get(type) || []).slice()) fn(typeof ev === "string" ? { type } : ev);
    },
    getSelection: () => null,
  };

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
    Promise,
    RegExp,
    Error,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: clearTimeout,
    localStorage: fakeStorage,
    document: fakeDocument,
    innerWidth: 1440,
    innerHeight: 900,
    addEventListener() {},
    removeEventListener() {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  loadScript("static/markdown.js", sandbox);
  loadScript("static/sprites.js", sandbox);
  loadScript("static/settings.js", sandbox);
  loadScript("static/store.js", sandbox);
  loadScript("static/drawer.js", sandbox);

  const StoreMod = sandbox.ColliePastureStore;
  const DrawerMod = sandbox.ColliePastureDrawer;
  const SettingsMod = sandbox.ColliePastureSettings;

  const settings = SettingsMod.createSettingsManager({ storage: fakeStorage });
  const liveStore = StoreMod.createLiveStore({ storage: fakeStorage });
  liveStore.state.superSnap = initialSuperSnap;
  liveStore.state.stateSnap = { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] };
  liveStore.recompute("init");

  const root = makeFakeElement("div");
  const titleEl = makeFakeElement("div");
  const subEl = makeFakeElement("div");
  const extraEl = makeFakeElement("div");
  const bodyEl = makeFakeElement("div");
  const footEl = makeFakeElement("div");
  const closeBtn = makeFakeElement("button");
  const arrowEl = makeFakeElement("div");
  root.append(titleEl, subEl, extraEl, bodyEl, footEl, closeBtn, arrowEl);

  const actionReadCalls = [];
  const whistleSayCalls = [];
  const actions = {
    fetchTopicView: async () => null,
    markTopicRead: async (topicKey, cursor) => { actionReadCalls.push({ topicKey, cursor }); },
    whistleSay: async (_ev, payload) => {
      whistleSayCalls.push(payload);
      return typeof cfg.onWhistleSay === "function" ? cfg.onWhistleSay(payload) : { ok: true };
    },
  };

  const drawer = DrawerMod.createDrawer({
    root,
    titleEl,
    subEl,
    extraEl,
    bodyEl,
    footEl,
    closeBtn,
    arrowEl,
    store: liveStore,
    actions,
    settings,
    toast() {},
    onClose() {},
  });

  liveStore.subscribe(() => {
    drawer.refreshIfOpen();
  });

  return { sandbox, fakeDocument, fakeStorage, mem, StoreMod, settings, liveStore, drawer, bodyEl, footEl, actions, actionReadCalls, whistleSayCalls };
}

test("Drawer open unread sync: new SSE messages seen in open drawer auto-advance read_cursor (debounced) and stay read after close", async () => {
  const t0 = Date.now() - 60_000;
  const t1 = t0 + 10_000;
  const t2 = t0 + 25_000;
  const t3 = t0 + 40_000;

  const { liveStore, drawer, actionReadCalls } = createHarness({
    router: { alive: true, status: "working" },
    topics: [{ topic: "TopicA", root_id: "rA", latest_at: new Date(t0).toISOString() }],
    entries: [
      { id: "e100", role: "user", topic: "TopicA", text: "你好", at: new Date(t0).toISOString() },
      { id: "e101", role: "collie", topic: "TopicA", text: "收到，处理中", at: new Date(t1).toISOString() },
    ],
    workers: [{ name: "w1", status: "working", kind: "claude", topic: "TopicA" }],
  });

  // 1. Open TopicA drawer -> marks e101 read
  drawer.open("topic", "TopicA");
  let pen = liveStore.getModel().allPens.find((p) => p.key === "TopicA");
  assert.equal(pen.unreadCount, 0);

  // 2. While drawer is OPEN, new SSE reply e102 arrives AND worker finishes (working -> idle)
  liveStore.state.superSnap = {
    router: { alive: true, status: "idle" },
    topics: [{ topic: "TopicA", root_id: "rA", latest_at: new Date(t2).toISOString() }],
    entries: [
      { id: "e100", role: "user", topic: "TopicA", text: "你好", at: new Date(t0).toISOString() },
      { id: "e101", role: "collie", topic: "TopicA", text: "收到，处理中", at: new Date(t1).toISOString() },
      { id: "e102", role: "collie", topic: "TopicA", text: "任务已完成！", at: new Date(t2).toISOString() },
    ],
    workers: [],
  };
  liveStore.recompute("sse-tick");

  // Wait past debounce window (180ms) -> read_cursor auto-advances to e102!
  await new Promise((r) => setTimeout(r, 240));
  pen = liveStore.getModel().allPens.find((p) => p.key === "TopicA");
  assert.equal(pen.unreadCount, 0, "Open drawer seeing e102 must auto-advance read_cursor after debounce");
  assert.ok(actionReadCalls.some((c) => c.topicKey === "TopicA" && c.cursor.maxEntryNum === 102));

  // 3. Close drawer -> MUST remain 0 unread (never pop back up for e102!)
  drawer.close();
  pen = liveStore.getModel().allPens.find((p) => p.key === "TopicA");
  assert.equal(pen.unreadCount, 0, "Closing drawer after reading e102 must keep unreadCount === 0");
  assert.equal(pen.hasUnread, false);

  // 4. AFTER drawer closes, a brand-new message e103 arrives -> MUST be marked unread!
  liveStore.state.superSnap = {
    ...liveStore.state.superSnap,
    topics: [{ topic: "TopicA", root_id: "rA", latest_at: new Date(t3).toISOString() }],
    entries: [
      ...liveStore.state.superSnap.entries,
      { id: "e103", role: "collie", topic: "TopicA", text: "关抽屉后才到的新消息", at: new Date(t3).toISOString() },
    ],
  };
  liveStore.recompute("sse-after-close");
  pen = liveStore.getModel().allPens.find((p) => p.key === "TopicA");
  assert.equal(pen.unreadCount, 1, "Message e103 arriving AFTER closing drawer MUST be marked unread!");
  assert.deepEqual(Array.from(pen.unreadEntryIds), ["e103"]);
});

test("Drawer open unread sync: closing drawer IMMEDIATELY after new message arrives flushes read_cursor synchronously", () => {
  const t0 = Date.now() - 30_000;
  const t1 = t0 + 10_000;
  const t2 = t0 + 20_000;

  const { liveStore, drawer } = createHarness({
    router: { alive: true, status: "idle" },
    topics: [{ topic: "FastClose", root_id: "rF", latest_at: new Date(t0).toISOString() }],
    entries: [
      { id: "e200", role: "collie", topic: "FastClose", text: "初始消息", at: new Date(t0).toISOString() },
    ],
    workers: [],
  });

  drawer.open("topic", "FastClose");
  // New message arrives while drawer is open
  liveStore.state.superSnap = {
    ...liveStore.state.superSnap,
    topics: [{ topic: "FastClose", root_id: "rF", latest_at: new Date(t1).toISOString() }],
    entries: [
      ...liveStore.state.superSnap.entries,
      { id: "e201", role: "collie", topic: "FastClose", text: "刚看到就关抽屉", at: new Date(t1).toISOString() },
    ],
  };
  liveStore.recompute("sse-fast");

  // User IMMEDIATELY closes drawer (0ms later, before 180ms debounce fires!)
  drawer.close();
  const penAfterClose = liveStore.getModel().allPens.find((p) => p.key === "FastClose");
  assert.equal(penAfterClose.unreadCount, 0, "Close fallback MUST synchronously advance read_cursor to displayed e201");
  assert.equal(penAfterClose.hasUnread, false);

  // Post-close new message e202 still accurately shows as unread
  liveStore.state.superSnap = {
    ...liveStore.state.superSnap,
    topics: [{ topic: "FastClose", root_id: "rF", latest_at: new Date(t2).toISOString() }],
    entries: [
      ...liveStore.state.superSnap.entries,
      { id: "e202", role: "collie", topic: "FastClose", text: "关抽屉后新消息", at: new Date(t2).toISOString() },
    ],
  };
  liveStore.recompute("sse-post-close");
  const penPost = liveStore.getModel().allPens.find((p) => p.key === "FastClose");
  assert.equal(penPost.unreadCount, 1);
  assert.deepEqual(Array.from(penPost.unreadEntryIds), ["e202"]);
});

test("Drawer open unread sync: switching directly from TopicA to TopicB flushes TopicA & hydration sync works", async () => {
  const t0 = Date.now() - 40_000;
  const t1 = t0 + 15_000;

  const { liveStore, drawer } = createHarness({
    router: { alive: true, status: "idle" },
    topics: [
      { topic: "Topic1", root_id: "r1", latest_at: new Date(t0).toISOString() },
      { topic: "Topic2", root_id: "r2", latest_at: new Date(t0).toISOString() },
    ],
    entries: [
      { id: "e300", role: "collie", topic: "Topic1", text: "第一条", at: new Date(t0).toISOString() },
      { id: "e301", role: "collie", topic: "Topic2", text: "第二条", at: new Date(t0).toISOString() },
    ],
    workers: [],
  });

  drawer.open("topic", "Topic1");
  // Hydrated newer entry arrives for Topic1 while open
  liveStore.setHydratedTopicEntries("Topic1", [
    { id: "e300", role: "collie", topic: "Topic1", text: "第一条", at: new Date(t0).toISOString() },
    { id: "e305", role: "collie", topic: "Topic1", text: "水合拉到的新消息", at: new Date(t1).toISOString() },
  ], new Date(t1).toISOString());

  // Switch directly to Topic2 without calling close()
  drawer.open("topic", "Topic2");
  const pen1 = liveStore.getModel().allPens.find((p) => p.key === "Topic1");
  assert.equal(pen1.unreadCount, 0, "Direct topic switch must flush Topic1 displayed cursor e305");
  drawer.close();
});

test("Drawer open unread sync: syncOpenTopicReadNow updates synced cursor before store.markTopicRead to avoid re-entrant timer & close redraw", () => {
  const t0 = Date.now() - 30_000;
  const t1 = t0 + 10_000;

  const origSetTimeout = globalThis.setTimeout;
  const scheduledDelays = [];
  globalThis.setTimeout = (fn, ms, ...args) => {
    scheduledDelays.push(ms);
    return origSetTimeout(fn, ms, ...args);
  };

  try {
    const { liveStore, drawer } = createHarness({
      router: { alive: true, status: "idle" },
      topics: [{ topic: "NoReenter", root_id: "rNR", latest_at: new Date(t0).toISOString() }],
      entries: [
        { id: "e400", role: "collie", topic: "NoReenter", text: "第一条", at: new Date(t0).toISOString() },
      ],
      workers: [],
    });

    drawer.open("topic", "NoReenter");
    liveStore.state.superSnap = {
      ...liveStore.state.superSnap,
      topics: [{ topic: "NoReenter", root_id: "rNR", latest_at: new Date(t1).toISOString() }],
      entries: [
        ...liveStore.state.superSnap.entries,
        { id: "e401", role: "collie", topic: "NoReenter", text: "新消息触发同步", at: new Date(t1).toISOString() },
      ],
    };
    liveStore.recompute("sse-arrive");

    // Clear recorded delays before flushing via close()
    scheduledDelays.length = 0;
    let markReadCalls = 0;
    const origMark = liveStore.markTopicRead.bind(liveStore);
    liveStore.markTopicRead = (...args) => {
      markReadCalls += 1;
      return origMark(...args);
    };

    drawer.close();
    assert.equal(markReadCalls, 1, "close() must invoke markTopicRead once");
    assert.ok(
      !scheduledDelays.includes(180),
      `syncOpenTopicReadNow must not re-entrantly schedule an extra 180ms sync timer, got delays: ${JSON.stringify(scheduledDelays)}`
    );
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }
});

test("Regression: sending message 2 after reading message 1 must NEVER turn message 1 back into unread (autoClose ON & OFF)", async () => {
  const t1 = Date.now() - 53_000;
  const t2 = Date.now() - 2_000;
  const t3 = Date.now() + 2_000;

  // Scenario A: autoCloseDrawerAfterAction = true, whistleSay returns { ok: true } (no entry id), SSE delivers user's msg 2 AFTER drawer closes
  const { settings, liveStore, drawer, bodyEl, footEl } = createHarness({
    router: { alive: true, status: "working" },
    topics: [{ topic: "AgentsUI", root_id: "r1", latest_at: new Date(t1).toISOString() }],
    entries: [
      { id: "e500", role: "collie", topic: "AgentsUI", text: "收到！已派 pasture-agents-compact 优化", at: new Date(t1).toISOString() },
    ],
    workers: [{ name: "pasture-agents-compact", status: "working", kind: "agy", topic: "AgentsUI" }],
  });

  // 1. User opens drawer -> message 1 (e500) is marked read
  drawer.open("topic", "AgentsUI");
  let pen = liveStore.getModel().allPens.find((p) => p.key === "AgentsUI");
  assert.equal(pen.unreadCount, 0);
  assert.deepEqual(Array.from(pen.unreadEntryIds), []);

  // 2. Enable autoCloseDrawerAfterAction -> user sends message 2 -> drawer auto-closes immediately
  settings.set("autoCloseDrawerAfterAction", true);
  const ta = footEl.querySelector(".reply-textarea");
  const form = footEl.querySelector(".reply-composer");
  ta.value = "增加一个配置：只有任务结束后才发送消息通知，中间过程的消息不通知";
  form.querySelector(".reply-send-btn").dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(drawer.isOpen(), false, "Drawer should auto-close after sending msg 2");

  // 3. SSE delivers user's own message 2 (e501) and bumps topic.latest_at to t2
  liveStore.state.superSnap = {
    ...liveStore.state.superSnap,
    topics: [{ topic: "AgentsUI", root_id: "r1", latest_at: new Date(t2).toISOString() }],
    entries: [
      ...liveStore.state.superSnap.entries,
      { id: "e501", role: "user", topic: "AgentsUI", text: "增加一个配置：只有任务结束后才发送消息通知，中间过程的消息不通知", at: new Date(t2).toISOString() },
    ],
  };
  liveStore.recompute("sse-user-msg-2");

  pen = liveStore.getModel().allPens.find((p) => p.key === "AgentsUI");
  assert.equal(pen.unreadCount, 0, "User's own message 2 MUST NOT cause unreadCount > 0");
  assert.equal(pen.hasUnread, false);
  assert.deepEqual(Array.from(pen.unreadEntryIds), [], "Message 1 (e500) MUST NOT be pushed back into unreadEntryIds");

  // 4. Re-opening drawer must show ZERO '以下为新消息' divider and ZERO unread highlight on message 1
  drawer.open("topic", "AgentsUI");
  assert.equal(bodyEl.querySelectorAll(".unread-divider").length, 0, "Reopening drawer must NOT render '以下为新消息' above already-read msg 1");
  assert.equal(bodyEl.querySelectorAll(".msg-unread-pulse").length, 0, "Already-read msg 1 must NOT get msg-unread-pulse");
  drawer.close();

  // 5. Genuine new Collie reply (e502) arriving AFTER close MUST still be marked unread accurately
  liveStore.state.superSnap = {
    ...liveStore.state.superSnap,
    topics: [{ topic: "AgentsUI", root_id: "r1", latest_at: new Date(t3).toISOString() }],
    entries: [
      ...liveStore.state.superSnap.entries,
      { id: "e502", role: "collie", topic: "AgentsUI", text: "好的，已安排！", at: new Date(t3).toISOString() },
    ],
  };
  liveStore.recompute("sse-collie-msg-3");
  pen = liveStore.getModel().allPens.find((p) => p.key === "AgentsUI");
  assert.equal(pen.unreadCount, 1);
  assert.deepEqual(Array.from(pen.unreadEntryIds), ["e502"]);
});

test("Regression: sending message 2 in open drawer clears stale '以下为新消息' highlight on message 1 & advances cursor with returned entry ID", async () => {
  const t0 = Date.now() - 120_000;
  const t1 = Date.now() - 50_000;
  const t2 = Date.now() - 1_000;

  const { liveStore, drawer, bodyEl, footEl } = createHarness(
    {
      router: { alive: true, status: "idle" },
      topics: [{ topic: "OpenReply", root_id: "rO", latest_at: new Date(t0).toISOString() }],
      entries: [
        { id: "e600", role: "collie", topic: "OpenReply", text: "旧消息", at: new Date(t0).toISOString() },
      ],
      workers: [],
    },
    {
      onWhistleSay: () => ({ ok: true, id: "e602", at: new Date(t2).toISOString() }),
    }
  );

  // Mark e600 read, then let e601 arrive while closed so e601 is genuinely unread on open
  liveStore.markTopicRead("OpenReply", t0, { maxEntryNum: 600, readMs: t0, clampToExplicit: true });
  liveStore.state.superSnap = {
    ...liveStore.state.superSnap,
    topics: [{ topic: "OpenReply", root_id: "rO", latest_at: new Date(t1).toISOString() }],
    entries: [
      ...liveStore.state.superSnap.entries,
      { id: "e601", role: "collie", topic: "OpenReply", text: "新消息1", at: new Date(t1).toISOString() },
    ],
  };
  liveStore.recompute("sse-msg1");

  // Open drawer -> e601 initially shows '以下为新消息' + msg-unread-pulse
  drawer.open("topic", "OpenReply");
  assert.equal(bodyEl.querySelectorAll(".unread-divider").length, 1);
  assert.equal(bodyEl.querySelectorAll(".msg-unread-pulse").length, 1);

  // User sends message 2 while drawer stays open -> stale unread highlight on msg 1 MUST clear immediately
  const ta = footEl.querySelector(".reply-textarea");
  const form = footEl.querySelector(".reply-composer");
  ta.value = "我来回复消息2";
  form.querySelector(".reply-send-btn").dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(bodyEl.querySelectorAll(".unread-divider").length, 0, "Sending msg 2 must clear stale '以下为新消息' divider");
  assert.equal(bodyEl.querySelectorAll(".msg-unread-pulse").length, 0, "Sending msg 2 must clear msg-unread-pulse on msg 1");

  // SSE delivers e602 (user's own msg 2) -> feed updates without re-inserting divider on msg 1
  liveStore.state.superSnap = {
    ...liveStore.state.superSnap,
    topics: [{ topic: "OpenReply", root_id: "rO", latest_at: new Date(t2).toISOString() }],
    entries: [
      ...liveStore.state.superSnap.entries,
      { id: "e602", role: "user", topic: "OpenReply", text: "我来回复消息2", at: new Date(t2).toISOString() },
    ],
  };
  liveStore.recompute("sse-msg2");

  assert.equal(bodyEl.querySelectorAll(".unread-divider").length, 0);
  const pen = liveStore.getModel().allPens.find((p) => p.key === "OpenReply");
  assert.equal(pen.unreadCount, 0);
  assert.deepEqual(Array.from(pen.unreadEntryIds), []);
  drawer.close();
});

test("Regression: pure computePastureModel never flags already-read msg 1 on timestamp-only cursor or unreadFinishedTopics", () => {
  const now = Date.now();
  const { StoreMod } = createHarness({ router: { alive: true, status: "idle" }, topics: [], entries: [], workers: [] });

  // Case 1: effectiveReadNum === 0 (only timestamp readAt exists), user sends msg 2 newer than readAt
  const m1 = StoreMod.computePastureModel({
    superSnap: {
      router: { alive: true, status: "idle" },
      topics: [{ topic: "TsOnly", root_id: "rT", latest_at: new Date(now).toISOString() }],
      entries: [
        { id: "e10", role: "collie", topic: "TsOnly", text: "已读消息1", at: new Date(now - 30_000).toISOString() },
        { id: "e11", role: "user", topic: "TsOnly", text: "用户新发消息2", at: new Date(now).toISOString() },
      ],
      workers: [],
    },
    lastReadAt: { TsOnly: now - 10_000 },
    lastReadEntryId: {},
    initialBaselineMs: now - 60_000,
    nowMs: now,
  });
  const penTs = m1.allPens.find((p) => p.key === "TsOnly");
  assert.equal(penTs.unreadCount, 0);
  assert.deepEqual(Array.from(penTs.unreadEntryIds), []);

  // Case 2: unreadFinishedTopics set with NO newer non-user entry -> badge stays 1, but already-read msg 1 is NOT blamed in unreadEntryIds
  const m2 = StoreMod.computePastureModel({
    superSnap: {
      router: { alive: true, status: "idle" },
      topics: [{ topic: "FinOnly", root_id: "rFin", latest_at: new Date(now - 30_000).toISOString() }],
      entries: [
        { id: "e20", role: "collie", topic: "FinOnly", text: "早已读的消息", at: new Date(now - 30_000).toISOString() },
      ],
      workers: [],
    },
    lastReadAt: { FinOnly: now - 20_000 },
    lastReadEntryId: { FinOnly: 20 },
    unreadFinishedTopics: new Set(["FinOnly"]),
    initialBaselineMs: now - 60_000,
    nowMs: now,
  });
  const penFin = m2.allPens.find((p) => p.key === "FinOnly");
  assert.equal(penFin.unreadCount, 1);
  assert.deepEqual(Array.from(penFin.unreadEntryIds), [], "Already-read e20 must NOT be highlighted as '以下为新消息'");
});

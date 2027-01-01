import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

const Store = require(path.join(ROOT, "static/store.js"));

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
    _textContent: "",
    get textContent() {
      if (this.children.length) return this.children.map((c) => c.textContent || "").join("");
      return this._textContent;
    },
    set textContent(v) {
      this._textContent = String(v ?? "");
      this.children.length = 0;
    },
    value: "",
    type: "",
    title: "",
    disabled: false,
    hidden: false,
    rows: 1,
    isContentEditable: false,
    dataset: {},
    style: {},
    children: [],
    parentNode: null,
    get parentElement() { return this.parentNode; },
    ownerDocument: docRef || null,
    _scrollTop: 0,
    _clientHeight: 320,
    get scrollTop() { return this._scrollTop; },
    set scrollTop(v) { this._scrollTop = Number(v) || 0; },
    get clientHeight() { return this._clientHeight; },
    set clientHeight(v) { this._clientHeight = Number(v) || 0; },
    get scrollHeight() { return 480; },
    get offsetWidth() { return 410; },
    get offsetHeight() { return 360; },
    classList: {
      add(...cls) { for (const c of cls) if (c) classSet.add(c); el._className = Array.from(classSet).join(" "); },
      remove(...cls) { for (const c of cls) classSet.delete(c); el._className = Array.from(classSet).join(" "); },
      toggle(c, force) {
        const on = force === undefined ? !classSet.has(c) : Boolean(force);
        if (on) classSet.add(c); else classSet.delete(c);
        el._className = Array.from(classSet).join(" ");
        return on;
      },
      contains(c) { return classSet.has(c) || String(el._className || "").split(/\s+/).includes(c); },
    },
    setAttribute(k, v) {
      if (k === "id") this.id = String(v);
      attrs.set(k, String(v));
    },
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
      const eObj = typeof ev === "string" ? { type: ev } : ev;
      if (!eObj.target) eObj.target = this;
      if (typeof eObj.preventDefault !== "function") eObj.preventDefault = () => { eObj.defaultPrevented = true; };
      if (typeof eObj.stopPropagation !== "function") eObj.stopPropagation = () => { eObj.propagationStopped = true; };
      const list = listeners.get(eObj.type) || [];
      for (const fn of list.slice()) fn(eObj);
    },
    click(opts) {
      this.dispatchEvent({ type: "click", target: this, isTrusted: true, ...(opts || {}) });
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
    focus() {
      if (this.ownerDocument) this.ownerDocument.activeElement = this;
    },
    blur() {
      if (this.ownerDocument && this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
    },
    select() {},
    scrollIntoView() {},
    getBoundingClientRect() { return { left: 0, top: 0, width: 1280, height: 720, right: 1280, bottom: 720 }; },
    contains(target) {
      if (target === this) return true;
      for (const ch of this.children) {
        if (ch && typeof ch.contains === "function" && ch.contains(target)) return true;
      }
      return false;
    },
    matches(sel) {
      const s = String(sel || "").trim();
      if (!s) return false;
      if (s.includes(",")) return s.split(",").some((part) => this.matches(part));
      const attrM = s.match(/\[([^\]=]+)(?:=([^\]]+))?\]/);
      if (attrM) {
        const key = attrM[1];
        const want = attrM[2] ? attrM[2].replace(/^['"]|['"]$/g, "") : null;
        if (key.startsWith("data-")) {
          const camel = key.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          const got = this.dataset ? this.dataset[camel] : undefined;
          if (got === undefined) return false;
          if (want !== null && String(got) !== want) return false;
        }
      }
      const clsMatches = s.match(/\.([a-zA-Z0-9_-]+)/g) || [];
      for (const cm of clsMatches) {
        if (!this.classList.contains(cm.slice(1))) return false;
      }
      return clsMatches.length > 0 || Boolean(attrM);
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
      const walk = (node) => {
        for (const ch of (node.children || [])) {
          if (ch.nodeType === 1 && ch.matches && ch.matches(sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
  };
  return el;
}

function makeFakeDocument() {
  const doc = {
    activeElement: null,
    hidden: false,
    body: null,
    createElement(tag) { return makeFakeElement(tag, doc); },
    createElementNS(_ns, tag) { return makeFakeElement(tag, doc); },
    createTextNode(txt) { return { nodeType: 3, textContent: String(txt ?? ""), children: [], parentNode: null }; },
    createDocumentFragment() {
      const frag = makeFakeElement("#frag", doc);
      frag._isFrag = true;
      return frag;
    },
    getElementById() { return null; },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.body = makeFakeElement("body", doc);
  return doc;
}

function makeBaseSuperSnap(nowMs) {
  const iso = (offsetMin) => new Date(nowMs - offsetMin * 60_000).toISOString();
  return {
    pinned_topics: [],
    topics: [
      { topic: "青青草原", title: "青青草原", latest_at: iso(10), preview: "牧场功能优化" },
      { topic: "老话题Noise", title: "老话题Noise", latest_at: iso(5), preview: "无关旧话题" },
    ],
    entries: [
      { id: "e10", role: "user", topic: "青青草原", at: iso(10), text: "牧场功能优化" },
      { id: "e11", role: "collie", topic: "老话题Noise", at: iso(5), text: "无关旧话题" },
    ],
    pending: [],
    workers: [],
    waiting_timers: [],
    router: { alive: true, status: "idle", kind: "claude", context: 15 },
  };
}

function createAutoJumpHarness({ storage, store, actions, onFlyToTopic, settings }) {
  const doc = makeFakeDocument();
  const sandbox = vm.createContext({
    window: null,
    document: doc,
    localStorage: storage,
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame: () => {},
    setTimeout,
    clearTimeout,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Set,
    Map,
    RegExp,
    JSON,
    URL: { createObjectURL: () => "blob:autojump-test", revokeObjectURL: () => {} },
    console,
    ColliePastureStore: Store,
    ColliePastureMarkdown: { renderMarkdownInto: (el, txt) => { el.textContent = String(txt || ""); } },
  });
  sandbox.window = sandbox;
  sandbox.addEventListener = () => {};
  sandbox.removeEventListener = () => {};
  sandbox.innerWidth = 1280;
  sandbox.innerHeight = 720;
  sandbox.getComputedStyle = () => ({ getPropertyValue: () => "" });
  vm.runInContext(fs.readFileSync(path.join(ROOT, "static/drawer.js"), "utf8"), sandbox, { filename: "static/drawer.js" });

  const root = doc.createElement("div");
  const headEl = doc.createElement("div");
  const arrowEl = doc.createElement("div");
  const titleEl = doc.createElement("h2");
  const subEl = doc.createElement("div");
  const extraEl = doc.createElement("span");
  const agentsEl = doc.createElement("div");
  const bodyEl = doc.createElement("div");
  const footEl = doc.createElement("div");
  const widenBtn = doc.createElement("button");
  const closeBtn = doc.createElement("button");
  root.append(arrowEl, headEl, agentsEl, bodyEl, footEl);
  headEl.append(titleEl, subEl, extraEl, widenBtn, closeBtn);
  doc.body.append(root);

  const toasts = [];
  const flyCalls = [];
  const drawer = sandbox.ColliePastureDrawer.createDrawer({
    root,
    headEl,
    arrowEl,
    titleEl,
    subEl,
    extraEl,
    agentsEl,
    bodyEl,
    footEl,
    widenBtn,
    closeBtn,
    storage,
    store,
    actions: {
      getTopicView: async () => null,
      ...(actions || {}),
    },
    settings,
    toast: (m) => toasts.push(m),
    onFlyToTopic: onFlyToTopic
      ? (topicKey) => { flyCalls.push(topicKey); onFlyToTopic(topicKey, drawer); }
      : undefined,
  });

  // Wire store -> drawer.refreshIfOpen() just like static/app.js
  store.subscribe(() => {
    drawer.refreshIfOpen();
  });

  const viewOf = () => {
    const v = drawer.getCurrentView();
    return v ? { type: v.type, id: v.id, tab: v.tab } : null;
  };

  return { doc, drawer, viewOf, root, bodyEl, titleEl, toasts, flyCalls };
}

test("1. Normal mode: whistle unnamed send auto-jumps to newly classified topic (even while empty textarea stays focused)", async () => {
  let fakeNow = Date.UTC(2026, 11, 23, 10, 0, 0);
  const storage = createMemoryStorage();
  const store = Store.createLiveStore({ storage, zenMode: false, now: () => fakeNow });
  const baseSnap = makeBaseSuperSnap(fakeNow);
  store.state.superSnap = baseSnap;
  store.recompute("init");

  const markReadCalls = [];
  const origMarkTopicRead = store.markTopicRead;
  store.markTopicRead = (k, ...rest) => {
    markReadCalls.push(k);
    return origMarkTopicRead(k, ...rest);
  };

  const actions = {
    newClientMsgId: () => "cid_normal_new_1",
    whistleSay: async (_ev, payload) => ({
      entry: {
        id: "e_201",
        root_id: "e_201",
        client_msg_id: payload.clientMsgId,
        topic: "",
        role: "user",
        text: payload.text,
        at: new Date(fakeNow).toISOString(),
      },
    }),
  };

  const { doc, drawer, viewOf, bodyEl, flyCalls } = createAutoJumpHarness({
    storage,
    store,
    actions,
    onFlyToTopic: (topicKey, drw) => drw.open("topic", topicKey),
  });

  drawer.open("whistle", "", { tab: "say" });
  const form = bodyEl.querySelector(".whistle-composer");
  const ta = bodyEl.querySelector(".whistle-textarea");
  const statusMsg = bodyEl.querySelector(".whistle-status-msg");
  assert.ok(form && ta && statusMsg);

  ta.value = "帮我排查一下数据库慢查询";
  ta.dispatchEvent({ type: "input" });
  form.querySelector(".whistle-send-btn").dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 0));

  // Verify post-submit state: textarea cleared & focused, status message mentions auto-jump, tracker active
  assert.equal(ta.value, "");
  assert.equal(doc.activeElement, ta, "Empty textarea stays focused after submit");
  assert.ok(statusMsg.textContent.includes("归类完成后将自动跳转至对应话题"), `Unexpected status copy: ${statusMsg.textContent}`);
  assert.ok(store.getPendingWhistleAutoJump(), "pendingWhistleAutoJump must be active in Normal mode");
  assert.deepEqual(viewOf(), { type: "whistle", id: "", tab: "say" });

  // Tick 1: Unrelated old topic gets updated while our entry still has topic: "" -> MUST NOT false-jump
  fakeNow += 2000;
  store.state.superSnap = {
    ...baseSnap,
    entries: [
      ...baseSnap.entries,
      { id: "e_noise", role: "collie", topic: "老话题Noise", text: "旧话题更新", at: new Date(fakeNow).toISOString() },
      { id: "e_201", root_id: "e_201", client_msg_id: "cid_normal_new_1", role: "user", topic: "", text: "帮我排查一下数据库慢查询", at: new Date(fakeNow - 2000).toISOString() },
    ],
  };
  store.recompute("superSnap");
  assert.deepEqual(viewOf(), { type: "whistle", id: "", tab: "say" }, "Must not jump before Router finishes classifying");
  assert.equal(flyCalls.length, 0);

  // Tick 2: Router classifies entry into brand-new topic "数据库慢查询排查" -> auto-jumps immediately!
  fakeNow += 3000;
  store.state.superSnap = {
    ...baseSnap,
    topics: [
      ...baseSnap.topics,
      { topic: "数据库慢查询排查", root_id: "e_201", latest_at: new Date(fakeNow).toISOString(), router_busy: true },
    ],
    entries: [
      ...baseSnap.entries,
      { id: "e_201", root_id: "e_201", client_msg_id: "cid_normal_new_1", role: "user", topic: "数据库慢查询排查", text: "帮我排查一下数据库慢查询", at: new Date(fakeNow - 5000).toISOString() },
    ],
  };
  store.recompute("superSnap");

  assert.deepEqual(flyCalls, ["数据库慢查询排查"], "Should invoke onFlyToTopic with classified topic key");
  assert.deepEqual(viewOf(), { type: "topic", id: "数据库慢查询排查", tab: "" }, "Drawer must switch to classified topic");
  assert.equal(store.getPendingWhistleAutoJump(), null, "Tracker must be consumed after jump");
  assert.ok(markReadCalls.includes("数据库慢查询排查"), "Opening topic via auto-jump must trigger read cursor");
  assert.equal(store.isZenTopic("数据库慢查询排查"), false, "Normal mode must NOT enroll into Zen");
});

test("2. Normal mode: whistle unnamed send routed to EXISTING topic (clientMsgId & updated-preview fallback) auto-jumps", async () => {
  let fakeNow = Date.UTC(2026, 11, 23, 10, 30, 0);
  const storage = createMemoryStorage();
  const store = Store.createLiveStore({ storage, zenMode: false, now: () => fakeNow });
  const baseSnap = makeBaseSuperSnap(fakeNow);
  store.state.superSnap = baseSnap;
  store.recompute("init");

  // Case A: Router assigns existing topic "青青草原" on entry matched by client_msg_id
  let seq = 1;
  const actions = {
    newClientMsgId: () => `cid_existing_${seq++}`,
    whistleSay: async () => ({ ok: true }),
  };

  const { drawer, viewOf, bodyEl } = createAutoJumpHarness({ storage, store, actions });
  drawer.open("whistle", "", { tab: "say" });
  let form = bodyEl.querySelector(".whistle-composer");
  let ta = bodyEl.querySelector(".whistle-textarea");
  ta.value = "给牧场加一个自动跳转能力";
  form.querySelector(".whistle-send-btn").dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 0));

  fakeNow += 2000;
  store.state.superSnap = {
    ...baseSnap,
    topics: [
      { topic: "青青草原", title: "青青草原", latest_at: new Date(fakeNow).toISOString(), preview: "给牧场加一个自动跳转能力" },
      baseSnap.topics[1],
    ],
    entries: [
      ...baseSnap.entries,
      { id: "e_301", root_id: "e10", client_msg_id: "cid_existing_1", role: "user", topic: "青青草原", text: "给牧场加一个自动跳转能力", at: new Date(fakeNow).toISOString() },
    ],
  };
  store.recompute("superSnap");
  assert.deepEqual(viewOf(), { type: "topic", id: "青青草原", tab: "" }, "Must auto-jump to existing topic matched by client_msg_id");

  // Case B: Backend updates existing topic preview & timestamp without echoing entry in superSnap.entries
  fakeNow += 5000;
  drawer.open("whistle", "", { tab: "say" });
  form = bodyEl.querySelector(".whistle-composer");
  ta = bodyEl.querySelector(".whistle-textarea");
  ta.value = "继续微调草原羊群动画细节";
  form.querySelector(".whistle-send-btn").dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 0));

  fakeNow += 2000;
  store.state.superSnap = {
    ...store.state.superSnap,
    topics: [
      { topic: "青青草原", title: "青青草原", latest_at: new Date(fakeNow).toISOString(), preview: "继续微调草原羊群动画细节" },
      baseSnap.topics[1],
    ],
  };
  store.recompute("superSnap");
  assert.deepEqual(viewOf(), { type: "topic", id: "青青草原", tab: "" }, "Must auto-jump via updated existing topic preview fallback");
});

test("3. Zen mode: whistle unnamed send auto-enrolls into Zen AND auto-jumps without exiting Zen", async () => {
  let fakeNow = Date.UTC(2026, 11, 23, 11, 0, 0);
  const storage = createMemoryStorage();
  const store = Store.createLiveStore({ storage, zenMode: true, now: () => fakeNow });
  const baseSnap = makeBaseSuperSnap(fakeNow);
  store.state.superSnap = baseSnap;
  store.recompute("init");

  const actions = {
    newClientMsgId: () => "cid_zen_jump_1",
    whistleSay: async (_ev, payload) => ({
      entry: {
        id: "e_zen_401",
        root_id: "e_zen_401",
        client_msg_id: payload.clientMsgId,
        topic: "",
        role: "user",
        text: payload.text,
        at: new Date(fakeNow).toISOString(),
      },
    }),
  };

  let exitedZen = false;
  const { drawer, viewOf, bodyEl, flyCalls } = createAutoJumpHarness({
    storage,
    store,
    actions,
    onFlyToTopic: (topicKey, drw) => {
      // Mirrors app.js onFlyToTopic: only exits Zen if topic is NOT enrolled in Zen
      if (store.getZenMode() && !store.isZenTopic(topicKey)) {
        exitedZen = true;
        store.setZenMode(false);
      }
      drw.open("topic", topicKey);
    },
  });

  drawer.open("whistle", "", { tab: "say" });
  const form = bodyEl.querySelector(".whistle-composer");
  const ta = bodyEl.querySelector(".whistle-textarea");
  const statusMsg = bodyEl.querySelector(".whistle-status-msg");
  ta.value = "帮我分析一下 Zen 模式下的内存占用";
  form.querySelector(".whistle-send-btn").dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 0));

  assert.ok(statusMsg.textContent.includes("Zen") && statusMsg.textContent.includes("自动跳转至对应话题"));
  assert.equal(store.getPendingZenAutoEnrolls().length, 1);
  assert.ok(store.getPendingWhistleAutoJump());

  // Router classifies into "Zen内存分析"
  fakeNow += 3000;
  store.state.superSnap = {
    ...baseSnap,
    topics: [
      ...baseSnap.topics,
      { topic: "Zen内存分析", root_id: "e_zen_401", latest_at: new Date(fakeNow).toISOString(), router_busy: true },
    ],
    entries: [
      ...baseSnap.entries,
      { id: "e_zen_401", root_id: "e_zen_401", client_msg_id: "cid_zen_jump_1", role: "user", topic: "Zen内存分析", text: "帮我分析一下 Zen 模式下的内存占用", at: new Date(fakeNow - 3000).toISOString() },
    ],
  };
  store.recompute("superSnap");

  assert.equal(store.isZenTopic("Zen内存分析"), true, "Classified topic must auto-enroll into Zen");
  assert.ok(store.getModel().zenSummary.visibleMeadowTopics.some((t) => t.key === "Zen内存分析"), "Topic must be visible in Zen meadow");
  assert.equal(exitedZen, false, "Auto-jump in Zen mode must stay in Zen mode");
  assert.equal(store.getZenMode(), true);
  assert.deepEqual(flyCalls, ["Zen内存分析"]);
  assert.deepEqual(viewOf(), { type: "topic", id: "Zen内存分析", tab: "" });
});

test("4. Anti-interruption guard: closing whistle drawer (after submit OR mid-flight) cancels auto-jump", async () => {
  let fakeNow = Date.UTC(2026, 11, 23, 12, 0, 0);
  const storage = createMemoryStorage();
  const store = Store.createLiveStore({ storage, zenMode: false, now: () => fakeNow });
  const baseSnap = makeBaseSuperSnap(fakeNow);
  store.state.superSnap = baseSnap;
  store.recompute("init");

  // Part A: Close drawer after submit resolves
  let resolveInFlight = null;
  let callIdx = 0;
  const actions = {
    newClientMsgId: () => `cid_close_${++callIdx}`,
    whistleSay: async (_ev, payload) => {
      if (callIdx === 1) {
        return { entry: { id: "e_close_1", root_id: "e_close_1", client_msg_id: payload.clientMsgId, topic: "" } };
      }
      return new Promise((resolve) => {
        resolveInFlight = () => resolve({
          entry: { id: "e_close_2", root_id: "e_close_2", client_msg_id: payload.clientMsgId, topic: "" },
        });
      });
    },
  };

  const { drawer, viewOf, bodyEl } = createAutoJumpHarness({ storage, store, actions });
  drawer.open("whistle", "", { tab: "say" });
  let form = bodyEl.querySelector(".whistle-composer");
  let ta = bodyEl.querySelector(".whistle-textarea");
  ta.value = "提交后马上关闭弹窗";
  form.querySelector(".whistle-send-btn").dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 0));

  assert.ok(store.getPendingWhistleAutoJump());
  drawer.close();
  assert.equal(store.getPendingWhistleAutoJump(), null, "Closing whistle must immediately cancel pending auto-jump");

  fakeNow += 2000;
  store.state.superSnap = {
    ...baseSnap,
    topics: [...baseSnap.topics, { topic: "关窗后归类话题", root_id: "e_close_1", latest_at: new Date(fakeNow).toISOString() }],
  };
  store.recompute("superSnap");
  assert.equal(drawer.isOpen(), false, "Closed drawer must NEVER reopen/jump after classification");

  // Part B: Close drawer WHILE whistleSay POST is still in-flight
  drawer.open("whistle", "", { tab: "say" });
  form = bodyEl.querySelector(".whistle-composer");
  ta = bodyEl.querySelector(".whistle-textarea");
  ta.value = "请求未返回前就关闭弹窗";
  form.querySelector(".whistle-send-btn").dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
  drawer.close();
  resolveInFlight();
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(store.getPendingWhistleAutoJump(), null, "Must NOT register auto-jump if drawer closed mid-flight");
  fakeNow += 2000;
  store.state.superSnap = {
    ...store.state.superSnap,
    topics: [...store.state.superSnap.topics, { topic: "中途关窗话题", root_id: "e_close_2", latest_at: new Date(fakeNow).toISOString() }],
  };
  store.recompute("superSnap");
  assert.equal(drawer.isOpen(), false, "Mid-flight closed drawer must never auto-jump");
});

test("5. Anti-interruption guard: re-typing, attaching image, switching tab, or sending next message cancels old auto-jump", async () => {
  let fakeNow = Date.UTC(2026, 11, 23, 13, 0, 0);
  const storage = createMemoryStorage();
  const store = Store.createLiveStore({ storage, zenMode: false, now: () => fakeNow });
  const baseSnap = makeBaseSuperSnap(fakeNow);
  store.state.superSnap = baseSnap;
  store.recompute("init");

  let seq = 0;
  const actions = {
    newClientMsgId: () => `cid_guard_${++seq}`,
    whistleSay: async (_ev, payload) => ({
      entry: { id: `e_guard_${seq}`, root_id: `e_guard_${seq}`, client_msg_id: payload.clientMsgId, topic: "" },
    }),
    uploadFile: async (_file, name) => ({ path: `/tmp/${name}`, name }),
  };

  const { drawer, viewOf, bodyEl } = createAutoJumpHarness({ storage, store, actions });

  // A. Re-typing cancels immediately (even if user later clears the box!)
  drawer.open("whistle", "", { tab: "say" });
  let form = bodyEl.querySelector(".whistle-composer");
  let ta = bodyEl.querySelector(".whistle-textarea");
  ta.value = "第一条消息";
  form.querySelector(".whistle-send-btn").dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(store.getPendingWhistleAutoJump());

  ta.value = "我又开始打下一句";
  ta.dispatchEvent({ type: "input" });
  assert.equal(store.getPendingWhistleAutoJump(), null, "Typing in textarea must immediately cancel pending auto-jump");

  // Even if user backspaces back to empty, old tracker stays cancelled
  ta.value = "";
  ta.dispatchEvent({ type: "input" });
  fakeNow += 2000;
  store.state.superSnap = {
    ...baseSnap,
    topics: [...baseSnap.topics, { topic: "被重输入取消的话题", root_id: "e_guard_1", latest_at: new Date(fakeNow).toISOString() }],
  };
  store.recompute("superSnap");
  assert.deepEqual(viewOf(), { type: "whistle", id: "", tab: "say" }, "Must not jump after user started typing");

  // B. Pasting a new image cancels immediately
  ta.value = "第二条消息";
  form.querySelector(".whistle-send-btn").dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(store.getPendingWhistleAutoJump());

  ta.dispatchEvent({
    type: "paste",
    clipboardData: {
      items: [{ kind: "file", type: "image/png", getAsFile: () => ({ name: "next.png", type: "image/png" }) }],
    },
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(store.getPendingWhistleAutoJump(), null, "Attaching a new image must cancel pending auto-jump");

  // C. Switching view (say -> explicit spawn drawer) cancels immediately
  drawer.open("whistle", "", { tab: "say" });
  form = bodyEl.querySelector(".whistle-composer");
  ta = bodyEl.querySelector(".whistle-textarea");
  ta.value = "第三条消息";
  form.querySelector(".whistle-send-btn").dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(store.getPendingWhistleAutoJump());

  assert.equal(bodyEl.querySelectorAll(".tab-btn").length, 0, "Whistle say view must not render mode tabs");
  drawer.open("whistle", "", { tab: "spawn" });
  assert.equal(store.getPendingWhistleAutoJump(), null, "Switching away to spawn view must immediately cancel pending auto-jump");

  // D. Sending a next message replaces old tracker so old classification never hijacks
  drawer.open("whistle", "", { tab: "say" });
  form = bodyEl.querySelector(".whistle-composer");
  ta = bodyEl.querySelector(".whistle-textarea");
  ta.value = "第四条旧消息";
  form.querySelector(".whistle-send-btn").dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 0));
  const id4 = store.getPendingWhistleAutoJump().id;

  ta.value = "第五条新消息";
  form.querySelector(".whistle-send-btn").dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 0));
  const id5 = store.getPendingWhistleAutoJump().id;
  assert.notEqual(id4, id5, "Submitting next message must replace old tracker");

  // Old message #4 finishes classifying first -> MUST NOT jump!
  fakeNow += 1500;
  store.state.superSnap = {
    ...store.state.superSnap,
    topics: [...store.state.superSnap.topics, { topic: "旧消息四话题", root_id: "e_guard_4", latest_at: new Date(fakeNow).toISOString() }],
  };
  store.recompute("superSnap");
  assert.deepEqual(viewOf(), { type: "whistle", id: "", tab: "say" }, "Replaced old message must never hijack jump");

  // New message #5 finishes classifying -> jumps to #5!
  fakeNow += 1500;
  store.state.superSnap = {
    ...store.state.superSnap,
    topics: [...store.state.superSnap.topics, { topic: "新消息五话题", root_id: "e_guard_5", latest_at: new Date(fakeNow).toISOString() }],
  };
  store.recompute("superSnap");
  assert.deepEqual(viewOf(), { type: "topic", id: "新消息五话题", tab: "" }, "Latest message classification must jump");
});

test("6. Timeout guard: pendingWhistleAutoJump expires cleanly after TTL window (120s) and never jumps late", async () => {
  let fakeNow = Date.UTC(2026, 11, 23, 14, 0, 0);
  const storage = createMemoryStorage();
  const store = Store.createLiveStore({ storage, zenMode: false, now: () => fakeNow });
  const baseSnap = makeBaseSuperSnap(fakeNow);
  store.state.superSnap = baseSnap;
  store.recompute("init");

  assert.ok(
    Store.WHISTLE_AUTO_JUMP_TTL_MS >= 90_000 && Store.WHISTLE_AUTO_JUMP_TTL_MS <= 120_000,
    `TTL should be within 90-120s, got ${Store.WHISTLE_AUTO_JUMP_TTL_MS}`
  );

  const actions = {
    newClientMsgId: () => "cid_timeout_1",
    whistleSay: async (_ev, payload) => ({
      entry: { id: "e_timeout_1", root_id: "e_timeout_1", client_msg_id: payload.clientMsgId, topic: "" },
    }),
  };

  const { drawer, viewOf, bodyEl } = createAutoJumpHarness({ storage, store, actions });
  drawer.open("whistle", "", { tab: "say" });
  const form = bodyEl.querySelector(".whistle-composer");
  const ta = bodyEl.querySelector(".whistle-textarea");
  ta.value = "超时测试消息";
  form.querySelector(".whistle-send-btn").dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(store.getPendingWhistleAutoJump());

  // Advance clock past TTL window (120s + 1s)
  fakeNow += Store.WHISTLE_AUTO_JUMP_TTL_MS + 1000;
  assert.equal(store.getPendingWhistleAutoJump(), null, "Expired tracker must return null");

  // Router finally classifies late -> MUST NOT jump!
  store.state.superSnap = {
    ...baseSnap,
    topics: [...baseSnap.topics, { topic: "迟到归类话题", root_id: "e_timeout_1", latest_at: new Date(fakeNow).toISOString() }],
  };
  store.recompute("superSnap");
  assert.deepEqual(viewOf(), { type: "whistle", id: "", tab: "say" }, "Late classification after TTL must never jump");
});

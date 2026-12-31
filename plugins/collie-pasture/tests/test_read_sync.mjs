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
    isConnected: true,
    _scrollTop: 0,
    _clientHeight: 320,
    get scrollTop() { return this._scrollTop; },
    set scrollTop(v) { this._scrollTop = Number(v) || 0; },
    get clientHeight() { return this._clientHeight; },
    set clientHeight(v) { this._clientHeight = Number(v) || 0; },
    get scrollHeight() { return 240; },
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

function createSandbox(fetchImpl) {
  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
    removeItem: (k) => { mem.delete(k); },
  };
  const fakeDocument = {
    hidden: false,
    activeElement: null,
    body: makeFakeElement("body"),
    createElement: (tag) => makeFakeElement(tag),
    createElementNS: (_ns, tag) => makeFakeElement(tag),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t || ""), parentNode: null }),
    createDocumentFragment: () => ({ _isFrag: true, children: [], appendChild(c) { this.children.push(c); return c; } }),
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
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
    AbortSignal: globalThis.AbortSignal,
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
    fetch: fetchImpl,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  loadScript("static/markdown.js", sandbox);
  loadScript("static/sprites.js", sandbox);
  loadScript("static/settings.js", sandbox);
  loadScript("static/actions.js", sandbox);
  loadScript("static/store.js", sandbox);
  loadScript("static/drawer.js", sandbox);
  return { sandbox, fakeStorage, mem };
}

test("cleanTopicReadKey & buildTopicReadKeys match Collie Hub canonical normalization", () => {
  const { sandbox } = createSandbox(async () => ({ ok: true, status: 200, headers: new Map([["content-type", "application/json"]]), json: async () => ({}) }));
  const Actions = sandbox.ColliePastureActions;
  const Store = sandbox.ColliePastureStore;

  const cases = [
    ["AwemeASR方言优化", "awemeasr方言优化"],
    ["  topic:  t:  Collie  蜂群\t协作 \n ", "collie 蜂群 协作"],
    ["e16847", "e16847"],
    ["r:e16847", ""],
    ["root:e16847", ""],
    ["task:abc", ""],
    ["worker:w1", ""],
    ["__free__", ""],
    ["hello\u0007world\u001f!", "helloworld!"],
    ["a".repeat(80), "a".repeat(64)],
  ];
  for (const [input, expected] of cases) {
    assert.equal(Actions.cleanTopicReadKey(input), expected, `Actions.cleanTopicReadKey(${JSON.stringify(input)})`);
    assert.equal(Store.cleanTopicReadKey(input), expected, `Store.cleanTopicReadKey(${JSON.stringify(input)})`);
  }

  assert.deepEqual(
    Array.from(Actions.buildTopicReadKeys(["topic: AwemeASR方言优化", "awemeasr方言优化", "e16847", "root:e16847", "__free__"])),
    ["awemeasr方言优化", "e16847"]
  );
});

test("actions.markTopicRead: monotonic debounce, coalescing, exact Hub payload & silent offline degradation", async () => {
  const calls = [];
  let shouldFail = false;
  const fakeFetch = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ url, method: init?.method, credentials: init?.credentials, body });
    if (shouldFail) {
      throw new Error("network offline");
    }
    return {
      ok: true,
      status: 200,
      headers: { get: (h) => (String(h).toLowerCase() === "content-type" ? "application/json" : "") },
      json: async () => ({
        ok: true,
        last_read_entry_id: "e17262",
        topic_read_floor: "e14427",
        topic_read_cursors: { [body.topic_keys[0]]: body.entry_id },
      }),
    };
  };

  const { sandbox } = createSandbox(fakeFetch);
  const Actions = sandbox.ColliePastureActions;
  Actions.resetReadSyncState();

  // 1. Rapid burst on same topic coalesces into a single POST with highest entry_id & merged keys
  const p1 = Actions.markTopicRead("e17001", ["AwemeASR方言优化"], { debounceMs: 40 });
  const p2 = Actions.markTopicRead("e17004", ["AwemeASR方言优化", "e16800"], { debounceMs: 40 });
  const p3 = Actions.markTopicRead("e17002", ["AwemeASR方言优化"], { debounceMs: 40 });
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

  assert.equal(calls.length, 1, "Rapid calls on same topic must coalesce into 1 debounced POST");
  assert.equal(calls[0].url, "../../api/chat/read");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].credentials, "same-origin");
  assert.deepEqual(calls[0].body, {
    entry_id: "e17004",
    topic_keys: ["awemeasr方言优化", "e16800"],
  });
  assert.equal(calls[0].body.advance_global, undefined, "Single-topic read must NOT push global watermark");
  assert.equal(r1.ok, true);
  assert.equal(r2.entry_id, "e17004");
  assert.equal(r3.entry_id, "e17004");

  // 2. Monotonic guard: same or lower entry_id for same topic is skipped with zero network calls
  const rDup = await Actions.markTopicRead("e17004", ["AwemeASR方言优化", "e16800"], { immediate: true });
  const rLower = await Actions.markTopicRead("e16999", ["AwemeASR方言优化"], { immediate: true });
  assert.equal(calls.length, 1);
  assert.equal(rDup.skipped, true);
  assert.equal(rLower.skipped, true);

  // 3. Server cursor known via SSE prevents redundant POST
  Actions.syncKnownReadCursors({
    topic_read_floor: "e16500",
    topic_read_cursors: { "collie蜂群协作": "e16900" },
  });
  const rFloorCovered = await Actions.markTopicRead("e16400", ["1on1纪要Todo"], { immediate: true });
  const rCursorCovered = await Actions.markTopicRead("e16900", ["Collie蜂群协作"], { immediate: true });
  assert.equal(calls.length, 1);
  assert.equal(rFloorCovered.skipped, true);
  assert.equal(rCursorCovered.skipped, true);

  // 4. Offline error degrades silently (never rejects) AND allows retry once back online
  shouldFail = true;
  const rOffline = await Actions.markTopicRead("e17050", ["Collie蜂群协作"], { immediate: true });
  assert.equal(rOffline.ok, false);
  assert.equal(rOffline.degraded, true);
  assert.equal(calls.length, 2);

  shouldFail = false;
  const rRetry = await Actions.markTopicRead("e17050", ["Collie蜂群协作"], { immediate: true });
  assert.equal(rRetry.ok, true);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].body, { entry_id: "e17050", topic_keys: ["collie蜂群协作"] });

  // 5. Legacy topic-first signature also works seamlessly
  const rLegacy = await Actions.markTopicRead("Q4上线省卡统计", {
    maxEntryNum: 17088,
    rootId: "e15800",
    immediate: true,
  });
  assert.equal(rLegacy.ok, true);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[3].body, { entry_id: "e17088", topic_keys: ["q4上线省卡统计", "e15800"] });
});

test("actions.markAllTopicsRead: pushes topic_read_floor without topic_keys and subsumes pending per-topic jobs", async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ url, method: init?.method, body });
    return {
      ok: true,
      status: 200,
      headers: { get: (h) => (String(h).toLowerCase() === "content-type" ? "application/json" : "") },
      json: async () => ({
        ok: true,
        last_read_entry_id: body.entry_id,
        topic_read_floor: body.entry_id,
      }),
    };
  };

  const { sandbox } = createSandbox(fakeFetch);
  const Actions = sandbox.ColliePastureActions;
  Actions.resetReadSyncState();

  // Schedule a debounced per-topic read, then immediately call markAllTopicsRead with higher ID
  const pendingTopic = Actions.markTopicRead("e17004", ["AwemeASR方言优化"], { debounceMs: 120 });
  const allRes = await Actions.markAllTopicsRead("e17267");
  const topicRes = await pendingTopic;

  assert.equal(calls.length, 1, "markAllTopicsRead must cancel subsumed pending per-topic POST");
  assert.deepEqual(calls[0].body, { entry_id: "e17267" });
  assert.equal(allRes.ok, true);
  assert.equal(topicRes.skipped, true);
  assert.equal(topicRes.reason, "subsumed_by_mark_all");

  // Subsequent older per-topic read is now covered by acked floor e17267
  const afterAll = await Actions.markTopicRead("e17200", ["face_attr巡检"], { immediate: true });
  assert.equal(calls.length, 1);
  assert.equal(afterAll.skipped, true);
});

test("store.js: mergeSuperSnapshot preserves & prunes topic_read_cursors / topic_read_floor across SSE deltas", () => {
  const { sandbox } = createSandbox(async () => ({ ok: true, status: 200, headers: { get: () => "application/json" }, json: async () => ({}) }));
  const Store = sandbox.ColliePastureStore;

  const full = {
    last_read_entry_id: "e17262",
    topic_read_floor: "e14427",
    topic_read_cursors: {
      "awemeasr方言优化": "e16847",
      "collie蜂群协作": "e16262",
    },
    entries: [{ id: "e17262", role: "collie", topic: "T", text: "hi" }],
    topics: [{ topic: "T", root_id: "e17260" }],
    workers: [],
    pinned: [],
    threads: [],
  };

  // Incremental delta omitting read fields must inherit them from prevSnap
  const delta1 = Store.mergeSuperSnapshot(full, {
    entries_unchanged: true,
    topics_unchanged: true,
    workers_unchanged: true,
    pinned_unchanged: true,
    threads_unchanged: true,
  });
  assert.equal(delta1.last_read_entry_id, "e17262");
  assert.equal(delta1.topic_read_floor, "e14427");
  assert.deepEqual(delta1.topic_read_cursors, full.topic_read_cursors);

  // Delta advancing topic_read_floor (with Go omitempty omitting topic_read_cursors) prunes cursors <= new floor
  const delta2 = Store.mergeSuperSnapshot(delta1, {
    topic_read_floor: "e16500",
    entries_unchanged: true,
    topics_unchanged: true,
    workers_unchanged: true,
    pinned_unchanged: true,
    threads_unchanged: true,
  });
  assert.equal(delta2.topic_read_floor, "e16500");
  assert.deepEqual({ ...delta2.topic_read_cursors }, { "awemeasr方言优化": "e16847" });
});

test("store.js: computePastureModel aligns per-topic unread with Hub topic_read_cursors / topic_read_floor and falls back cleanly on legacy Hub", () => {
  const { sandbox } = createSandbox(async () => ({ ok: true, status: 200, headers: { get: () => "application/json" }, json: async () => ({}) }));
  const Store = sandbox.ColliePastureStore;
  const now = Date.now();
  const iso = (deltaMs) => new Date(now + deltaMs).toISOString();

  // Case 1: New Hub with per-topic read model (global last_read_entry_id is e17262, floor is e14427)
  const mNew = Store.computePastureModel({
    superSnap: {
      router: { alive: true, status: "idle" },
      last_read_entry_id: "e17262",
      topic_read_floor: "e14427",
      topic_read_cursors: {
        "awemeasr方言优化": "e16847",
        "e16000": "e16100", // matched via root_id!
      },
      topics: [
        { topic: "AwemeASR方言优化", root_id: "e16800", latest_at: iso(-60_000), unread: true },
        { topic: "RootMatchedTopic", root_id: "e16000", latest_at: iso(-120_000), unread: false },
        { topic: "UnhydratedBacklog", root_id: "e16500", latest_at: iso(-300_000), unread: true },
        { topic: "ClosedOldTopic", root_id: "e16400", latest_at: iso(-360_000), unread: true, closed: true },
      ],
      entries: [
        { id: "e17004", role: "collie", topic: "AwemeASR方言优化", text: "最新回复", at: iso(-60_000) },
        { id: "e16100", role: "collie", topic: "RootMatchedTopic", text: "已读回复", at: iso(-120_000) },
      ],
      workers: [],
    },
    initialBaselineMs: now - 10_000,
    nowMs: now,
  });

  const penAweme = mNew.allPens.find((p) => p.key === "AwemeASR方言优化");
  const penRoot = mNew.allPens.find((p) => p.key === "RootMatchedTopic");
  const penBacklog = mNew.allPens.find((p) => p.key === "UnhydratedBacklog");
  const penClosed = mNew.allPens.find((p) => p.key === "ClosedOldTopic");

  assert.equal(penAweme.hasUnread, true, "Per-topic cursor e16847 < e17004 must stay unread even when global last_read_entry_id=e17262");
  assert.deepEqual(Array.from(penAweme.unreadEntryIds), ["e17004"]);
  assert.equal(penRoot.hasUnread, false, "Topic covered by topic_read_cursors[root_id]=e16100 must be read");
  assert.equal(penBacklog.hasUnread, true, "Unhydrated topic with Hub unread:true must reflect Hub unread backlog");
  assert.equal(penClosed.hasUnread, false, "Closed topic must never be unread");
  assert.equal(mNew.counts.unreadTopics, 2);
  assert.equal(mNew.latestEntryId, "e17262");

  // Case 2: Hub advances AwemeASR cursor to e17004 via SSE -> Pasture clears unread automatically!
  const mSynced = Store.computePastureModel({
    superSnap: {
      router: { alive: true, status: "idle" },
      last_read_entry_id: "e17262",
      topic_read_floor: "e14427",
      topic_read_cursors: {
        "awemeasr方言优化": "e17004",
        "e16000": "e16100",
      },
      topics: [
        { topic: "AwemeASR方言优化", root_id: "e16800", latest_at: iso(-60_000), unread: false },
        { topic: "RootMatchedTopic", root_id: "e16000", latest_at: iso(-120_000), unread: false },
      ],
      entries: [
        { id: "e17004", role: "collie", topic: "AwemeASR方言优化", text: "最新回复", at: iso(-60_000) },
        { id: "e16100", role: "collie", topic: "RootMatchedTopic", text: "已读回复", at: iso(-120_000) },
      ],
      workers: [],
    },
    initialBaselineMs: now - 10_000,
    nowMs: now,
  });
  assert.equal(mSynced.allPens.find((p) => p.key === "AwemeASR方言优化").hasUnread, false);
  assert.equal(mSynced.counts.unreadTopics, 0);

  // Case 3: Legacy Hub (no topic_read_cursors / topic_read_floor) falls back to last_read_entry_id
  const mLegacy = Store.computePastureModel({
    superSnap: {
      router: { alive: true, status: "idle" },
      last_read_entry_id: "e17262",
      topics: [{ topic: "LegacyTopic", root_id: "e16800", latest_at: iso(-60_000) }],
      entries: [{ id: "e17004", role: "collie", topic: "LegacyTopic", text: "旧版回复", at: iso(-60_000) }],
      workers: [],
    },
    initialBaselineMs: now - 120_000,
    nowMs: now,
  });
  assert.equal(mLegacy.allPens.find((p) => p.key === "LegacyTopic").hasUnread, false, "Legacy Hub must still fall back to global last_read_entry_id");
  assert.equal(mLegacy.readSync.hasPerTopicReadModel, false);
});

test("End-to-end drawer + actions + store: open, hydration, manual read, and Barn mark-all-read all sync to Hub /api/chat/read", async () => {
  const fetchCalls = [];
  const fakeFetch = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    fetchCalls.push({ url, method: init?.method || "GET", body });
    if (url.includes("/super/topics/view")) {
      const qs = url.split("?")[1] || "";
      const params = new URLSearchParams(qs);
      const qTopic = params.get("topic") || "";
      if (qTopic === "UnhydratedTopic") {
        return {
          ok: true,
          status: 200,
          headers: { get: (h) => (String(h).toLowerCase() === "content-type" ? "application/json" : "") },
          json: async () => ({
            topic: { topic: "UnhydratedTopic", root_id: "e16500", latest_at: new Date().toISOString() },
            entries: [
              { id: "e16524", role: "collie", topic: "UnhydratedTopic", text: "水合拉到的最新回复", at: new Date().toISOString() },
            ],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: (h) => (String(h).toLowerCase() === "content-type" ? "application/json" : "") },
        json: async () => ({
          topic: { topic: qTopic, root_id: qTopic === "AwemeASR方言优化" ? "e16800" : "e16900", latest_at: new Date().toISOString() },
          entries: [],
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: (h) => (String(h).toLowerCase() === "content-type" ? "application/json" : "") },
      json: async () => ({
        ok: true,
        last_read_entry_id: body?.entry_id || "e17262",
        topic_read_floor: body?.topic_keys ? "e14427" : body?.entry_id,
      }),
    };
  };

  const { sandbox, fakeStorage } = createSandbox(fakeFetch);
  const Actions = sandbox.ColliePastureActions;
  const StoreMod = sandbox.ColliePastureStore;
  const DrawerMod = sandbox.ColliePastureDrawer;
  const SettingsMod = sandbox.ColliePastureSettings;
  Actions.resetReadSyncState();

  const now = Date.now();
  const settings = SettingsMod.createSettingsManager({ storage: fakeStorage });
  const liveStore = StoreMod.createLiveStore({ storage: fakeStorage });
  liveStore.state.superSnap = {
    router: { alive: true, status: "idle" },
    last_read_entry_id: "e17262",
    topic_read_floor: "e14427",
    topic_read_cursors: { "awemeasr方言优化": "e16847" },
    topics: [
      { topic: "AwemeASR方言优化", root_id: "e16800", latest_at: new Date(now - 30_000).toISOString(), unread: true },
      { topic: "UnhydratedTopic", root_id: "e16500", latest_at: new Date(now - 90_000).toISOString(), unread: true },
      { topic: "ManualTopic", root_id: "e16900", latest_at: new Date(now - 10_000).toISOString(), unread: true },
    ],
    entries: [
      { id: "e17004", role: "collie", topic: "AwemeASR方言优化", text: "新消息", at: new Date(now - 30_000).toISOString() },
      { id: "e17010", role: "collie", topic: "ManualTopic", text: "手动已读测试", at: new Date(now - 10_000).toISOString() },
    ],
    workers: [],
  };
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

  const toasts = [];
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
    actions: Actions,
    settings,
    toast: (msg) => toasts.push(msg),
    onClose() {},
  });

  // 1. Opening a topic with entries syncs POST /api/chat/read with [normalizedTitle, rootId]
  drawer.open("topic", "AwemeASR方言优化");
  await new Promise((r) => setTimeout(r, 240));
  const awemePost = fetchCalls.find((c) => c.url.endsWith("/chat/read") && c.body?.topic_keys?.includes("awemeasr方言优化"));
  assert.ok(awemePost, "Opening topic drawer must POST /api/chat/read for that topic");
  assert.deepEqual(awemePost.body, {
    entry_id: "e17004",
    topic_keys: ["awemeasr方言优化", "e16800"],
  });

  // 2. Opening an unhydrated topic syncs POST /api/chat/read once fetchTopicView returns latest e16524
  drawer.open("topic", "UnhydratedTopic");
  await new Promise((r) => setTimeout(r, 280));
  const hydPost = fetchCalls.find((c) => c.url.endsWith("/chat/read") && c.body?.topic_keys?.includes("unhydratedtopic"));
  assert.ok(hydPost, "Hydrated uncached topic must POST /api/chat/read with hydrated entry_id");
  assert.deepEqual(hydPost.body, {
    entry_id: "e16524",
    topic_keys: ["unhydratedtopic", "e16500"],
  });

  // 3. Manual '标为已读' with autoMarkRead=false syncs immediately
  drawer.close();
  settings.set("autoMarkRead", false);
  drawer.open("topic", "ManualTopic");
  const manualBtn = extraEl.querySelector(".topic-mark-read-btn");
  assert.ok(manualBtn && !manualBtn.hidden, "Manual mark-read button must be visible when autoMarkRead is OFF");
  manualBtn.dispatchEvent({ type: "click", isTrusted: true, preventDefault() {}, stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 40));
  const manualPost = fetchCalls.find((c) => c.url.endsWith("/chat/read") && c.body?.topic_keys?.includes("manualtopic"));
  assert.ok(manualPost, "Manual mark-read button must immediately POST /api/chat/read");
  assert.deepEqual(manualPost.body, {
    entry_id: "e17010",
    topic_keys: ["manualtopic", "e16900"],
  });

  // 4. Barn '全部已读' button clears all unread locally AND advances Hub topic_read_floor via POST /api/chat/read { entry_id }
  drawer.open("barn", "", { tab: "topics" });
  const barnAllBtn = extraEl.querySelector(".barn-mark-all-read-btn");
  assert.ok(barnAllBtn, "Barn drawer header must expose restrained 全部已读 button");
  barnAllBtn.dispatchEvent({ type: "click", isTrusted: true, preventDefault() {}, stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 40));
  const allPost = fetchCalls.find((c) => c.url.endsWith("/chat/read") && c.body && !c.body.topic_keys);
  assert.ok(allPost, "Barn 全部已读 must POST /api/chat/read without topic_keys to push topic_read_floor");
  assert.deepEqual(allPost.body, { entry_id: "e17262" });
  assert.equal(liveStore.getModel().counts.unreadTopics, 0, "All unread topics must be cleared immediately");
  assert.ok(toasts.some((t) => t.includes("同步主程序")), `Expected sync toast, got: ${JSON.stringify(toasts)}`);
});

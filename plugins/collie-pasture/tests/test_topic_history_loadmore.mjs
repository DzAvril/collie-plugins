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
    _extraHeight: 0,
    get scrollTop() { return this._scrollTop; },
    set scrollTop(v) { this._scrollTop = Number(v) || 0; },
    get clientHeight() { return this._clientHeight; },
    set clientHeight(v) { this._clientHeight = Number(v) || 0; },
    get scrollHeight() {
      // Simulate realistic height: 60px per .chat-msg descendant + base height
      const countMsgs = (node) => {
        let c = 0;
        if (node.className && String(node.className).includes("chat-msg") && !String(node.className).includes("chat-msg-")) c += 1;
        for (const ch of (node.children || [])) c += countMsgs(ch);
        return c;
      };
      return 80 + countMsgs(this) * 60 + this._extraHeight;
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
    querySelector(sel) {
      const all = this.querySelectorAll(sel);
      return all[0] || null;
    },
    querySelectorAll(sel) {
      const out = [];
      const match = (node) => {
        if (!node || node === this) return false;
        const clsList = String(node.className || "").split(/\s+/).filter(Boolean);
        if (sel.startsWith(".")) {
          const wanted = sel.slice(1).split("[")[0];
          return clsList.includes(wanted);
        }
        return node.tagName === sel.toUpperCase();
      };
      const walk = (node) => {
        for (const ch of (node.children || [])) {
          if (match(ch)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 410, bottom: this._clientHeight, width: 410, height: this._clientHeight };
    },
    focus() {},
    select() {},
  };
  return el;
}

function createEnv(fetchImpl) {
  const storageMap = new Map();
  const storage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)); },
    removeItem: (k) => { storageMap.delete(k); },
  };
  const doc = {
    body: makeFakeElement("body"),
    documentElement: makeFakeElement("html"),
    activeElement: null,
    getElementById: () => null,
    createTextNode: (txt) => ({ nodeType: 3, textContent: String(txt ?? ""), parentNode: null }),
    createElement: (tag) => makeFakeElement(tag),
    createElementNS: (_ns, tag) => makeFakeElement(tag),
    createDocumentFragment: () => ({ _isFrag: true, children: [], appendChild(c) { this.children.push(c); return c; }, append(...ns) { for (const n of ns) this.appendChild(n); } }),
    addEventListener() {},
    removeEventListener() {},
    getSelection: () => null,
  };
  const win = {
    document: doc,
    localStorage: storage,
    innerWidth: 1440,
    innerHeight: 900,
    location: { href: "http://127.0.0.1:7788/plugins/collie-pasture/", origin: "http://127.0.0.1:7788", pathname: "/plugins/collie-pasture/" },
    fetch: fetchImpl || (async () => ({ ok: true, status: 200, headers: { get: () => "application/json" }, text: async () => "{}", json: async () => ({}) })),
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    AbortController,
    URLSearchParams,
    Event: class FakeEvent { constructor(type) { this.type = type; } },
    Date,
    Math,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    Error,
    RegExp,
    JSON,
    encodeURIComponent,
    decodeURIComponent,
  };
  win.window = win;
  win.globalThis = win;
  const ctx = vm.createContext(win);
  loadScript("static/store.js", ctx);
  loadScript("static/markdown.js", ctx);
  loadScript("static/actions.js", ctx);
  loadScript("static/drawer.js", ctx);
  return { win, doc, storage, storeMod: win.ColliePastureStore, actionsMod: win.ColliePastureActions, drawerMod: win.ColliePastureDrawer };
}

function makeEntries(count, startId = 100, topic = "Agent可视化办公室", baseMs = Date.parse("2026-12-20T10:00:00Z")) {
  const arr = [];
  for (let i = 0; i < count; i++) {
    const idNum = startId + i;
    arr.push({
      id: `e${idNum}`,
      role: i % 2 === 0 ? "user" : "collie",
      topic,
      at: new Date(baseMs + i * 60_000).toISOString(),
      text: `历史消息 #${idNum}`,
    });
  }
  return arr;
}

test("Topic history pagination: store mergeTopicEntriesChronological deduplicates, sorts, and never truncates", () => {
  const { storeMod } = createEnv();
  const older = makeEntries(30, 100);
  const overlapAndNewer = makeEntries(30, 120); // overlaps e120..e129
  overlapAndNewer[0] = { ...overlapAndNewer[0], text: "更完整的正文内容 #120" };

  const merged = storeMod.mergeTopicEntriesChronological(overlapAndNewer, older);
  assert.equal(merged.length, 50, "Must keep all 50 unique entries without slicing to 24 or 40");
  assert.equal(merged[0].id, "e100");
  assert.equal(merged[merged.length - 1].id, "e149");
  assert.equal(merged.find((e) => e.id === "e120").text, "更完整的正文内容 #120", "Must keep richer body on duplicate ID");
});

test("Topic history pagination: actions.fetchTopicOlderHistory paginates global /api/super/earlier, filters by topic & detects boundary", async () => {
  const requests = [];
  const pages = {
    e200: {
      entries: [
        { id: "e195", topic: "其他话题", at: "2026-12-20T09:00:00Z", text: "noise 1" },
        { id: "e196", topic: "Agent可视化办公室", at: "2026-12-20T09:01:00Z", text: "hit 1" },
        { id: "e198", topic: "其他话题", at: "2026-12-20T09:02:00Z", text: "noise 2" },
        { id: "e199", topic: "Agent可视化办公室", at: "2026-12-20T09:03:00Z", text: "hit 2" },
      ],
      has_older: true,
      oldest_id: "e195",
      newest_id: "e199",
    },
    e195: {
      entries: [
        { id: "e190", topic: "Agent可视化办公室", at: "2026-12-20T08:50:00Z", text: "hit 0 (oldest)" },
        { id: "e192", topic: "其他话题", at: "2026-12-20T08:55:00Z", text: "noise 0" },
      ],
      has_older: false,
      oldest_id: "e190",
      newest_id: "e192",
    },
  };
  const { actionsMod } = createEnv(async (url) => {
    requests.push(String(url));
    const m = /before=([^&]+)/.exec(String(url));
    const cursor = m ? decodeURIComponent(m[1]) : "";
    const body = pages[cursor] || { entries: [], has_older: false, oldest_id: "" };
    return {
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      text: async () => JSON.stringify(body),
      json: async () => body,
    };
  });

  const res = await actionsMod.fetchTopicOlderHistory("Agent可视化办公室", { before: "e200", limit: 10 });
  assert.equal(requests.length, 2, "Must walk 2 global pages until DB boundary reached");
  assert.deepEqual(Array.from(res.entries.map((e) => e.id)), ["e190", "e196", "e199"]);
  assert.equal(res.hasMore, false, "Must report hasMore=false when Hub returns has_older=false");
  assert.equal(res.nextBefore, "e190");
  assert.equal(res.oldestId, "e190");
});

test("Topic history pagination: store prepend preserves older history across hydration & SSE tail updates", () => {
  const { storeMod, storage } = createEnv();
  const now = Date.parse("2026-12-20T12:00:00Z");
  const live = storeMod.createLiveStore({ storage, now: () => now });

  const recent20 = makeEntries(20, 200, "Agent可视化办公室", now - 20 * 60_000);
  live.state.superSnap = {
    topics: [{ topic: "Agent可视化办公室", root_id: "e200", latest_id: "e219", latest_at: recent20[19].at }],
    entries: recent20.slice(-5),
    workers: [],
    pending: [],
  };
  live.state.historyTopics = [{ topic: "Agent可视化办公室", entries: 35, last_at: recent20[19].at }];
  live.recompute("init");

  // 1. Hydrate topic via topics/view (20 entries)
  live.setHydratedTopicEntries("Agent可视化办公室", recent20, recent20[19].at);
  assert.equal(live.getModel().allPens[0].entries.length, 20);
  let hState = live.getTopicHistoryState("Agent可视化办公室");
  assert.equal(hState.hasMore, true, "20 loaded < 35 known total => hasMore must be true");
  assert.equal(hState.nextBefore, "e200");

  // 2. Prepend 15 older entries (e185..e199)
  const older15 = makeEntries(15, 185, "Agent可视化办公室", now - 40 * 60_000);
  const prep = live.prependTopicHistoryEntries("Agent可视化办公室", older15, {
    hasMore: false,
    nextBefore: "e185",
    oldestId: "e185",
  });
  assert.equal(prep.addedCount, 15);
  assert.equal(prep.totalCount, 35);
  assert.equal(live.getModel().allPens[0].entries.length, 35, "All 35 entries must be preserved without 24-entry truncation");

  // 3. Subsequent SSE new message & re-hydration must NOT wipe the 15 older entries!
  const newMsg = { id: "e220", role: "collie", topic: "Agent可视化办公室", at: new Date(now + 60_000).toISOString(), text: "SSE 新消息" };
  live.state.superSnap = {
    ...live.state.superSnap,
    entries: [...recent20.slice(-4), newMsg],
  };
  live.setHydratedTopicEntries("Agent可视化办公室", [...recent20, newMsg], newMsg.at);
  const afterEntries = live.getModel().allPens[0].entries;
  assert.equal(afterEntries.length, 36, "Prepend history must survive SSE & topics/view refresh");
  assert.equal(afterEntries[0].id, "e185");
  assert.equal(afterEntries[35].id, "e220");

  hState = live.getTopicHistoryState("Agent可视化办公室");
  assert.equal(hState.hasMore, false);
  assert.equal(hState.exhausted, true);
});

test("Topic popover UI: load-more button, scrollTop anchoring, concurrency guard, scroll-to-top auto-load, done state & SSE stability", async () => {
  const { doc, storage, storeMod, drawerMod } = createEnv();
  const now = Date.parse("2026-12-20T12:00:00Z");
  const live = storeMod.createLiveStore({ storage, now: () => now });

  // Topic initially has 20 hydrated entries (e200..e219), and 5 more older entries exist remotely (e195..e199)
  const hydrated20 = makeEntries(20, 200, "Agent可视化办公室", now - 20 * 60_000);
  const remote5 = makeEntries(5, 195, "Agent可视化办公室", now - 30 * 60_000);
  live.state.superSnap = {
    topics: [{ topic: "Agent可视化办公室", root_id: "e200", latest_id: "e219", latest_at: hydrated20[19].at }],
    entries: hydrated20,
    workers: [],
    pending: [],
  };
  live.state.historyTopics = [{ topic: "Agent可视化办公室", entries: 25, last_at: hydrated20[19].at }];
  live.recompute("init");
  live.setHydratedTopicEntries("Agent可视化办公室", hydrated20, hydrated20[19].at);

  let remoteFetchCalls = 0;
  let resolvePendingFetch = null;
  const fakeActions = {
    fetchTopicView: async () => ({ topic: { root_id: "e200", latest_at: hydrated20[19].at }, entries: hydrated20 }),
    fetchTopicOlderHistory: async (_topic, opts) => {
      remoteFetchCalls++;
      return new Promise((resolve) => {
        resolvePendingFetch = () => resolve({
          entries: remote5,
          hasMore: false,
          nextBefore: "e195",
          oldestId: "e195",
          scannedPages: 1,
        });
      });
    },
  };

  const root = doc.createElement("div");
  const titleEl = doc.createElement("div");
  const subEl = doc.createElement("div");
  const headExtraEl = doc.createElement("div");
  const bodyEl = doc.createElement("div");
  const footEl = doc.createElement("div");
  const closeBtn = doc.createElement("button");
  const stageEl = doc.createElement("div");

  const drawer = drawerMod.createDrawer({
    root, titleEl, subEl, extraEl: headExtraEl, bodyEl, footEl, closeBtn, stageEl,
    store: live,
    actions: fakeActions,
    storage,
  });
  // Wire live subscriber just like app.js does!
  live.subscribe(() => drawer.refreshIfOpen());

  drawer.open("topic", "Agent可视化办公室", { anchor: { x: 400, y: 400 } });

  // Initially shows 16 most recent entries (e204..e219) and "加载更早历史" button
  const feedEl = bodyEl.querySelector(".chat-feed");
  const historyBar = bodyEl.querySelector(".history-load-bar");
  assert.ok(feedEl && historyBar);
  assert.equal(feedEl.querySelectorAll(".chat-msg").length, 16);
  assert.equal(historyBar.dataset.state, "more");
  assert.equal(historyBar.querySelector(".history-load-btn").textContent, "加载更早历史");

  // 1. User scrolls up to read message e204 (scrollTop = 120) and clicks "加载更早历史" -> reveals 4 buffered entries (e200..e203)
  bodyEl.scrollTop = 120;
  const hBeforeBuffered = bodyEl.scrollHeight;
  await drawer.loadOlderHistory();
  const hAfterBuffered = bodyEl.scrollHeight;
  assert.equal(feedEl.querySelectorAll(".chat-msg").length, 20, "Must reveal all 4 buffered older entries");
  assert.equal(feedEl.querySelectorAll(".chat-msg")[0].dataset.entryId, "e200");
  assert.equal(
    bodyEl.scrollTop,
    120 + (hAfterBuffered - hBeforeBuffered),
    "scrollTop MUST be anchored by exact scrollHeight delta on buffered prepend"
  );
  assert.equal(remoteFetchCalls, 0, "Buffered reveal must not hit remote endpoint");
  assert.equal(historyBar.dataset.state, "more", "Still has remote older entries (20 < 25)");

  // 2. Now user triggers remote load TWICE concurrently -> must dedup to 1 remote call and show loading state!
  bodyEl.scrollTop = 40;
  const hBeforeRemote = bodyEl.scrollHeight;
  const p1 = drawer.loadOlderHistory();
  assert.equal(historyBar.dataset.state, "loading");
  assert.equal(historyBar.querySelector(".history-load-btn").textContent, "正在加载更早历史…");
  const p2 = drawer.loadOlderHistory();
  assert.equal(await p2, false, "Concurrent duplicate loadOlderHistory must be ignored");
  assert.equal(remoteFetchCalls, 1, "Must only fire 1 remote fetch while in flight");

  // Resolve remote fetch -> prepends e195..e199, anchors scrollTop, switches bar to "已加载全部历史"
  resolvePendingFetch();
  const loaded = await p1;
  assert.equal(loaded, true);
  const hAfterRemote = bodyEl.scrollHeight;
  assert.equal(feedEl.querySelectorAll(".chat-msg").length, 25);
  assert.equal(feedEl.querySelectorAll(".chat-msg")[0].dataset.entryId, "e195");
  assert.equal(
    bodyEl.scrollTop,
    40 + (hAfterRemote - hBeforeRemote),
    "scrollTop MUST be anchored by exact scrollHeight delta on remote prepend"
  );
  assert.equal(historyBar.dataset.state, "done");
  assert.equal(historyBar.querySelector(".history-load-done").textContent, "已加载全部历史");

  // 3. New SSE message arrives at bottom while user is reading older history -> must NOT drop e195 or jump scrollTop!
  const scrollBeforeSse = bodyEl.scrollTop;
  const sseMsg = { id: "e220", role: "collie", topic: "Agent可视化办公室", at: new Date(now + 60_000).toISOString(), text: "新到达的 SSE 消息" };
  live.state.superSnap = {
    ...live.state.superSnap,
    entries: [...hydrated20, sseMsg],
  };
  live.recompute("sse");
  const msgsAfterSse = feedEl.querySelectorAll(".chat-msg");
  assert.equal(msgsAfterSse.length, 26, "New SSE message appends without evicting loaded older history");
  assert.equal(msgsAfterSse[0].dataset.entryId, "e195", "Oldest loaded message must stay intact");
  assert.equal(msgsAfterSse[25].dataset.entryId, "e220", "Newest SSE message must appear at bottom");
  assert.equal(bodyEl.scrollTop, scrollBeforeSse, "scrollTop must stay anchored when reading older history");

  drawer.close();
});

test("Topic popover UI: scrolling near top auto-triggers debounced older-history load with scrollTop anchor", async () => {
  const { doc, storage, storeMod, drawerMod } = createEnv();
  const now = Date.parse("2026-12-20T12:00:00Z");
  const live = storeMod.createLiveStore({ storage, now: () => now });
  const entries30 = makeEntries(30, 300, "自动滚顶测试", now - 30 * 60_000);
  live.state.superSnap = {
    topics: [{ topic: "自动滚顶测试", root_id: "e300", latest_id: "e329", latest_at: entries30[29].at }],
    entries: entries30,
    workers: [],
    pending: [],
  };
  live.state.historyTopics = [{ topic: "自动滚顶测试", entries: 30, last_at: entries30[29].at }];
  live.recompute("init");
  live.setHydratedTopicEntries("自动滚顶测试", entries30, entries30[29].at);

  const root = doc.createElement("div");
  const titleEl = doc.createElement("div");
  const subEl = doc.createElement("div");
  const headExtraEl = doc.createElement("div");
  const bodyEl = doc.createElement("div");
  const footEl = doc.createElement("div");
  const closeBtn = doc.createElement("button");
  const stageEl = doc.createElement("div");

  const drawer = drawerMod.createDrawer({
    root, titleEl, subEl, extraEl: headExtraEl, bodyEl, footEl, closeBtn, stageEl,
    store: live,
    actions: { fetchTopicView: async () => ({ topic: { root_id: "e300" }, entries: entries30 }) },
    storage,
  });
  live.subscribe(() => drawer.refreshIfOpen());
  drawer.open("topic", "自动滚顶测试", { anchor: { x: 400, y: 400 } });

  const feedEl = bodyEl.querySelector(".chat-feed");
  assert.equal(feedEl.querySelectorAll(".chat-msg").length, 16);

  // User scrolls up near the top (wheel up clears programmaticScrollGuard)
  bodyEl.dispatchEvent({ type: "wheel", deltaY: -120 });
  bodyEl.scrollTop = 24;
  const hBefore = bodyEl.scrollHeight;
  bodyEl.dispatchEvent({ type: "scroll" });

  // Wait past the 140ms debounce window
  await new Promise((r) => setTimeout(r, 220));

  const hAfter = bodyEl.scrollHeight;
  assert.equal(feedEl.querySelectorAll(".chat-msg").length, 30, "Scroll near top must auto-load older messages");
  assert.equal(bodyEl.scrollTop, 24 + (hAfter - hBefore), "Auto-load prepend must anchor scrollTop");
  assert.equal(bodyEl.querySelector(".history-load-bar").dataset.state, "done");

  drawer.close();
});

test("Topic history pagination: fetchTopicOlderHistory sets hasMore=false when nextCursor === cursor (stuck cursor guard)", async () => {
  const body = {
    entries: [
      { id: "e50", role: "collie", topic: "StuckTopic", text: "same oldest", at: "2026-12-20T10:00:00Z" },
    ],
    has_older: true,
    oldest_id: "e50",
    newest_id: "e50",
  };
  const { actionsMod } = createEnv(async () => ({
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    text: async () => JSON.stringify(body),
    json: async () => body,
  }));
  const res = await actionsMod.fetchTopicOlderHistory("StuckTopic", {
    before: "e50",
    limit: 10,
  });
  assert.equal(res.hasMore, false, "Stuck cursor (nextCursor === cursor) must force hasMore=false");
  assert.equal(res.scannedPages, 1);
});


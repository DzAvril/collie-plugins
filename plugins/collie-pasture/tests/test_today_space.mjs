import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

const Store = require(path.join(ROOT, "static/store.js"));
const Zones = Store.Zones;
const Layout = require(path.join(ROOT, "static/layout.js"));

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    _map: map,
  };
}

function makeLocalMs(year, month, day, hour = 0, minute = 0, second = 0, ms = 0) {
  return new Date(year, month - 1, day, hour, minute, second, ms).getTime();
}

test("1. Local natural day bounds [00:00:00.000, +1d 00:00:00.000) and midnight rollover invalidation", () => {
  const nowMs = makeLocalMs(2026, 12, 27, 14, 30, 0, 0);
  const bounds = Zones.getLocalDayBounds(nowMs);
  assert.equal(bounds.ymd, "2026-12-27");
  assert.equal(bounds.startMs, makeLocalMs(2026, 12, 27, 0, 0, 0, 0));
  assert.equal(bounds.endMs, makeLocalMs(2026, 12, 28, 0, 0, 0, 0));

  // Boundary precision: 00:00:00.000 & 23:59:59.999 are inside; yesterday 23:59:59.999 & tomorrow 00:00:00.000 are outside
  assert.equal(Zones.isTimestampInDayBounds(bounds.startMs, bounds.startMs, bounds.endMs), true);
  assert.equal(Zones.isTimestampInDayBounds(bounds.endMs - 1, bounds.startMs, bounds.endMs), true);
  assert.equal(Zones.isTimestampInDayBounds(bounds.startMs - 1, bounds.startMs, bounds.endMs), false);
  assert.equal(Zones.isTimestampInDayBounds(bounds.endMs, bounds.startMs, bounds.endMs), false);

  // Stale backend /api/super/today snapshot from previous local day is rejected automatically after midnight
  const freshSnap = {
    date: "2026-12-27",
    is_today: true,
    recent: [{ topic: "A", root_id: "e1", latest_at: new Date(nowMs - 60_000).toISOString(), status: "active" }],
    done: [],
    remaining_timers: [],
  };
  assert.ok(Zones.indexTodaySnapshot(freshSnap, "2026-12-27"), "matching date snapshot must index");
  assert.equal(Zones.indexTodaySnapshot(freshSnap, "2026-12-28"), null, "cross-midnight stale snapshot must be ignored");
  assert.equal(Zones.indexTodaySnapshot({ ...freshSnap, is_today: false }, "2026-12-27"), null, "historical is_today=false snapshot must be ignored");
});

test("2. Today inclusion semantics align with Collie /api/super/today: active, pending, working, closed-today, artifacts, remaining timers", () => {
  const nowMs = makeLocalMs(2026, 12, 27, 15, 0, 0, 0);
  const yesterdayLate = makeLocalMs(2026, 12, 26, 23, 55, 0, 0);
  const todayStart = makeLocalMs(2026, 12, 27, 0, 0, 0, 0);
  const todayMorning = makeLocalMs(2026, 12, 27, 9, 30, 0, 0);
  const todayLaterTimer = makeLocalMs(2026, 12, 27, 18, 0, 0, 0);
  const tomorrowTimer = makeLocalMs(2026, 12, 28, 9, 0, 0, 0);

  const superSnap = {
    topics: [
      // Today active topic (at 00:00:00 boundary)
      { topic: "VLM 推理加速", root_id: "e10", latest_at: new Date(todayStart).toISOString(), preview: "模型优化" },
      // Yesterday idle topic -> MUST NOT be in Today
      { topic: "历史周报整理", root_id: "e2", latest_at: new Date(yesterdayLate).toISOString(), preview: "昨天整理完" },
      // Yesterday topic that STILL has an open pending decision card -> MUST be in Today (live needs_you)
      { topic: "线上切流确认", root_id: "e3", latest_at: new Date(yesterdayLate).toISOString(), preview: "告警排查待拍板" },
      // Yesterday topic that STILL has an active working agent -> MUST be in Today (live running)
      { topic: "集群压测巡检", root_id: "e4", latest_at: new Date(yesterdayLate).toISOString(), preview: "压测运行中" },
      // Topic whose last message was yesterday, but explicitly CLOSED today via /api/super/today -> MUST be in Today (done)
      { topic: "旧脚本归档", root_id: "e5", latest_at: new Date(yesterdayLate).toISOString(), closed: true, preview: "插件脚本" },
      // Topic with remaining timer firing later TODAY -> MUST be in Today
      { topic: "晚间发布检查", root_id: "e6", latest_at: new Date(yesterdayLate).toISOString(), has_waiting_timer: true, waiting_timer_next_run: new Date(todayLaterTimer).toISOString(), preview: "定时发布" },
      // Topic with timer firing TOMORROW only -> MUST NOT be in Today
      { topic: "明日早报巡检", root_id: "e7", latest_at: new Date(yesterdayLate).toISOString(), has_waiting_timer: true, waiting_timer_next_run: new Date(tomorrowTimer).toISOString(), preview: "明日晨报" },
    ],
    workers: [
      { name: "w-stress", label: "stress-ops", topic: "集群压测巡检", kind: "claude", status: "working", created_at: new Date(yesterdayLate).toISOString() },
    ],
    pending: [
      { id: "p-cutover", entry_id: "e3", topic: "线上切流确认", kind: "opt", summary: "是否开始切流？", options: ["立即切流", "暂缓"] },
    ],
    entries: [],
  };

  const todaySnap = {
    date: "2026-12-27",
    is_today: true,
    recent: [
      { topic: "VLM 推理加速", root_id: "e10", latest_at: new Date(todayStart).toISOString(), status: "active" },
    ],
    done: [
      { topic: "旧脚本归档", root_id: "e5", latest_at: new Date(todayMorning).toISOString(), status: "done", closed: true, done_reason: "closed" },
    ],
    remaining_timers: [
      { id: "tm-eve", topic: "晚间发布检查", root_id: "e6", next_run: new Date(todayLaterTimer).toISOString(), time: "18:00" },
    ],
    stats: { recent_count: 1, done_count: 1, remaining_timer_count: 1 },
  };

  const model = Store.computePastureModel({
    superSnap,
    todaySnap,
    activeZoneId: "today",
    autoPenIdleMs: 0,
    nowMs,
  });

  assert.equal(model.todayDate, "2026-12-27");
  assert.equal(model.todaySnapAvailable, true);
  assert.equal(model.activeZoneId, "today");

  const visibleKeys = model.zoneSummary.visibleTopics.map((t) => t.key).sort();
  assert.deepEqual(visibleKeys, [
    "VLM 推理加速",
    "晚间发布检查",
    "旧脚本归档",
    "线上切流确认",
    "集群压测巡检",
  ].sort());
  assert.equal(model.zoneSummary.all.count, 7);
  assert.equal(model.zoneSummary.today.count, 5);
  assert.equal(model.zoneSummary.today.doneCount, 1);
  assert.equal(model.zoneSummary.today.attentionCount, 1);
  assert.equal(model.zoneSummary.today.workingCount, 1);
  assert.equal(model.zoneSummary.items[0].id, "all");
  assert.equal(model.zoneSummary.items[1].id, "today");
  assert.equal(model.zoneSummary.items[1].shortcut, "T");

  // Closed-today topic carries todayDone/todayClosed flags without losing its original zoneId
  const closedTopic = model.meadowTopics.find((t) => t.key === "旧脚本归档");
  assert.equal(closedTopic.isToday, true);
  assert.equal(closedTopic.todayDone, true);
  assert.equal(closedTopic.todayClosed, true);
  assert.equal(closedTopic.zoneId, "tools");

  // otherZonesAlert in "today" must NOT double-count attention/working already inside Today!
  assert.equal(model.zoneSummary.otherZonesAlert.attentionCount, 0);
  assert.equal(model.zoneSummary.otherZonesAlert.workingCount, 0);

  // Midnight rollover (next day 00:00:05) with the SAME stale todaySnap must drop yesterday's idle/closed topics!
  const afterMidnightMs = makeLocalMs(2026, 12, 28, 0, 0, 5, 0);
  const rolledModel = Store.computePastureModel({
    superSnap,
    todaySnap, // stale 2026-12-27 snapshot
    activeZoneId: "today",
    autoPenIdleMs: 0,
    nowMs: afterMidnightMs,
  });
  assert.equal(rolledModel.todayDate, "2026-12-28");
  assert.equal(rolledModel.todaySnapAvailable, false, "stale snapshot must be invalidated after midnight");
  const rolledKeys = rolledModel.zoneSummary.visibleTopics.map((t) => t.key).sort();
  // Live pending + live working + tomorrow's timer (now today's remaining timer!) stay; yesterday's VLM & closed topic drop
  assert.deepEqual(rolledKeys, [
    "明日早报巡检",
    "线上切流确认",
    "集群压测巡检",
  ]);
});

test("3. Today space never mutates custom zones, manual overrides, or auto-zone locks (and reserves 'today' id)", () => {
  const storage = createMemoryStorage();
  const nowMs = makeLocalMs(2026, 12, 27, 11, 0, 0, 0);
  const superSnap = {
    topics: [
      { topic: "OCR 模型优化", latest_at: new Date(nowMs - 60_000).toISOString(), preview: "研发优化" },
      { topic: "线上告警排查", latest_at: new Date(nowMs - 120_000).toISOString(), preview: "故障告警" },
    ],
    workers: [],
    pending: [],
    entries: [],
  };

  // 'today' is reserved in normalizeZoneId & cannot be injected into zoneRules or manual overrides
  assert.equal(Zones.normalizeZoneId("today", ""), "");
  assert.equal(Zones.normalizeZoneId("TODAY", "fallback_id"), "fallback_id");
  const normalizedRules = Zones.normalizeZoneRules([
    { id: "today", name: "伪今日", keywords: ["今日"] },
    { id: "misc", name: "日常其他", isFallback: true, keywords: ["日常"] },
  ]);
  assert.ok(normalizedRules.every((z) => z.id !== "today"), "custom zone rules must never take reserved 'today' id");

  const live = Store.createLiveStore({ storage, now: () => nowMs });
  live.state.superSnap = superSnap;
  live.recompute("init");

  // Manual override on OCR topic -> ops
  live.setTopicZoneOverride("OCR 模型优化", "ops");
  // Attempt to override a topic to "today" must be ignored
  assert.equal(live.setTopicZoneOverride("线上告警排查", "today"), "");

  // Switch into Today space
  assert.equal(live.setActiveZoneId("today"), "today");
  const modelInToday = live.getModel();
  const ocr = modelInToday.meadowTopics.find((t) => t.key === "OCR 模型优化");
  assert.equal(ocr.isToday, true);
  assert.equal(ocr.zoneId, "ops", "Today space must preserve manual zone override");
  assert.equal(ocr.zoneManual, true);
  assert.equal(ocr.autoZoneId, "dev", "Today space must preserve autoZoneId");

  // Persists "today" across reload
  const liveReload = Store.createLiveStore({ storage, now: () => nowMs });
  liveReload.state.superSnap = superSnap;
  liveReload.recompute("reload");
  assert.equal(liveReload.getActiveZoneId(), "today");

  // Resetting custom zone rules keeps activeZoneId === "today" intact
  liveReload.resetZoneRules();
  assert.equal(liveReload.getActiveZoneId(), "today");
});

test("4. Cross-zone jump resolution, T keyboard shortcut guards, and Layout + Zen ∩ Today integration", () => {
  const zones = Zones.cloneDefaultZones();

  // In Today: jumping to a today topic stays in Today; jumping to a non-today topic switches to its concrete zone
  assert.deepEqual(
    Zones.resolveTargetZoneForTopicJump({ key: "new-today", zoneId: "dev", isToday: true }, "today", zones),
    { needsSwitch: false, targetZoneId: "today" }
  );
  assert.deepEqual(
    Zones.resolveTargetZoneForTopicJump({ key: "old-ops", zoneId: "ops", isToday: false }, "today", zones),
    { needsSwitch: true, targetZoneId: "ops" }
  );
  assert.deepEqual(
    Zones.resolveTargetZoneForTopicJump({ key: "old-unknown", zoneId: "gone", isToday: false }, "today", zones),
    { needsSwitch: true, targetZoneId: "all" }
  );

  // T shortcut guards: bare t/T works; Cmd+T / Ctrl+T / Alt+T / Shift+T / inputs / IME / modals / games strictly blocked
  const canvas = { nodeType: 1, tagName: "CANVAS" };
  assert.equal(Zones.shouldTriggerTodayShortcut({ target: canvas, key: "t" }, {}), true);
  assert.equal(Zones.shouldTriggerTodayShortcut({ target: canvas, key: "T" }, {}), true);
  assert.equal(Zones.shouldTriggerTodayShortcut({ target: canvas, key: "", code: "KeyT" }, {}), true);
  assert.equal(Zones.shouldTriggerTodayShortcut({ target: canvas, key: "t", metaKey: true }, {}), false, "must never hijack Cmd+T");
  assert.equal(Zones.shouldTriggerTodayShortcut({ target: canvas, key: "t", ctrlKey: true }, {}), false);
  assert.equal(Zones.shouldTriggerTodayShortcut({ target: canvas, key: "t", altKey: true }, {}), false);
  assert.equal(Zones.shouldTriggerTodayShortcut({ target: canvas, key: "T", shiftKey: true }, {}), false);
  assert.equal(Zones.shouldTriggerTodayShortcut({ target: { nodeType: 1, tagName: "INPUT", type: "text" }, key: "t" }, {}), false);
  assert.equal(Zones.shouldTriggerTodayShortcut({ target: { nodeType: 1, tagName: "TEXTAREA" }, key: "t" }, {}), false);
  assert.equal(Zones.shouldTriggerTodayShortcut({ target: { nodeType: 1, tagName: "DIV", isContentEditable: true }, key: "t" }, {}), false);
  assert.equal(Zones.shouldTriggerTodayShortcut({ target: canvas, key: "t", isComposing: true }, {}), false);
  assert.equal(Zones.shouldTriggerTodayShortcut({ target: canvas, key: "t" }, { gameModeActive: true }), false);
  assert.equal(Zones.shouldTriggerTodayShortcut({ target: canvas, key: "t" }, { searchModalOpen: true }), false);
  assert.equal(Zones.shouldTriggerTodayShortcut({ target: canvas, key: "t" }, { settingsModalOpen: true }), false);
  assert.equal(Zones.shouldTriggerTodayShortcut({ target: canvas, key: "t" }, { lightboxOpen: true }), false);

  // Layout engine: Normal Today & Zen ∩ Today + syncLayoutData invalidation
  const nowMs = makeLocalMs(2026, 12, 27, 16, 0, 0, 0);
  const yesterdayMs = makeLocalMs(2026, 12, 26, 18, 0, 0, 0);
  const superSnap = {
    topics: [
      { topic: "今日研发任务", latest_at: new Date(nowMs - 60_000).toISOString(), preview: "模型优化" },
      { topic: "今日告警处理", latest_at: new Date(nowMs - 180_000).toISOString(), preview: "告警排查" },
      { topic: "昨日遗留文档", latest_at: new Date(yesterdayMs).toISOString(), preview: "文档汇总" },
    ],
    workers: [],
    pending: [
      { id: "p-today-1", entry_id: "e20", topic: "今日告警处理", kind: "opt", summary: "确认回滚？", options: ["回滚", "忽略"] },
    ],
    entries: [],
  };

  const modelAll = Store.computePastureModel({ superSnap, activeZoneId: "all", autoPenIdleMs: 0, nowMs });
  const modelToday = Store.computePastureModel({ superSnap, activeZoneId: "today", autoPenIdleMs: 0, nowMs });
  const sticky = Layout.createStickySpots();

  const layToday = Layout.computeLayout(modelToday, "topic", { stickySpots: sticky, activeZoneId: "today" });
  assert.equal(layToday.activeZoneId, "today");
  assert.deepEqual(layToday.sheepNodes.map((n) => n.key).sort(), ["今日告警处理", "今日研发任务"]);
  assert.equal(layToday.mailbox.attentionCount, 1);

  // syncLayoutData succeeds when still in "today" and invalidates when switching to "all"
  assert.ok(Layout.syncLayoutData(layToday, modelToday, { activeZoneId: "today" }));
  assert.equal(Layout.syncLayoutData(layToday, modelAll, { activeZoneId: "all" }), null);

  // Zen ∩ Today intersection
  const zenKeys = ["今日研发任务", "昨日遗留文档"];
  const modelZenToday = Store.computePastureModel({
    superSnap,
    zenMode: true,
    zenTopicKeys: zenKeys,
    activeZoneId: "today",
    autoPenIdleMs: 0,
    nowMs,
  });
  assert.equal(modelZenToday.zenZoneSummary.all.count, 2);
  assert.equal(modelZenToday.zenZoneSummary.today.count, 1);
  const layZenToday = Layout.computeLayout(modelZenToday, "topic", {
    zenMode: true,
    zenTopicKeys: zenKeys,
    activeZoneId: "today",
  });
  assert.deepEqual(layZenToday.sheepNodes.map((n) => n.key), ["今日研发任务"]);
});

test("5. Full app.js boot, /api/super/today fetch, zone bar '今日' pill, T toggle & friendly empty state", async () => {
  const staticDir = path.join(ROOT, "static");
  const html = fs.readFileSync(path.join(staticDir, "index.html"), "utf8");
  const appJs = fs.readFileSync(path.join(staticDir, "app.js"), "utf8");
  const scriptMatches = [...html.matchAll(/<script\s+src="\.\/([^"]+)"/g)].map((m) => m[1]);
  const idMatches = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);

  // Strict CSP & static hygiene guards
  assert.ok(!html.includes("style="), "index.html must contain zero inline styles");
  assert.ok(html.includes('<span class="kbd">T</span> 今日'), "footer legend must mention T 今日 shortcut");
  const rzbStart = appJs.indexOf("function renderZoneBar(model)");
  const rzbEnd = appJs.indexOf("function setActiveZone(", rzbStart);
  const rzbSrc = appJs.slice(rzbStart, rzbEnd);
  assert.ok(!rzbSrc.includes(".style."), "renderZoneBar must stay inline-style free");
  assert.ok(!rzbSrc.includes("innerHTML"), "renderZoneBar must stay innerHTML free");

  class FakeClassList {
    constructor() { this.set = new Set(); }
    add(...xs) { xs.forEach((x) => this.set.add(x)); }
    remove(...xs) { xs.forEach((x) => this.set.delete(x)); }
    toggle(x, f) {
      if (f === undefined) {
        if (this.set.has(x)) { this.set.delete(x); return false; }
        this.set.add(x); return true;
      }
      if (f) this.set.add(x); else this.set.delete(x);
      return Boolean(f);
    }
    contains(x) { return this.set.has(x); }
  }

  function makeEl(tag, id, noParent) {
    const listeners = new Map();
    return {
      tagName: (tag || "DIV").toUpperCase(),
      nodeType: 1,
      id: id || "",
      className: "",
      classList: new FakeClassList(),
      dataset: {},
      style: { setProperty() {}, removeProperty() {}, getPropertyValue() { return ""; } },
      attributes: {},
      children: [],
      textContent: "",
      innerHTML: "",
      value: "",
      checked: false,
      hidden: false,
      disabled: false,
      width: 1200,
      height: 800,
      clientWidth: 1200,
      clientHeight: 800,
      scrollWidth: 1200,
      scrollHeight: 800,
      scrollTop: 0,
      scrollLeft: 0,
      offsetWidth: 100,
      offsetHeight: 30,
      parentElement: noParent ? null : makeEl("div", "", true),
      addEventListener(k, fn) {
        if (!listeners.has(k)) listeners.set(k, []);
        listeners.get(k).push(fn);
      },
      removeEventListener() {},
      click() {
        for (const fn of (listeners.get("click") || [])) {
          fn({ type: "click", target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} });
        }
      },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k] ?? null; },
      removeAttribute(k) { delete this.attributes[k]; },
      hasAttribute(k) { return k in this.attributes; },
      appendChild(c) { this.children.push(c); return c; },
      append(...cs) { this.children.push(...cs); },
      prepend(...cs) { this.children.unshift(...cs); },
      removeChild(c) { return c; },
      remove() {},
      replaceChildren(...cs) { this.children = cs; },
      insertBefore(c) { this.children.push(c); return c; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      closest() { return null; },
      focus() {},
      blur() {},
      scrollIntoView() {},
      getBoundingClientRect() { return { left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, x: 0, y: 0 }; },
      getContext() {
        return new Proxy({}, {
          get(_t, p) {
            if (p === "measureText") return () => ({ width: 20 });
            if (p === "createLinearGradient" || p === "createRadialGradient") return () => ({ addColorStop() {} });
            return () => {};
          },
        });
      },
      toDataURL() { return "data:image/png;base64,"; },
      setPointerCapture() {},
      releasePointerCapture() {},
    };
  }

  const elMap = new Map();
  for (const id of idMatches) elMap.set(id, makeEl("div", id));
  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
    clear: () => mem.clear(),
  };

  let lastEs = null;
  class FakeEventSource {
    constructor(url) { this.url = url; this.listeners = {}; lastEs = this; }
    addEventListener(k, fn) { (this.listeners[k] ||= []).push(fn); }
    emit(k, ev) { for (const fn of (this.listeners[k] || [])) fn(ev); }
    close() {}
  }

  const winListeners = new Map();
  const docListeners = new Map();
  const consoleErrors = [];
  const timers = [];
  let todayApiPayload = {
    date: Zones.formatLocalYMD(new Date()),
    is_today: true,
    recent: [],
    done: [],
    remaining_timers: [],
    stats: { recent_count: 0, done_count: 0 },
  };
  let todayFetchCount = 0;

  const sandbox = {
    console: {
      log() {}, warn() {}, info() {}, debug() {},
      error: (...args) => consoleErrors.push(args.map((a) => (a && a.stack) ? a.stack : String(a)).join(" ")),
    },
    setTimeout: (fn, ms) => {
      // Do not rush the midnight timer into firing during the 80ms test!
      if (Number(ms) > 60_000) return 999999;
      const id = setTimeout(fn, Math.min(Number(ms) || 0, 40));
      timers.push(id);
      return id;
    },
    clearTimeout: (id) => { if (id !== 999999) clearTimeout(id); },
    setInterval: () => 1,
    clearInterval() {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    performance: { now: () => Date.now() },
    Date, Math, JSON, Object, Array, Map, Set, RegExp, Error, TypeError, ReferenceError,
    Number, String, Boolean, Promise, URL, URLSearchParams, Intl,
    Event: class { constructor(t) { this.type = t; } },
    CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
    AbortController: globalThis.AbortController,
    navigator: { userAgent: "Mozilla/5.0", language: "zh-CN", clipboard: { writeText: async () => {} } },
    location: { href: "http://127.0.0.1:7788/plugins/collie-pasture/", pathname: "/plugins/collie-pasture/", origin: "http://127.0.0.1:7788", search: "", hash: "" },
    localStorage: fakeStorage,
    sessionStorage: fakeStorage,
    devicePixelRatio: 1,
    innerWidth: 1440,
    innerHeight: 900,
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    ResizeObserver: class { observe() {} disconnect() {} },
    IntersectionObserver: class { observe() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    EventSource: FakeEventSource,
    Image: class { set src(_v) {} },
    Audio: class { play() { return Promise.resolve(); } pause() {} },
    fetch: async (url) => {
      const s = String(url);
      if (s.includes("api/super/today")) {
        todayFetchCount += 1;
        return {
          ok: true,
          status: 200,
          headers: { get: (k) => (String(k).toLowerCase() === "etag" ? '"today-v1"' : null) },
          json: async () => todayApiPayload,
        };
      }
      if (s.includes("api/config")) {
        return { ok: true, status: 200, json: async () => ({ default_view: "topic" }) };
      }
      if (s.includes("api/skins")) {
        return { ok: true, status: 200, json: async () => ({ skins: [] }) };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
    },
    addEventListener(k, fn) {
      if (!winListeners.has(k)) winListeners.set(k, []);
      winListeners.get(k).push(fn);
    },
    removeEventListener() {},
    dispatchEvent() {},
    document: {
      readyState: "complete",
      hidden: false,
      activeElement: makeEl("canvas", "pasture-canvas", true),
      documentElement: makeEl("html", "", true),
      head: makeEl("head", "", true),
      body: makeEl("body", "", true),
      getElementById: (id) => elMap.get(id) || null,
      createElement: (tag) => makeEl(tag),
      createElementNS: (_ns, tag) => makeEl(tag),
      createTextNode: (t) => ({ nodeType: 3, textContent: t }),
      createDocumentFragment: () => makeEl("frag"),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener(k, fn) {
        if (!docListeners.has(k)) docListeners.set(k, []);
        docListeners.get(k).push(fn);
      },
      removeEventListener() {},
      fonts: { ready: Promise.resolve() },
    },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  try {
    for (const scriptName of scriptMatches) {
      const code = fs.readFileSync(path.join(staticDir, scriptName), "utf8");
      vm.runInContext(code, sandbox, { filename: scriptName });
    }
    await new Promise((r) => setTimeout(r, 80));

    assert.ok(todayFetchCount >= 1, "store.start() must fetch ../../api/super/today");

    // 1. Emit SSE super with ONLY yesterday's topic -> Today has 0 topics, shows friendly empty state!
    const yesterdayIso = new Date(Date.now() - 36 * 3600 * 1000).toISOString();
    lastEs.emit("open", {});
    lastEs.emit("super", {
      data: JSON.stringify({
        chat_revision: 1,
        router: { alive: true, status: "done" },
        entries: [],
        topics: [
          { topic: "昨日巡检记录", latest_at: yesterdayIso, preview: "昨天已完成" },
        ],
        workers: [],
        pending: [],
      }),
    });
    lastEs.emit("state", { data: JSON.stringify({ workers: [], tasks: [] }) });
    await new Promise((r) => setTimeout(r, 80));

    const zoneScroll = elMap.get("zone-bar-scroll");
    const todayPill = zoneScroll.children.find((el) => el.dataset?.zoneId === "today");
    assert.ok(todayPill, "zone-bar must render '今日' pill");
    assert.ok(todayPill.className.includes("is-today"));

    // Click '今日' pill -> switches activeZoneId to 'today' and displays friendly empty hint
    todayPill.click();
    assert.equal(sandbox.__colliePasture.getActiveZoneId(), "today");
    const zoneEmptyHint = elMap.get("zone-empty-hint");
    assert.equal(zoneEmptyHint.classList.contains("hidden"), false, "empty Today space must show friendly empty hint");
    assert.equal(zoneEmptyHint.classList.contains("is-today-empty"), true);
    const emptyText = elMap.get("zone-empty-text").children.map((c) => c.textContent).join("");
    assert.ok(emptyText.includes("今日草原风和日丽") && emptyText.includes("N"), `unexpected Today empty copy: ${emptyText}`);

    // 2. New topic arrives today -> empty hint disappears automatically & Today count increments to 1
    const nowIso = new Date().toISOString();
    lastEs.emit("super", {
      data: JSON.stringify({
        chat_revision: 2,
        router: { alive: true, status: "done" },
        entries: [],
        topics: [
          { topic: "今日新话题", latest_at: nowIso, preview: "刚刚发起" },
          { topic: "昨日巡检记录", latest_at: yesterdayIso, preview: "昨天已完成" },
        ],
        workers: [],
        pending: [],
      }),
    });
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(zoneEmptyHint.classList.contains("hidden"), true, "empty hint must hide once a today topic arrives");
    assert.equal(sandbox.__pastureDebug.getZoneState().todaySummary.count, 1);

    // 3. Pressing bare 't' toggles out of Today back to 'all', and pressing 't' again returns to 'today'
    const keyHandlers = [...(winListeners.get("keydown") || []), ...(docListeners.get("keydown") || [])];
    assert.ok(keyHandlers.length > 0, "app.js must register keydown listener");
    const fireKey = (props) => {
      const ev = {
        type: "keydown",
        target: sandbox.document.activeElement,
        defaultPrevented: false,
        isComposing: false,
        keyCode: 0,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        preventDefault() { this.defaultPrevented = true; },
        ...props,
      };
      for (const fn of keyHandlers) fn(ev);
      return ev;
    };

    const evOff = fireKey({ key: "t", code: "KeyT" });
    assert.equal(evOff.defaultPrevented, true);
    assert.equal(sandbox.__colliePasture.getActiveZoneId(), "all");

    const evOn = fireKey({ key: "T", code: "KeyT" });
    assert.equal(evOn.defaultPrevented, true);
    assert.equal(sandbox.__colliePasture.getActiveZoneId(), "today");

    assert.deepEqual(consoleErrors, [], `Boot + Today space flow must produce zero console errors, got: ${consoleErrors.join(" | ")}`);
  } finally {
    for (const id of timers) clearTimeout(id);
  }
});

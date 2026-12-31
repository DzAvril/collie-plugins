import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

const SettingsMod = require(path.join(ROOT, "static/settings.js"));
const CameraMod = require(path.join(ROOT, "static/camera.js"));
const LayoutMod = require(path.join(ROOT, "static/layout.js"));
const SoundMod = require(path.join(ROOT, "static/sound.js"));

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    _map: map,
  };
}

function makeFakeElement(tag, ownerDoc) {
  const attrs = new Map();
  const listeners = new Map();
  const classSet = new Set();
  const el = {
    tagName: String(tag || "div").toUpperCase(),
    ownerDocument: ownerDoc || null,
    id: "",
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
    selected: false,
    rows: 1,
    min: "",
    max: "",
    step: "",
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
    get scrollHeight() { return 480; },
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
      const e = typeof ev === "string" ? { type: ev, target: el, isTrusted: true, preventDefault() {}, stopPropagation() {} } : ev;
      if (!e.target) e.target = el;
      const list = listeners.get(e.type) || [];
      for (const fn of list.slice()) fn(e);
    },
    click(opts) {
      this.dispatchEvent({ type: "click", target: this, isTrusted: true, preventDefault() {}, stopPropagation() {}, ...(opts || {}) });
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
    focus() {
      if (el.ownerDocument) el.ownerDocument.activeElement = el;
    },
    blur() {},
    getBoundingClientRect() {
      return { left: 100, top: 100, right: 560, bottom: 520, width: 460, height: 420 };
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      const out = [];
      const matchSingle = (node, s) => {
        if (!node || !node.tagName) return false;
        if (s.startsWith("#")) return node.id === s.slice(1);
        if (s.startsWith(".")) return Boolean(node.classList && node.classList.contains(s.slice(1)));
        const attrM = s.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
        if (attrM) {
          const k = attrM[1];
          const v = attrM[2];
          if (k.startsWith("data-")) {
            const dk = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
            if (!(dk in (node.dataset || {}))) return false;
            return v === undefined ? true : String(node.dataset[dk]) === v;
          }
          const got = node.getAttribute(k);
          if (got === null) return false;
          return v === undefined ? true : got === v;
        }
        return node.tagName.toLowerCase() === s.toLowerCase();
      };
      const parts = String(sel).split(",").map((x) => x.trim()).filter(Boolean);
      const walk = (node) => {
        for (const ch of (node.children || [])) {
          if (parts.some((p) => matchSingle(ch, p))) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    },
  };
  return el;
}

function makeFakeDoc() {
  const docListeners = new Map();
  const doc = {
    hidden: false,
    activeElement: null,
    createElement(tag) { return makeFakeElement(tag, doc); },
    createElementNS(_ns, tag) { return makeFakeElement(tag, doc); },
    createTextNode(t) { return { nodeType: 3, textContent: String(t || ""), parentNode: null }; },
    createDocumentFragment() {
      return { _isFrag: true, children: [], appendChild(c) { this.children.push(c); return c; } };
    },
    getElementById: () => null,
    addEventListener(ev, fn) {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
    removeEventListener(ev, fn) {
      const list = docListeners.get(ev);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
  };
  doc.body = makeFakeElement("body", doc);
  return doc;
}

function loadScript(relPath, sandbox) {
  const code = fs.readFileSync(path.join(ROOT, relPath), "utf8");
  vm.runInContext(code, sandbox, { filename: relPath });
}

function createDrawerHarness({ initialSuperSnap, settingsStorage, actionsOverrides }) {
  const storage = settingsStorage || createMemoryStorage();
  const fakeDocument = makeFakeDoc();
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
    URL,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: (fn) => { try { fn(); } catch (_) {} return 1; },
    cancelAnimationFrame: () => {},
    localStorage: storage,
    sessionStorage: createMemoryStorage(),
    document: fakeDocument,
    window: null,
    addEventListener() {},
    removeEventListener() {},
    getSelection: () => null,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  loadScript("static/store.js", sandbox);
  loadScript("static/markdown.js", sandbox);
  loadScript("static/settings.js", sandbox);
  loadScript("static/drawer.js", sandbox);

  const StoreMod = sandbox.ColliePastureStore;
  const DrawerMod = sandbox.ColliePastureDrawer;
  const SetMod = sandbox.ColliePastureSettings;

  const settings = SetMod.createSettingsManager({ storage });
  const liveStore = StoreMod.createLiveStore({ storage });
  liveStore.state.superSnap = initialSuperSnap;
  liveStore.recompute("init");

  const root = fakeDocument.createElement("div");
  const titleEl = fakeDocument.createElement("h2");
  const subEl = fakeDocument.createElement("div");
  const extraEl = fakeDocument.createElement("span");
  const agentsEl = fakeDocument.createElement("div");
  const bodyEl = fakeDocument.createElement("div");
  const footEl = fakeDocument.createElement("div");
  const closeBtn = fakeDocument.createElement("button");
  const arrowEl = fakeDocument.createElement("div");
  root.append(titleEl, subEl, extraEl, agentsEl, bodyEl, footEl, closeBtn, arrowEl);

  const calls = { whistleSay: [], pickDecision: [], replyDecision: [], markTopicRead: [], toasts: [] };
  const actions = {
    whistleSay: async (_ev, payload) => { calls.whistleSay.push(payload); return { ok: true }; },
    pickDecision: async (_ev, card, idx, opts) => { calls.pickDecision.push({ card, idx, opts }); return { ok: true }; },
    replyDecision: async (_ev, card, text, opts) => { calls.replyDecision.push({ card, text, opts }); return { ok: true }; },
    dismissCard: async () => ({ ok: true }),
    fetchTopicView: async () => null,
    markTopicRead: async (topicKey, cursor) => { calls.markTopicRead.push({ topicKey, cursor }); },
    ...(actionsOverrides || {}),
  };

  const drawer = DrawerMod.createDrawer({
    root,
    titleEl,
    subEl,
    extraEl,
    agentsEl,
    bodyEl,
    footEl,
    closeBtn,
    arrowEl,
    store: liveStore,
    actions,
    settings,
    toast(msg, isErr) { calls.toasts.push({ msg, isErr: Boolean(isErr) }); },
    onClose() {},
  });

  liveStore.subscribe(() => drawer.refreshIfOpen());
  settings.subscribe(() => drawer.applySettings());

  return { DrawerMod, settings, liveStore, drawer, root, extraEl, bodyEl, footEl, calls, storage };
}

test("Settings schema, persistence, legacy migration, fault tolerance, reset & extensibility", () => {
  // 1. Fresh defaults + no pure-positive zero-tradeoff switches (e.g. auto-focus)
  const mem1 = createMemoryStorage();
  const mgr1 = SettingsMod.createSettingsManager({ storage: mem1 });
  const defaults = mgr1.getAll();
  assert.equal(defaults.hideDrawerActivity, false);
  assert.equal(defaults.autoCloseDrawerAfterAction, false);
  assert.equal(defaults.autoMarkRead, true);
  assert.equal(defaults.activitySortMode, "activity");
  assert.equal(defaults.autoPenIdleMs, 6 * 3600 * 1000);
  assert.equal(defaults.skin, "pasture");
  assert.equal(defaults.weatherMode, "auto");
  assert.equal(defaults.ecoMode, false);
  assert.equal(defaults.showMinimap, true);
  assert.equal(defaults.defaultZoom, "comfort");
  assert.equal(defaults.hideLabels, false);
  assert.equal(defaults.bgmEnabled, false);
  assert.equal(defaults.bgmVolume, 100);
  assert.equal(defaults.bgmLoopMode, "playlist");
  assert.equal(defaults.sfxEnabled, false);
  assert.equal(defaults.sfxVolume, 100);
  assert.equal(defaults.notifyOnlyOnTaskFinish, false);
  assert.equal(mgr1.isDefault(), true);
  assert.equal(mgr1.getRegistry().some((d) => /focus/i.test(d.key)), false, "Auto-focus must NOT be exposed as a setting");

  // 2. Persist & reload from versioned envelope
  const events = [];
  mgr1.subscribe((ev) => events.push(ev));
  assert.equal(mgr1.set("hideDrawerActivity", true), true);
  assert.equal(mgr1.set("autoCloseDrawerAfterAction", true), true);
  assert.equal(mgr1.set("bgmVolume", 52), true); // snaps to step 5 -> 50
  assert.equal(mgr1.get("bgmVolume"), 50);
  assert.equal(mgr1.isDefault(), false);
  assert.equal(mgr1.getModifiedKeys().length, 3);
  assert.equal(events.length, 3);

  const rawSaved = JSON.parse(mem1.getItem(SettingsMod.STORAGE_KEY));
  assert.equal(rawSaved.schemaVersion, SettingsMod.SCHEMA_VERSION);
  assert.equal(rawSaved.values.hideDrawerActivity, true);
  assert.equal(rawSaved.values.bgmVolume, 50);

  const mgrReload = SettingsMod.createSettingsManager({ storage: mem1 });
  assert.equal(mgrReload.get("hideDrawerActivity"), true);
  assert.equal(mgrReload.get("autoCloseDrawerAfterAction"), true);
  assert.equal(mgrReload.get("bgmVolume"), 50);

  // 3. Reset restores defaults immediately and notifies subscribers
  const resetEvents = [];
  mgrReload.subscribe((ev) => resetEvents.push(ev));
  const changed = mgrReload.reset();
  assert.ok(changed.includes("hideDrawerActivity"));
  assert.ok(changed.includes("autoCloseDrawerAfterAction"));
  assert.ok(changed.includes("bgmVolume"));
  assert.equal(mgrReload.isDefault(), true);
  assert.equal(mgrReload.get("hideDrawerActivity"), false);
  assert.equal(mgrReload.get("bgmVolume"), 100);
  assert.equal(resetEvents.length, 1);
  assert.equal(resetEvents[0].source, "reset");

  // 4. Legacy key migration when unified key is absent
  const legacyMem = createMemoryStorage({
    "collie.pasture.effects": "0",
    "collie.pasture.hideLabels": "1",
    "collie.pasture.skin": "shanshui",
    "collie.pasture.sound": "1",
    "collie.pasture.bgm": "1",
    "collie.pasture.bgmLoop": "single",
    "collie.pasture.autoPenIdleMs": String(3600 * 1000),
  });
  const mgrLegacy = SettingsMod.createSettingsManager({ storage: legacyMem });
  assert.equal(mgrLegacy.get("ecoMode"), true);
  assert.equal(mgrLegacy.get("hideLabels"), true);
  assert.equal(mgrLegacy.get("skin"), "shanshui");
  assert.equal(mgrLegacy.get("sfxEnabled"), true);
  assert.equal(mgrLegacy.get("bgmEnabled"), true);
  assert.equal(mgrLegacy.get("bgmLoopMode"), "single");
  assert.equal(mgrLegacy.get("autoPenIdleMs"), 3600 * 1000);

  // 5. Schema/version fault tolerance (corrupt JSON, future version, invalid enum/types, unknown keys)
  const corruptMem = createMemoryStorage({ [SettingsMod.STORAGE_KEY]: "{not-valid-json" });
  const mgrCorrupt = SettingsMod.createSettingsManager({ storage: corruptMem });
  assert.equal(mgrCorrupt.isDefault(), true);

  const weirdMem = createMemoryStorage({
    [SettingsMod.STORAGE_KEY]: JSON.stringify({
      schemaVersion: 99,
      values: {
        hideDrawerActivity: "true",
        weatherMode: "meteor-shower-invalid",
        bgmVolume: 999,
        sfxVolume: -50,
        defaultZoom: "ultra-invalid",
        unknownFutureKey: "keep-calm",
      },
    }),
  });
  const mgrWeird = SettingsMod.createSettingsManager({ storage: weirdMem });
  assert.equal(mgrWeird.get("hideDrawerActivity"), true);
  assert.equal(mgrWeird.get("weatherMode"), "auto");
  assert.equal(mgrWeird.get("bgmVolume"), 100);
  assert.equal(mgrWeird.get("sfxVolume"), 0);
  assert.equal(mgrWeird.get("defaultZoom"), "comfort");
  assert.equal(mgrWeird.get("unknownFutureKey"), undefined);

  // 6. Extensibility: dynamically register a future setting
  mgrWeird.register({
    key: "compactCards",
    section: "drawer",
    type: "boolean",
    label: "紧凑卡片",
    defaultValue: false,
    normalize: (v) => Boolean(v),
  });
  assert.equal(mgrWeird.get("compactCards"), false);
  mgrWeird.set("compactCards", true);
  assert.equal(mgrWeird.get("compactCards"), true);
});

test("Settings modal UI: renders 3 sections, toggles immediately, backdrop closes, reset works", () => {
  const doc = makeFakeDoc();
  const root = doc.createElement("div");
  root.className = "settings-backdrop hidden";
  const triggerBtn = doc.createElement("button");
  const mem = createMemoryStorage();
  const manager = SettingsMod.createSettingsManager({ storage: mem });

  let resetNotified = 0;
  const modal = SettingsMod.createSettingsModal({
    root,
    manager,
    triggerBtn,
    onReset: () => { resetNotified += 1; },
  });

  assert.equal(modal.isOpen(), false);
  modal.open();
  assert.equal(modal.isOpen(), true);
  assert.equal(root.classList.contains("hidden"), false);
  assert.equal(triggerBtn.getAttribute("aria-expanded"), "true");

  // Renders all 3 sections
  const sections = root.querySelectorAll(".settings-section");
  assert.equal(sections.length, 3);
  assert.deepEqual(sections.map((s) => s.dataset.section), ["drawer", "scene", "audio"]);

  // Toggle hideDrawerActivity switch inside modal -> immediate effect in manager
  const hideSwitch = root.querySelector('[data-setting-control="hideDrawerActivity"]');
  assert.ok(hideSwitch);
  assert.equal(hideSwitch.getAttribute("aria-checked"), "false");
  hideSwitch.click();
  assert.equal(manager.get("hideDrawerActivity"), true);
  assert.equal(hideSwitch.getAttribute("aria-checked"), "true");

  // Volume slider disabled while BGM is off, enabled once BGM switch clicked
  const bgmVolRange = root.querySelector('[data-setting-control="bgmVolume"]');
  const bgmSwitch = root.querySelector('[data-setting-control="bgmEnabled"]');
  assert.equal(bgmVolRange.disabled, true);
  bgmSwitch.click();
  assert.equal(manager.get("bgmEnabled"), true);
  assert.equal(bgmVolRange.disabled, false);

  // Reset button enabled when modified -> click restores all defaults
  const resetBtn = root.querySelector("#settings-reset-btn");
  assert.equal(resetBtn.disabled, false);
  resetBtn.click();
  assert.equal(manager.isDefault(), true);
  assert.equal(resetBtn.disabled, true);
  assert.equal(resetNotified, 1);

  // Clicking backdrop closes modal
  root.dispatchEvent({ type: "click", target: root });
  assert.equal(modal.isOpen(), false);
  assert.equal(root.classList.contains("hidden"), true);
  assert.equal(triggerBtn.getAttribute("aria-expanded"), "false");
});

test("Drawer hideDrawerActivity: distinguishes real dialogue vs activity, preserves pending approvals, toggles live", () => {
  const now = Date.now();
  const entries = [
    { id: "e1", role: "user", topic: "T1", text: "帮我查一下日志", at: new Date(now - 50_000).toISOString() },
    { id: "e2", role: "event", topic: "T1", text: "worker w1 started", at: new Date(now - 40_000).toISOString() },
    { id: "e3", role: "worker", worker: "w1", topic: "T1", text: "运行 bash 排查", at: new Date(now - 30_000).toISOString() },
    { id: "e4", role: "system", topic: "T1", text: "状态变更为 working", at: new Date(now - 20_000).toISOString() },
    { id: "e5", role: "collie", topic: "T1", text: "已定位到根因，请拍板方案", options: ["方案A", "方案B"], at: new Date(now - 10_000).toISOString() },
    { id: "e6", role: "event", topic: "T1", text: "阻塞审批卡片", options: ["批准"], at: new Date(now - 5_000).toISOString() },
  ];

  const { DrawerMod, settings, drawer, bodyEl } = createDrawerHarness({
    initialSuperSnap: {
      router: { alive: true, status: "idle" },
      topics: [
        { topic: "T1", root_id: "r1", latest_at: new Date(now - 5_000).toISOString() },
        { topic: "OnlyAct", root_id: "r2", latest_at: new Date(now - 5_000).toISOString() },
      ],
      entries: [
        ...entries,
        { id: "e20", role: "event", topic: "OnlyAct", text: "worker spawned", at: new Date(now - 10_000).toISOString() },
        { id: "e21", role: "system", topic: "OnlyAct", text: "worker finished", at: new Date(now - 5_000).toISOString() },
      ],
      pending: [
        { id: "e5", entry_id: "e5", topic: "T1", summary: "请拍板", options: ["方案A", "方案B"] },
        { id: "e6", entry_id: "e6", topic: "T1", summary: "阻塞审批", options: ["批准"] },
      ],
      workers: [],
    },
  });

  // Pure classifier assertions
  assert.equal(DrawerMod.isDrawerActivityEntry({ id: "e1", role: "user", text: "hi" }), false);
  assert.equal(DrawerMod.isDrawerActivityEntry({ id: "e5", role: "collie", text: "hi" }), false);
  assert.equal(DrawerMod.isDrawerActivityEntry({ id: "e2", role: "event", text: "started" }), true);
  assert.equal(DrawerMod.isDrawerActivityEntry({ id: "e3", role: "worker", worker: "w1", text: "log" }), true);
  assert.equal(DrawerMod.isDrawerActivityEntry({ id: "e4", role: "system", text: "sys" }), true);
  assert.equal(DrawerMod.isDrawerActivityEntry({ id: "e9", text: "no role" }), true);
  assert.equal(DrawerMod.isDrawerActivityEntry({ id: "e10", role: "collie", kind: "activity", text: "act" }), true);
  // Active pending card is NEVER hidden even if role is "event"
  assert.equal(DrawerMod.isDrawerActivityEntry({ id: "e6", role: "event", text: "approve" }, new Set(["e6"])), false);

  // Open T1 with hideDrawerActivity = false -> all 6 entries rendered
  drawer.open("topic", "T1");
  let feed = bodyEl.querySelector(".chat-feed");
  assert.equal(feed.querySelectorAll(".chat-msg").length, 6);

  // Toggle hideDrawerActivity ON live -> immediately hides e2/e3/e4, keeps e1 (user), e5 (collie), e6 (active pending!)
  settings.set("hideDrawerActivity", true);
  const shownIds = feed.querySelectorAll(".chat-msg").map((n) => n.dataset.entryId);
  assert.deepEqual(shownIds, ["e1", "e5", "e6"]);

  // Toggle hideDrawerActivity OFF live -> immediately restores all 6 entries
  settings.set("hideDrawerActivity", false);
  assert.equal(feed.querySelectorAll(".chat-msg").length, 6);

  // Topic with ONLY activity entries shows hidden hint when enabled, restores when disabled
  drawer.open("topic", "OnlyAct");
  feed = bodyEl.querySelector(".chat-feed");
  assert.equal(feed.querySelectorAll(".chat-msg").length, 2);
  settings.set("hideDrawerActivity", true);
  assert.equal(feed.querySelectorAll(".chat-msg").length, 0);
  assert.ok(feed.querySelector(".chat-msg-activity-hidden-hint"));
  settings.set("hideDrawerActivity", false);
  assert.equal(feed.querySelectorAll(".chat-msg").length, 2);
});

test("Drawer autoCloseDrawerAfterAction: closes after reply/decision when enabled, stays open when disabled or on failure", async () => {
  const now = Date.now();
  let failNextSay = false;
  let failNextPick = false;

  const { settings, drawer, bodyEl, footEl, calls } = createDrawerHarness({
    initialSuperSnap: {
      router: { alive: true, status: "idle" },
      topics: [{ topic: "T2", root_id: "r2", latest_at: new Date(now - 5_000).toISOString() }],
      entries: [
        { id: "e10", role: "user", topic: "T2", text: "准备发布", at: new Date(now - 20_000).toISOString() },
        { id: "e11", role: "collie", topic: "T2", text: "是否立即发布？", options: ["立即发布", "暂缓"], at: new Date(now - 10_000).toISOString() },
      ],
      pending: [
        { id: "e11", entry_id: "e11", topic: "T2", summary: "是否立即发布？", options: ["立即发布", "暂缓"] },
      ],
      workers: [],
    },
    actionsOverrides: {
      whistleSay: async (_ev, payload) => {
        if (failNextSay) throw new Error("network error");
        calls.whistleSay.push(payload);
        return { ok: true };
      },
      pickDecision: async (_ev, card, idx, opts) => {
        if (failNextPick) throw new Error("submit failed");
        calls.pickDecision.push({ card, idx, opts });
        return { ok: true };
      },
    },
  });

  // 1. Default autoCloseDrawerAfterAction = false -> sending reply stays open
  drawer.open("topic", "T2");
  let ta = footEl.querySelector(".reply-textarea");
  let form = footEl.querySelector(".reply-composer");
  ta.value = "先跑回归测试";
  form.querySelector(".reply-send-btn").dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.whistleSay.length, 1);
  assert.equal(drawer.isOpen(), true, "Drawer must remain open when autoCloseDrawerAfterAction is false");

  // 2. Enable autoCloseDrawerAfterAction = true -> sending reply auto-closes drawer
  settings.set("autoCloseDrawerAfterAction", true);
  ta.value = "确认发送后关闭";
  form.querySelector(".reply-send-btn").dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.whistleSay.length, 2);
  assert.equal(drawer.isOpen(), false, "Drawer must auto-close after successful reply");

  // 3. Failure on reply keeps drawer OPEN even when autoCloseDrawerAfterAction = true
  drawer.open("topic", "T2");
  ta = footEl.querySelector(".reply-textarea");
  form = footEl.querySelector(".reply-composer");
  failNextSay = true;
  ta.value = "会失败的回复";
  form.querySelector(".reply-send-btn").dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(drawer.isOpen(), true, "Drawer must stay open when reply fails");
  failNextSay = false;

  // 4. Failure on decision pick keeps drawer OPEN
  failNextPick = true;
  let optBtn = bodyEl.querySelector(".decision-opt-btn");
  assert.ok(optBtn);
  optBtn.click({ isTrusted: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(drawer.isOpen(), true, "Drawer must stay open when decision pick fails");
  failNextPick = false;

  // 5. Successful decision pick auto-closes drawer when autoCloseDrawerAfterAction = true
  optBtn = bodyEl.querySelector(".decision-opt-btn");
  optBtn.click({ isTrusted: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.pickDecision.length, 1);
  assert.equal(drawer.isOpen(), false, "Drawer must auto-close after successful decision pick");
});

test("Drawer autoMarkRead: disables automatic cursor advance when off and exposes manual mark-read button", () => {
  const now = Date.now();
  const { settings, liveStore, drawer, extraEl } = createDrawerHarness({
    initialSuperSnap: {
      router: { alive: true, status: "idle" },
      topics: [{ topic: "UnreadT", root_id: "rU", latest_at: new Date(now).toISOString() }],
      entries: [
        { id: "e500", role: "collie", topic: "UnreadT", text: "第一条已读", at: new Date(now - 60_000).toISOString() },
        { id: "e501", role: "collie", topic: "UnreadT", text: "第二条未读", at: new Date(now).toISOString() },
      ],
      workers: [],
    },
  });

  // Seed read cursor at e500 so e501 is unread
  liveStore.markTopicRead("UnreadT", now - 60_000, { maxEntryNum: 500, readMs: now - 60_000, clampToExplicit: true });
  let pen = liveStore.getModel().allPens.find((p) => p.key === "UnreadT");
  assert.equal(pen.hasUnread, true);

  // Disable autoMarkRead -> opening drawer must NOT mark read, and manual button is visible
  settings.set("autoMarkRead", false);
  drawer.open("topic", "UnreadT");
  pen = liveStore.getModel().allPens.find((p) => p.key === "UnreadT");
  assert.equal(pen.hasUnread, true, "Opening drawer with autoMarkRead=false must preserve unread state");

  const manualBtn = extraEl.querySelector(".topic-mark-read-btn");
  assert.ok(manualBtn);
  assert.equal(manualBtn.hidden, false);

  // Clicking manual button marks topic read immediately
  manualBtn.click();
  pen = liveStore.getModel().allPens.find((p) => p.key === "UnreadT");
  assert.equal(pen.hasUnread, false);
  assert.equal(manualBtn.hidden, true);
});

test("Scene & Audio subsystems: camera defaultZoomMode, layout activitySortMode, sound BGM/SFX volume scales", async () => {
  // 1. Camera defaultZoomMode: panorama < comfort < close
  const cam = CameraMod.createCamera();
  cam.setViewport(1440, 900);
  cam.setDefaultZoomMode("panorama");
  cam.fitWorld(false);
  const scalePanorama = cam.state.scale;

  cam.setDefaultZoomMode("comfort");
  cam.fitWorld(false);
  const scaleComfort = cam.state.scale;

  cam.setDefaultZoomMode("close");
  cam.fitWorld(false);
  const scaleClose = cam.state.scale;

  assert.ok(scalePanorama < scaleComfort, `Expected panorama (${scalePanorama}) < comfort (${scaleComfort})`);
  assert.ok(scaleComfort < scaleClose, `Expected comfort (${scaleComfort}) < close (${scaleClose})`);

  // 2. Layout activitySortMode: recent puts newer low-freq topic ahead of older high-freq/pinned topic
  const now = Date.now();
  const olderPinned = {
    key: "olderPinned",
    title: "olderPinned",
    state: "idle",
    pinned: true,
    hasUnread: true,
    unreadCount: 5,
    latestMsgMs: now - 30 * 60_000,
    entries: Array.from({ length: 12 }, (_, i) => ({
      id: `op${i}`,
      role: "collie",
      at: new Date(now - 30 * 60_000 - i * 1000).toISOString(),
    })),
  };
  const newerQuiet = {
    key: "newerQuiet",
    title: "newerQuiet",
    state: "idle",
    pinned: false,
    hasUnread: false,
    unreadCount: 0,
    latestMsgMs: now - 5_000,
    entries: [{ id: "nq1", role: "collie", at: new Date(now - 5_000).toISOString() }],
  };
  assert.ok(
    LayoutMod.compareTopicsByActivity(olderPinned, newerQuiet, now) < 0,
    "Activity mode ranks pinned+unread+high-freq topic ahead"
  );
  assert.ok(
    LayoutMod.compareTopicsByRecent(newerQuiet, olderPinned, now) < 0,
    "Recent mode ranks newest message topic strictly ahead"
  );

  // 3. Sound engine BGM & SFX volume scaling
  const createdAudio = [];
  const gainRecords = [];
  class FakeAudioCtx {
    constructor() {
      this.state = "running";
      this.currentTime = 0;
      this.destination = {};
    }
    resume() { return Promise.resolve(); }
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
      const rec = { peak: 0 };
      gainRecords.push(rec);
      return {
        gain: {
          setValueAtTime(v) { rec.peak = Math.max(rec.peak, v); },
          linearRampToValueAtTime(v) { rec.peak = Math.max(rec.peak, v); },
          exponentialRampToValueAtTime() {},
        },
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
  }

  const mem = createMemoryStorage();
  const engine = SoundMod.createSoundEngine({
    storage: mem,
    AudioContext: FakeAudioCtx,
    bgmFadeMs: 0,
    skinAudio: {
      preset: "shanshui",
      bgm: "./skins/demo/bgm.mp3",
      bgmVolume: 0.40,
    },
    createAudio: (url) => {
      const el = {
        src: url,
        loop: false,
        volume: 1,
        paused: true,
        addEventListener() {},
        removeEventListener() {},
        play() { this.paused = false; return Promise.resolve(); },
        pause() { this.paused = true; },
        load() {},
      };
      createdAudio.push(el);
      return el;
    },
  });

  engine.setBgmEnabled(true);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(engine.getBgmState().effectiveVolume, 0.4);
  assert.equal(createdAudio[0].volume, 0.4);
  engine.setBgmVolumeScale(0.5);
  assert.equal(engine.getBgmState().volumeScale, 0.5);
  assert.equal(engine.getBgmState().effectiveVolume, 0.2);
  assert.equal(createdAudio[0].volume, 0.2);

  // SFX volume scale: 1.0 -> 0.5 halves peak gain; 0.0 silences cleanly
  engine.setEnabled(true);
  gainRecords.length = 0;
  assert.equal(engine.playEvent("whistle", { force: true }), true);
  const fullPeak = Math.max(...gainRecords.map((g) => g.peak));
  assert.ok(fullPeak > 0.04);

  gainRecords.length = 0;
  engine.setSfxVolume(0.5);
  assert.equal(engine.playEvent("whistle", { force: true }), true);
  const halfPeak = Math.max(...gainRecords.map((g) => g.peak));
  assert.ok(Math.abs(halfPeak - fullPeak * 0.5) < 0.005, `Expected halfPeak (${halfPeak}) ≈ fullPeak/2 (${fullPeak * 0.5})`);

  gainRecords.length = 0;
  engine.setSfxVolume(0);
  engine.playEvent("whistle", { force: true });
  const zeroPeak = gainRecords.reduce((mx, g) => Math.max(mx, g.peak), 0);
  assert.equal(zeroPeak, 0, "sfxVolume=0 must silence SFX playback");
});

test("Settings notifyOnlyOnTaskFinish: schema, persistence, reset, modal toggle & notification routing", () => {
  const StoreMod = require(path.join(ROOT, "static/store.js"));
  const CreaturesMod = require(path.join(ROOT, "static/creatures.js"));

  // 1. Schema metadata in "audio" section, persistence & reset
  const mem = createMemoryStorage();
  const mgr = SettingsMod.createSettingsManager({ storage: mem });
  const def = mgr.getRegistry().find((d) => d.key === "notifyOnlyOnTaskFinish");
  assert.ok(def, "notifyOnlyOnTaskFinish must be registered in settings schema");
  assert.equal(def.section, "audio");
  assert.equal(def.type, "boolean");
  assert.equal(def.label, "仅 Agent 结束时通知");
  assert.ok(def.description.includes("单个 Agent 结束") && def.description.includes("待拍板"));
  assert.equal(def.defaultValue, false);
  assert.equal(mgr.get("notifyOnlyOnTaskFinish"), false);

  // Modal renders toggle under audio section and toggles immediately
  const doc = makeFakeDoc();
  const root = doc.createElement("div");
  root.className = "settings-backdrop hidden";
  const modal = SettingsMod.createSettingsModal({ root, manager: mgr });
  modal.open();
  const sw = root.querySelector('[data-setting-control="notifyOnlyOnTaskFinish"]');
  assert.ok(sw, "Modal must render switch for notifyOnlyOnTaskFinish");
  assert.equal(sw.getAttribute("aria-checked"), "false");
  sw.click();
  assert.equal(mgr.get("notifyOnlyOnTaskFinish"), true);
  assert.equal(sw.getAttribute("aria-checked"), "true");

  // Persists across reload & resets cleanly to false
  const mgrReload = SettingsMod.createSettingsManager({ storage: mem });
  assert.equal(mgrReload.get("notifyOnlyOnTaskFinish"), true);
  const resetChanged = mgrReload.reset();
  assert.ok(resetChanged.includes("notifyOnlyOnTaskFinish"));
  assert.equal(mgrReload.get("notifyOnlyOnTaskFinish"), false);

  // 2. Pure policy helpers: isTopicTaskInProgress & shouldNotifyTopicEvent
  const workingTopic = { key: "TWork", title: "TWork", state: "working", workingCount: 1, routerBusy: false, agents: [{ name: "w1", state: "working" }] };
  const idleTopic = { key: "TWork", title: "TWork", state: "idle", workingCount: 0, routerBusy: false, agents: [] };
  const attnTopic = { key: "TWork", title: "TWork", state: "attention", workingCount: 1, attentionTotal: 1, agents: [{ name: "w1", state: "working" }] };

  assert.equal(StoreMod.isTopicTaskInProgress(workingTopic), true);
  assert.equal(StoreMod.isTopicTaskInProgress(idleTopic), false);
  assert.equal(StoreMod.shouldNotifyTopicEvent({ eventType: "message", topic: workingTopic, notifyOnlyOnTaskFinish: true }), false);
  assert.equal(StoreMod.shouldNotifyTopicEvent({ eventType: "message", topic: workingTopic, notifyOnlyOnTaskFinish: true, hasCompletedAgent: true }), true);
  assert.equal(StoreMod.shouldNotifyTopicEvent({ eventType: "message", topic: workingTopic, notifyOnlyOnTaskFinish: true, isAgentFinishReport: true }), true);
  assert.equal(StoreMod.shouldNotifyTopicEvent({ eventType: "agent_complete", topic: workingTopic, notifyOnlyOnTaskFinish: true }), true);
  assert.equal(StoreMod.shouldNotifyTopicEvent({ eventType: "message", topic: workingTopic, notifyOnlyOnTaskFinish: false }), true);
  assert.equal(StoreMod.shouldNotifyTopicEvent({ eventType: "progress", topic: workingTopic, notifyOnlyOnTaskFinish: true }), false);
  assert.equal(StoreMod.shouldNotifyTopicEvent({ eventType: "progress", topic: workingTopic, notifyOnlyOnTaskFinish: false }), true);
  assert.equal(StoreMod.shouldNotifyTopicEvent({ eventType: "message", topic: idleTopic, notifyOnlyOnTaskFinish: true }), true);
  assert.equal(StoreMod.shouldNotifyTopicEvent({ eventType: "complete", topic: idleTopic, notifyOnlyOnTaskFinish: true }), true);
  assert.equal(StoreMod.shouldNotifyTopicEvent({ eventType: "attention", topic: attnTopic, notifyOnlyOnTaskFinish: true }), true);

  // 3. End-to-end tracker simulation across task lifecycle (intermediate -> decision -> completion -> live toggle)
  const now = Date.now();
  const makeModel = (superSnap) => StoreMod.computePastureModel({
    superSnap,
    stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
    nowMs: now,
  });

  const msgTracker = { initialized: false, knownEntryIds: new Set(), knownMaxByTopic: new Map(), knownMaxTsByTopic: new Map(), maxEntryNum: 0 };
  const attnTracker = { initialized: false, knownCardIds: new Set(), knownAgentNames: new Set() };

  // Tick 0: initial seed -> 0 notifications
  const m0 = makeModel({
    router: { alive: true, status: "idle" },
    topics: [{ topic: "TaskX", root_id: "rX", latest_at: new Date(now - 60_000).toISOString() }],
    entries: [
      { id: "e100", role: "collie", topic: "TaskX", text: "历史消息", at: new Date(now - 60_000).toISOString() },
    ],
    workers: [],
  });
  assert.equal(StoreMod.detectNewTopicMessages(msgTracker, m0, true, { notifyOnlyOnTaskFinish: true }).notifyEvents.length, 0);
  assert.equal(StoreMod.detectNewAttentionAlerts(attnTracker, m0, true), false);

  // Tick 1: Agent starts working & Router posts intermediate receipt e101 -> SILENCED when notifyOnlyOnTaskFinish = true!
  const m1 = makeModel({
    router: { alive: true, status: "working" },
    topics: [{ topic: "TaskX", root_id: "rX", latest_at: new Date(now - 40_000).toISOString() }],
    entries: [
      { id: "e100", role: "collie", topic: "TaskX", text: "历史消息", at: new Date(now - 60_000).toISOString() },
      { id: "e101", role: "collie", topic: "TaskX", text: "收到！已派 w1 处理中", at: new Date(now - 40_000).toISOString() },
      { id: "e102", role: "event", topic: "TaskX", text: "worker w1 started", at: new Date(now - 39_000).toISOString() },
    ],
    workers: [{ name: "w1", status: "working", kind: "claude", topic: "TaskX" }],
  });
  const r1 = StoreMod.detectNewTopicMessages(msgTracker, m1, true, { notifyOnlyOnTaskFinish: true });
  assert.equal(r1.notifyEvents.length, 0, "Intermediate receipt while Agent working must be silenced");
  assert.equal(r1.suppressedEvents.length, 1);
  assert.equal(r1.suppressedEvents[0].entryId, "e101");

  // Tick 2: Pending decision card e103 arrives while Agent still working -> MUST notify!
  const m2 = makeModel({
    router: { alive: true, status: "idle" },
    topics: [{ topic: "TaskX", root_id: "rX", latest_at: new Date(now - 25_000).toISOString() }],
    entries: [
      ...m1.allPens[0].entries,
      { id: "e103", role: "collie", topic: "TaskX", text: "请拍板方案", options: ["方案A", "方案B"], at: new Date(now - 25_000).toISOString() },
    ],
    pending: [{ id: "e103", entry_id: "e103", topic: "TaskX", summary: "请拍板方案", options: ["方案A", "方案B"] }],
    workers: [{ name: "w1", status: "working", kind: "claude", topic: "TaskX" }],
  });
  assert.equal(StoreMod.detectNewAttentionAlerts(attnTracker, m2, true), true, "Pending decision card must trigger alert even with notifyOnlyOnTaskFinish=true");
  const r2 = StoreMod.detectNewTopicMessages(msgTracker, m2, true, { notifyOnlyOnTaskFinish: true });
  assert.equal(r2.notifyEvents.length, 1);
  assert.equal(r2.notifyEvents[0].isAttention, true);

  // Tick 3: Agent finishes (working -> idle) & final result e104 arrives -> MUST notify!
  const prevStateMap = new Map([["TaskX", { state: "working" }]]);
  const m3 = makeModel({
    router: { alive: true, status: "idle" },
    topics: [{ topic: "TaskX", root_id: "rX", latest_at: new Date(now - 10_000).toISOString() }],
    entries: [
      ...m1.allPens[0].entries,
      { id: "e103", role: "collie", topic: "TaskX", text: "请拍板方案", options: ["方案A", "方案B"], at: new Date(now - 25_000).toISOString() },
      { id: "e104", role: "collie", topic: "TaskX", text: "全部完成，已验证通过！", at: new Date(now - 10_000).toISOString() },
    ],
    pending: [],
    workers: [],
  });
  const completedKeys = CreaturesMod.detectCompletedTopics(prevStateMap, m3.allPens);
  assert.deepEqual(completedKeys, ["TaskX"], "Task completion transition must fire celebration");
  const r3 = StoreMod.detectNewTopicMessages(msgTracker, m3, true, { notifyOnlyOnTaskFinish: true });
  assert.equal(r3.notifyEvents.length, 1, "Final message after task finishes must notify");
  assert.equal(r3.notifyEvents[0].entryId, "e104");

  // Tick 4: Older history pagination (e50) arrives -> MUST NOT trigger false notification!
  const m4 = makeModel({
    router: { alive: true, status: "idle" },
    topics: [{ topic: "TaskX", root_id: "rX", latest_at: new Date(now - 10_000).toISOString() }],
    entries: [
      { id: "e50", role: "collie", topic: "TaskX", text: "更早历史消息", at: new Date(now - 3600_000).toISOString() },
      ...m3.allPens[0].entries,
    ],
    workers: [],
  });
  const r4 = StoreMod.detectNewTopicMessages(msgTracker, m4, true, { notifyOnlyOnTaskFinish: false });
  assert.equal(r4.notifyEvents.length, 0, "Older paginated history must never trigger notification");

  // Tick 5: Toggle notifyOnlyOnTaskFinish OFF -> next intermediate progress message e105 notifies immediately (without replaying e101!)
  const m5 = makeModel({
    router: { alive: true, status: "working" },
    topics: [{ topic: "TaskX", root_id: "rX", latest_at: new Date(now).toISOString() }],
    entries: [
      ...m4.allPens[0].entries,
      { id: "e105", role: "collie", topic: "TaskX", text: "新一轮进度汇报", at: new Date(now).toISOString() },
    ],
    workers: [{ name: "w2", status: "working", kind: "claude", topic: "TaskX" }],
  });
  const r5 = StoreMod.detectNewTopicMessages(msgTracker, m5, true, { notifyOnlyOnTaskFinish: false });
  assert.equal(r5.notifyEvents.length, 1, "With notifyOnlyOnTaskFinish=false, intermediate message notifies immediately");
  assert.equal(r5.notifyEvents[0].entryId, "e105");
});

test("Settings notifyOnlyOnTaskFinish: multi-Agent partial completion notifies when ONE Agent finishes even while sibling Agents still run", () => {
  const StoreMod = require(path.join(ROOT, "static/store.js"));
  const CreaturesMod = require(path.join(ROOT, "static/creatures.js"));

  const baseNow = Date.now();
  const makeModel = (superSnap, nowMs) => StoreMod.computePastureModel({
    superSnap,
    stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
    nowMs,
  });

  const agentTracker = { initialized: false, seededAtMs: 0, workingAgents: new Map(), knownEndedAgents: new Set() };
  const msgTracker = { initialized: false, knownEntryIds: new Set(), knownMaxByTopic: new Map(), knownMaxTsByTopic: new Map(), pendingAgentFinishByTopic: new Map(), maxEntryNum: 0 };
  const attnTracker = { initialized: false, knownCardIds: new Set(), knownAgentNames: new Set() };

  // Tick 0: initial seed with an old archived barn worker -> 0 notifications
  const m0 = makeModel({
    router: { alive: true, status: "idle" },
    topics: [{ topic: "MultiT", root_id: "rM", latest_at: new Date(baseNow - 120_000).toISOString() }],
    entries: [
      { id: "e200", role: "collie", topic: "MultiT", text: "初始消息", at: new Date(baseNow - 120_000).toISOString() },
    ],
    workers: [
      { name: "old-hist-worker", status: "gone", ended: true, kind: "claude", topic: "MultiT", ended_at: new Date(baseNow - 3600_000).toISOString() },
    ],
  }, baseNow);
  assert.deepEqual(StoreMod.detectCompletedAgents(agentTracker, m0, true, { nowMs: baseNow }), []);
  assert.equal(StoreMod.detectNewTopicMessages(msgTracker, m0, true, { notifyOnlyOnTaskFinish: true, nowMs: baseNow }).notifyEvents.length, 0);
  assert.equal(StoreMod.detectNewAttentionAlerts(attnTracker, m0, true), false);

  // Tick 1: Two concurrent Agents (agent-a & agent-b) start working + Router sends dispatch receipt -> SILENT!
  const t1 = baseNow + 2_000;
  const m1 = makeModel({
    router: { alive: true, status: "working" },
    topics: [{ topic: "MultiT", root_id: "rM", latest_at: new Date(t1).toISOString() }],
    entries: [
      { id: "e200", role: "collie", topic: "MultiT", text: "初始消息", at: new Date(baseNow - 120_000).toISOString() },
      { id: "e201", role: "collie", topic: "MultiT", text: "收到！已并行派出 agent-a 和 agent-b", at: new Date(t1).toISOString() },
    ],
    workers: [
      { name: "agent-a", label: "代码修复", status: "working", kind: "claude", topic: "MultiT" },
      { name: "agent-b", label: "性能压测", status: "working", kind: "codex", topic: "MultiT" },
    ],
  }, t1);
  const c1 = StoreMod.detectCompletedAgents(agentTracker, m1, true, { nowMs: t1 });
  assert.equal(c1.length, 0);
  const r1 = StoreMod.detectNewTopicMessages(msgTracker, m1, true, { notifyOnlyOnTaskFinish: true, completedAgents: c1, nowMs: t1 });
  assert.equal(r1.notifyEvents.length, 0, "Dispatch receipt while both Agents are working must stay silent");
  assert.equal(r1.suppressedEvents.length, 1);

  // Tick 2: Mid-run progress update while BOTH Agents are still working -> SILENT!
  const t2 = baseNow + 6_000;
  const m2 = makeModel({
    ...m1.raw?.superSnap,
    router: { alive: true, status: "idle" },
    topics: [{ topic: "MultiT", root_id: "rM", latest_at: new Date(t2).toISOString() }],
    entries: [
      { id: "e200", role: "collie", topic: "MultiT", text: "初始消息", at: new Date(baseNow - 120_000).toISOString() },
      { id: "e201", role: "collie", topic: "MultiT", text: "收到！已并行派出 agent-a 和 agent-b", at: new Date(t1).toISOString() },
      { id: "e202", role: "collie", topic: "MultiT", text: "agent-a 正在定位日志，agent-b 正在跑压测", at: new Date(t2).toISOString() },
    ],
    workers: [
      { name: "agent-a", label: "代码修复", status: "working", kind: "claude", topic: "MultiT" },
      { name: "agent-b", label: "性能压测", status: "working", kind: "codex", topic: "MultiT" },
    ],
  }, t2);
  const c2 = StoreMod.detectCompletedAgents(agentTracker, m2, true, { nowMs: t2 });
  assert.equal(c2.length, 0);
  const r2 = StoreMod.detectNewTopicMessages(msgTracker, m2, true, { notifyOnlyOnTaskFinish: true, completedAgents: c2, nowMs: t2 });
  assert.equal(r2.notifyEvents.length, 0, "Intermediate progress while no Agent finished must stay silent");

  // Tick 3: agent-a FINISHES while agent-b is STILL working! (Topic stays state === "working")
  const t3 = baseNow + 12_000;
  const m3 = makeModel({
    router: { alive: true, status: "idle" },
    topics: [{ topic: "MultiT", root_id: "rM", latest_at: new Date(t3).toISOString() }],
    entries: [
      { id: "e200", role: "collie", topic: "MultiT", text: "初始消息", at: new Date(baseNow - 120_000).toISOString() },
      { id: "e201", role: "collie", topic: "MultiT", text: "收到！已并行派出 agent-a 和 agent-b", at: new Date(t1).toISOString() },
      { id: "e202", role: "collie", topic: "MultiT", text: "agent-a 正在定位日志，agent-b 正在跑压测", at: new Date(t2).toISOString() },
    ],
    workers: [
      { name: "agent-a", label: "代码修复", status: "done", ended: true, kind: "claude", topic: "MultiT", ended_at: new Date(t3).toISOString() },
      { name: "agent-b", label: "性能压测", status: "working", kind: "codex", topic: "MultiT" },
    ],
  }, t3);
  const pen3 = m3.allPens.find((p) => p.key === "MultiT");
  assert.equal(pen3.state, "working", "Topic remains working because agent-b is still running");
  assert.equal(pen3.workingCount, 1);

  const c3 = StoreMod.detectCompletedAgents(agentTracker, m3, true, { nowMs: t3 });
  assert.equal(c3.length, 1, "Single Agent completion MUST be detected even while sibling agent-b is still working!");
  assert.equal(c3[0].agentName, "agent-a");
  assert.equal(c3[0].topicKey, "MultiT");
  assert.equal(c3[0].remainingWorkingCount, 1);
  assert.equal(c3[0].allTopicAgentsFinished, false);
  // Seed pending finish slot via message detector on tick 3
  StoreMod.detectNewTopicMessages(msgTracker, m3, true, { notifyOnlyOnTaskFinish: true, completedAgents: c3, nowMs: t3 });

  // Tick 4 (4s later): Router posts agent-a's completion summary while agent-b is STILL working -> MUST NOTIFY!
  const t4 = baseNow + 16_000;
  const m4 = makeModel({
    router: { alive: true, status: "idle" },
    topics: [{ topic: "MultiT", root_id: "rM", latest_at: new Date(t4).toISOString() }],
    entries: [
      { id: "e200", role: "collie", topic: "MultiT", text: "初始消息", at: new Date(baseNow - 120_000).toISOString() },
      { id: "e201", role: "collie", topic: "MultiT", text: "收到！已并行派出 agent-a 和 agent-b", at: new Date(t1).toISOString() },
      { id: "e202", role: "collie", topic: "MultiT", text: "agent-a 正在定位日志，agent-b 正在跑压测", at: new Date(t2).toISOString() },
      { id: "e203", role: "collie", topic: "MultiT", text: "agent-a（代码修复）已完成并跑通单测！", at: new Date(t4).toISOString() },
    ],
    workers: [
      { name: "agent-a", label: "代码修复", status: "done", ended: true, kind: "claude", topic: "MultiT", ended_at: new Date(t3).toISOString() },
      { name: "agent-b", label: "性能压测", status: "working", kind: "codex", topic: "MultiT" },
    ],
  }, t4);
  const c4 = StoreMod.detectCompletedAgents(agentTracker, m4, true, { nowMs: t4 });
  assert.equal(c4.length, 0);
  const r4 = StoreMod.detectNewTopicMessages(msgTracker, m4, true, { notifyOnlyOnTaskFinish: true, completedAgents: c4, nowMs: t4 });
  assert.equal(r4.notifyEvents.length, 1, "agent-a wrap-up result MUST notify even while agent-b is still working!");
  assert.equal(r4.notifyEvents[0].entryId, "e203");
  assert.equal(r4.notifyEvents[0].isAgentFinishReport, true);
  assert.equal(r4.notifyEvents[0].reason, "agent_finish");
  assert.equal(r4.notifyEvents[0].matchedFinishedAgent, "agent-a");

  // Tick 5 (6s later): Intermediate progress update for still-running agent-b -> SILENT again!
  const t5 = baseNow + 22_000;
  const m5 = makeModel({
    router: { alive: true, status: "idle" },
    topics: [{ topic: "MultiT", root_id: "rM", latest_at: new Date(t5).toISOString() }],
    entries: [
      { id: "e200", role: "collie", topic: "MultiT", text: "初始消息", at: new Date(baseNow - 120_000).toISOString() },
      { id: "e201", role: "collie", topic: "MultiT", text: "收到！已并行派出 agent-a 和 agent-b", at: new Date(t1).toISOString() },
      { id: "e202", role: "collie", topic: "MultiT", text: "agent-a 正在定位日志，agent-b 正在跑压测", at: new Date(t2).toISOString() },
      { id: "e203", role: "collie", topic: "MultiT", text: "agent-a（代码修复）已完成并跑通单测！", at: new Date(t4).toISOString() },
      { id: "e204", role: "collie", topic: "MultiT", text: "agent-b 压测进行到 50%", at: new Date(t5).toISOString() },
    ],
    workers: [
      { name: "agent-a", label: "代码修复", status: "done", ended: true, kind: "claude", topic: "MultiT", ended_at: new Date(t3).toISOString() },
      { name: "agent-b", label: "性能压测", status: "working", kind: "codex", topic: "MultiT" },
    ],
  }, t5);
  const c5 = StoreMod.detectCompletedAgents(agentTracker, m5, true, { nowMs: t5 });
  assert.equal(c5.length, 0);
  const r5 = StoreMod.detectNewTopicMessages(msgTracker, m5, true, { notifyOnlyOnTaskFinish: true, completedAgents: c5, nowMs: t5 });
  assert.equal(r5.notifyEvents.length, 0, "Subsequent intermediate progress for agent-b must be silenced");
  assert.equal(r5.suppressedEvents.length, 1);

  // Tick 6: agent-b hits a real blocked prompt -> triggers attention alert, NOT agent completion!
  const t6 = baseNow + 26_000;
  const m6 = makeModel({
    router: { alive: true, status: "idle" },
    topics: [{ topic: "MultiT", root_id: "rM", latest_at: new Date(t6).toISOString() }],
    entries: m5.allPens.find((p) => p.key === "MultiT").entries,
    workers: [
      { name: "agent-a", label: "代码修复", status: "done", ended: true, kind: "claude", topic: "MultiT", ended_at: new Date(t3).toISOString() },
      { name: "agent-b", label: "性能压测", status: "blocked", ask_silenced: false, kind: "codex", topic: "MultiT" },
    ],
  }, t6);
  assert.equal(StoreMod.detectNewAttentionAlerts(attnTracker, m6, true), true, "Blocked Agent must trigger attention alert");
  assert.equal(StoreMod.detectCompletedAgents(agentTracker, m6, true, { nowMs: t6 }).length, 0, "Blocked Agent must NOT be misclassified as completed");

  // Tick 7: agent-b resumes working, then finishes in Tick 8 -> notifies cleanly!
  const t7 = baseNow + 30_000;
  const m7 = makeModel({
    router: { alive: true, status: "idle" },
    topics: [{ topic: "MultiT", root_id: "rM", latest_at: new Date(t7).toISOString() }],
    entries: m5.allPens.find((p) => p.key === "MultiT").entries,
    workers: [
      { name: "agent-b", label: "性能压测", status: "working", kind: "codex", topic: "MultiT" },
    ],
  }, t7);
  assert.equal(StoreMod.detectCompletedAgents(agentTracker, m7, true, { nowMs: t7 }).length, 0);

  const t8 = baseNow + 36_000;
  const prevStateMap = new Map([["MultiT", { state: "working" }]]);
  const m8 = makeModel({
    router: { alive: true, status: "idle" },
    topics: [
      { topic: "MultiT", root_id: "rM", latest_at: new Date(t8).toISOString() },
      { topic: "DirectQA", root_id: "rQ", latest_at: new Date(t8).toISOString() },
    ],
    entries: [
      ...m5.allPens.find((p) => p.key === "MultiT").entries,
      { id: "e205", role: "collie", topic: "MultiT", text: "agent-b 压测完成", at: new Date(t8).toISOString() },
      { id: "e206", role: "collie", topic: "DirectQA", text: "直接回答完毕", at: new Date(t8).toISOString() },
    ],
    workers: [
      { name: "agent-b", label: "性能压测", status: "done", ended: true, kind: "codex", topic: "MultiT", ended_at: new Date(t8).toISOString() },
    ],
  }, t8);
  const c8 = StoreMod.detectCompletedAgents(agentTracker, m8, true, { nowMs: t8 });
  assert.equal(c8.length, 1);
  assert.equal(c8[0].agentName, "agent-b");
  assert.equal(c8[0].allTopicAgentsFinished, true);
  assert.deepEqual(CreaturesMod.detectCompletedTopics(prevStateMap, m8.allPens), ["MultiT"]);

  const r8 = StoreMod.detectNewTopicMessages(msgTracker, m8, true, { notifyOnlyOnTaskFinish: true, completedAgents: c8, nowMs: t8 });
  assert.equal(r8.notifyEvents.length, 2, "Both final agent-b summary and DirectQA idle direct reply must notify");
  assert.equal(r8.notifyEvents.find((e) => e.entryId === "e206").reason, "idle_reply");
});

test("Store hideDrawerActivity: skips hidden activity entries in unreadCount/hasUnread/coveredByMainCursor while keeping collie replies & active pending cards", () => {
  const sandbox = { console, Date, Math, Set, Map, JSON };
  vm.createContext(sandbox);
  loadScript("static/store.js", sandbox);
  loadScript("static/drawer.js", sandbox);
  const StoreMod = sandbox.ColliePastureStore;
  const DrawerMod = sandbox.ColliePastureDrawer;

  // Parity check between store.js and drawer.js activity classifiers
  assert.equal(StoreMod.isDrawerActivityEntry({ id: "e1", role: "user" }), DrawerMod.isDrawerActivityEntry({ id: "e1", role: "user" }));
  assert.equal(StoreMod.isDrawerActivityEntry({ id: "e2", role: "collie" }), DrawerMod.isDrawerActivityEntry({ id: "e2", role: "collie" }));
  assert.equal(StoreMod.isDrawerActivityEntry({ id: "e3", role: "event" }), DrawerMod.isDrawerActivityEntry({ id: "e3", role: "event" }));
  assert.equal(StoreMod.isDrawerActivityEntry({ id: "e4", role: "collie", kind: "tool" }), true);
  assert.equal(StoreMod.isDrawerActivityEntry({ id: "e5", role: "event" }, new Set(["e5"])), false);

  const now = Date.now();
  const baseTs = now - 60_000;
  const superSnap = {
    router: { alive: true, status: "idle" },
    topics: [
      { topic: "OnlyAct", root_id: "r1", latest_at: new Date(now - 5_000).toISOString() },
      { topic: "Mixed", root_id: "r2", latest_at: new Date(now - 4_000).toISOString() },
      { topic: "MainCursor", root_id: "r3", latest_at: new Date(now - 3_000).toISOString() },
    ],
    entries: [
      // OnlyAct: already read e10 (collie), then new activity entries e11-e15 arrive
      { id: "e10", role: "collie", topic: "OnlyAct", text: "旧回复", at: new Date(now - 50_000).toISOString() },
      { id: "e11", role: "event", topic: "OnlyAct", text: "worker spawned", at: new Date(now - 20_000).toISOString() },
      { id: "e12", role: "worker", worker: "w1", topic: "OnlyAct", text: "running tool", at: new Date(now - 15_000).toISOString() },
      { id: "e13", role: "system", topic: "OnlyAct", text: "status changed", at: new Date(now - 12_000).toISOString() },
      { id: "e14", role: "collie", kind: "activity", topic: "OnlyAct", text: "kind activity", at: new Date(now - 8_000).toISOString() },
      { id: "e15", role: "collie", isActivity: true, topic: "OnlyAct", text: "flag activity", at: new Date(now - 5_000).toISOString() },

      // Mixed: read e20, then arrives user e21, activity e22, collie e23, active pending event e24, active check card e25, missing-role e26
      { id: "e20", role: "collie", topic: "Mixed", text: "已读旧消息", at: new Date(now - 50_000).toISOString() },
      { id: "e21", role: "user", topic: "Mixed", text: "继续", at: new Date(now - 25_000).toISOString() },
      { id: "e22", role: "event", topic: "Mixed", text: "worker started", at: new Date(now - 20_000).toISOString() },
      { id: "e23", role: "collie", topic: "Mixed", text: "正式回复内容", at: new Date(now - 15_000).toISOString() },
      { id: "e24", role: "event", topic: "Mixed", text: "需要拍板审批", options: ["同意", "拒绝"], at: new Date(now - 10_000).toISOString() },
      { id: "e25", role: "system", topic: "Mixed", text: "待阅检查项", at: new Date(now - 7_000).toISOString() },
      { id: "e26", topic: "Mixed", text: "无角色动态", at: new Date(now - 4_000).toISOString() },

      // MainCursor: e30 (collie) covered by global last_read_entry_id = e30, newer e31 (event) is activity only
      { id: "e30", role: "collie", topic: "MainCursor", text: "主端已读回复", at: new Date(now - 30_000).toISOString() },
      { id: "e31", role: "event", topic: "MainCursor", text: "后续后台动态", at: new Date(now - 3_000).toISOString() },
    ],
    pending: [
      { id: "e24", entry_id: "e24", topic: "Mixed", summary: "需要拍板审批", options: ["同意", "拒绝"] },
      { id: "e25", entry_id: "e25", topic: "Mixed", kind: "check", summary: "待阅检查项" },
    ],
    workers: [],
    last_read_entry_id: "e30",
  };

  const lastReadEntryId = { OnlyAct: "e10", Mixed: "e20" };
  const lastReadAt = { OnlyAct: now - 50_000, Mixed: now - 50_000 };

  // 1. Default (hideDrawerActivity = false): preserves original behavior (activity entries counted as unread)
  const mOff = StoreMod.computePastureModel({
    superSnap,
    lastReadEntryId,
    lastReadAt,
    initialBaselineMs: baseTs,
    hideDrawerActivity: false,
    nowMs: now,
  });
  const onlyActOff = mOff.allPens.find((p) => p.key === "OnlyAct");
  const mixedOff = mOff.allPens.find((p) => p.key === "Mixed");
  const mainCursorOff = mOff.allPens.find((p) => p.key === "MainCursor");
  assert.equal(onlyActOff.unreadCount, 0, "OnlyAct is covered by global last_read_entry_id=e30");
  // Test OnlyAct & Mixed without global cursor shadowing them
  const superNoGlobal = { ...superSnap, last_read_entry_id: "" };
  const mOffNoGlobal = StoreMod.computePastureModel({
    superSnap: superNoGlobal,
    lastReadEntryId,
    lastReadAt,
    initialBaselineMs: baseTs,
    hideDrawerActivity: false,
    nowMs: now,
  });
  assert.equal(mOffNoGlobal.allPens.find((p) => p.key === "OnlyAct").unreadCount, 5);
  assert.equal(mOffNoGlobal.allPens.find((p) => p.key === "OnlyAct").hasUnread, true);
  assert.deepEqual(
    Array.from(mOffNoGlobal.allPens.find((p) => p.key === "Mixed").unreadEntryIds),
    ["e22", "e23", "e24", "e25", "e26"]
  );
  assert.equal(mainCursorOff.unreadCount, 1, "With hideDrawerActivity=false, e31 > globalReadNum e30 is unread");
  assert.deepEqual(Array.from(mainCursorOff.unreadEntryIds), ["e31"]);

  // 2. hideDrawerActivity = true: skips hidden activity entries, keeps collie reply & active pending cards
  const mOnNoGlobal = StoreMod.computePastureModel({
    superSnap: superNoGlobal,
    lastReadEntryId,
    lastReadAt,
    initialBaselineMs: baseTs,
    hideDrawerActivity: true,
    nowMs: now,
  });
  const onlyActOn = mOnNoGlobal.allPens.find((p) => p.key === "OnlyAct");
  assert.equal(onlyActOn.unreadCount, 0, "New activity-only entries must NOT increase unreadCount when hideDrawerActivity=true");
  assert.equal(onlyActOn.hasUnread, false);
  assert.deepEqual(Array.from(onlyActOn.unreadEntryIds), []);

  const mixedOn = mOnNoGlobal.allPens.find((p) => p.key === "Mixed");
  assert.deepEqual(
    Array.from(mixedOn.unreadEntryIds),
    ["e23", "e24", "e25"],
    "Collie formal reply (e23) and active pending cards (e24 attention, e25 check) must still count as unread"
  );
  assert.equal(mixedOn.unreadCount, 3);
  assert.equal(mixedOn.hasUnread, true);

  // 3. coveredByMainCursor with hideDrawerActivity = true: ignores hidden activity e31 > globalReadNum e30
  const mOnGlobal = StoreMod.computePastureModel({
    superSnap,
    lastReadEntryId,
    lastReadAt,
    initialBaselineMs: baseTs,
    hideDrawerActivity: true,
    nowMs: now,
  });
  const mainCursorOn = mOnGlobal.allPens.find((p) => p.key === "MainCursor");
  assert.equal(mainCursorOn.unreadCount, 0, "Main-app cursor covering e30 must cover MainCursor when newer e31 is hidden activity");
  assert.equal(mainCursorOn.hasUnread, false);
  assert.deepEqual(Array.from(mainCursorOn.unreadEntryIds), []);
});

test("Live toggle hideDrawerActivity updates store unread counts, emits terrainDirty, and stays in sync with drawer", () => {
  const now = Date.now();
  const { settings, liveStore, drawer, bodyEl } = createDrawerHarness({
    initialSuperSnap: {
      router: { alive: true, status: "idle" },
      topics: [
        { topic: "ActTopic", root_id: "rA", latest_at: new Date(now - 2_000).toISOString() },
        { topic: "MixTopic", root_id: "rM", latest_at: new Date(now - 1_000).toISOString() },
      ],
      entries: [
        { id: "e1", role: "collie", topic: "ActTopic", text: "历史已读", at: new Date(now - 60_000).toISOString() },
        { id: "e2", role: "event", topic: "ActTopic", text: "worker 启动", at: new Date(now - 4_000).toISOString() },
        { id: "e3", role: "worker", worker: "w1", topic: "ActTopic", text: "执行命令", at: new Date(now - 2_000).toISOString() },
        { id: "e10", role: "collie", topic: "MixTopic", text: "旧已读", at: new Date(now - 60_000).toISOString() },
        { id: "e11", role: "event", topic: "MixTopic", text: "状态动态", at: new Date(now - 5_000).toISOString() },
        { id: "e12", role: "collie", topic: "MixTopic", text: "新正式回复", at: new Date(now - 3_000).toISOString() },
        { id: "e13", role: "event", topic: "MixTopic", text: "待拍板审批", options: ["通过"], at: new Date(now - 1_000).toISOString() },
      ],
      pending: [
        { id: "e13", entry_id: "e13", topic: "MixTopic", summary: "待拍板审批", options: ["通过"] },
      ],
      workers: [],
    },
  });

  // Wire settings -> store exactly like static/app.js
  settings.subscribe(({ changedKeys, values }) => {
    if (changedKeys.includes("hideDrawerActivity")) {
      liveStore.setHideDrawerActivity(Boolean(values.hideDrawerActivity));
    }
  });

  // Mark e1 and e10 as read so only newer entries are unread
  liveStore.markTopicRead("ActTopic", now - 60_000, { clampToExplicit: true, maxEntryNum: 1, readMs: now - 60_000 });
  liveStore.markTopicRead("MixTopic", now - 60_000, { clampToExplicit: true, maxEntryNum: 10, readMs: now - 60_000 });

  const events = [];
  liveStore.subscribe((ev) => events.push({ reason: ev.reason, terrainDirty: ev.terrainDirty }));

  // Initially hideDrawerActivity = false
  assert.equal(liveStore.getHideDrawerActivity(), false);
  assert.equal(liveStore.getModel().allPens.find((p) => p.key === "ActTopic").unreadCount, 2);
  assert.equal(liveStore.getModel().allPens.find((p) => p.key === "MixTopic").unreadCount, 3);

  // Open MixTopic with autoMarkRead=false to observe live drawer + unread badge sync together
  settings.set("autoMarkRead", false);
  drawer.open("topic", "MixTopic");
  assert.equal(bodyEl.querySelector(".chat-feed").querySelectorAll(".chat-msg").length, 4);

  // Toggle hideDrawerActivity ON live -> instant recompute, terrainDirty=true, unread updated!
  events.length = 0;
  settings.set("hideDrawerActivity", true);
  assert.equal(liveStore.getHideDrawerActivity(), true);
  const onEv = events.find((e) => e.reason === "hide-drawer-activity-setting");
  assert.ok(onEv, "Toggling hideDrawerActivity must trigger store recompute");
  assert.equal(onEv.terrainDirty, true, "Unread count change must mark terrainDirty so sheep badges & sorting refresh immediately");
  assert.equal(liveStore.getModel().allPens.find((p) => p.key === "ActTopic").unreadCount, 0);
  assert.equal(liveStore.getModel().allPens.find((p) => p.key === "ActTopic").hasUnread, false);
  assert.deepEqual(
    Array.from(liveStore.getModel().allPens.find((p) => p.key === "MixTopic").unreadEntryIds),
    ["e12", "e13"]
  );
  assert.equal(liveStore.getModel().allPens.find((p) => p.key === "MixTopic").unreadCount, 2);
  assert.equal(bodyEl.querySelector(".chat-feed").querySelectorAll(".chat-msg").length, 3);

  // Toggle hideDrawerActivity OFF live -> immediately restores full unread counts & drawer entries
  events.length = 0;
  settings.set("hideDrawerActivity", false);
  assert.equal(liveStore.getHideDrawerActivity(), false);
  const offEv = events.find((e) => e.reason === "hide-drawer-activity-setting");
  assert.ok(offEv);
  assert.equal(offEv.terrainDirty, true);
  assert.equal(liveStore.getModel().allPens.find((p) => p.key === "ActTopic").unreadCount, 2);
  assert.equal(liveStore.getModel().allPens.find((p) => p.key === "ActTopic").hasUnread, true);
  assert.equal(liveStore.getModel().allPens.find((p) => p.key === "MixTopic").unreadCount, 3);
  assert.equal(bodyEl.querySelector(".chat-feed").querySelectorAll(".chat-msg").length, 4);
});

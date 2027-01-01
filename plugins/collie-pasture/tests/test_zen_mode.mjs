import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

const Store = require(path.join(ROOT, "static/store.js"));
const Settings = require(path.join(ROOT, "static/settings.js"));
const Layout = require(path.join(ROOT, "static/layout.js"));
const Search = require(path.join(ROOT, "static/search.js"));
const Camera = require(path.join(ROOT, "static/camera.js"));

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
    get offsetWidth() { return 240; },
    get offsetHeight() { return 180; },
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
    if (String(tag || "").toLowerCase() === "canvas") {
      el.width = 1280;
      el.height = 720;
      const makeCtx = () => new Proxy({
        measureText: () => ({ width: 40 }),
        createLinearGradient: () => ({ addColorStop() {} }),
        createRadialGradient: () => ({ addColorStop() {} }),
        createPattern: () => null,
        getImageData: () => ({ data: new Uint8ClampedArray(4) }),
      }, {
        get(target, prop) {
          if (prop in target) return target[prop];
          return () => {};
        },
        set(target, prop, value) {
          target[prop] = value;
          return true;
        },
      });
      el.getContext = makeCtx;
      el.toDataURL = () => "data:image/png;base64,iVBORw0KGgo=";
    }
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

function makeSuperSnap(nowMs) {
  const iso = (offsetMin) => new Date(nowMs - offsetMin * 60000).toISOString();
  return {
    pinned_topics: ["PinnedNative"],
    topics: [
      { topic: "PinnedNative", title: "PinnedNative", pinned: true, latest_at: iso(5), preview: "原生置顶话题" },
      { topic: "FocusAlpha", title: "FocusAlpha", pinned: false, latest_at: iso(2), preview: "核心任务 A" },
      { topic: "FocusBeta", title: "FocusBeta", pinned: false, latest_at: iso(4), preview: "核心任务 B" },
      { topic: "OutsideAttn1", title: "OutsideAttn1", pinned: false, latest_at: iso(1), preview: "外部待拍板 1" },
      { topic: "OutsideAttn2", title: "OutsideAttn2", pinned: false, latest_at: iso(3), preview: "外部待拍板 2" },
      { topic: "OutsideCheck", title: "OutsideCheck", pinned: false, latest_at: iso(6), preview: "仅待阅便签" },
    ],
    entries: [
      { id: "e1", role: "collie", topic: "OutsideAttn1", at: iso(1), text: "请拍板发布方案", options: ["方案A", "方案B"] },
      { id: "e2", role: "collie", topic: "OutsideCheck", at: iso(6), text: "仅需知悉", check: true },
    ],
    pending: [
      { id: "p1", entry_id: "e1", topic: "OutsideAttn1", summary: "请拍板发布方案", options: ["方案A", "方案B"] },
      { id: "p2", entry_id: "e2", topic: "OutsideCheck", summary: "仅需知悉", kind: "check", check: true },
    ],
    workers: [
      { name: "w-focus-a", label: "WorkerA", kind: "codex", topic: "FocusAlpha", status: "working", created_at: iso(10) },
      { name: "w-attn-2", label: "WorkerAttn2", kind: "claude", topic: "OutsideAttn2", status: "blocked", ask_silenced: false, created_at: iso(8) },
      { name: "w-silenced", label: "WorkerSilenced", kind: "claude", topic: "FocusBeta", status: "blocked", ask_silenced: true, created_at: iso(9) },
    ],
    waiting_timers: [],
    router: { alive: true, status: "idle", kind: "claude", context: 20 },
  };
}

test("1. Independent Zen watchlist CRUD & persistence: decoupled from Collie native pinned", () => {
  const storage = createMemoryStorage();
  const nowMs = Date.UTC(2026, 11, 22, 10, 0, 0);
  const store1 = Store.createLiveStore({ storage, now: () => nowMs });
  store1.state.superSnap = makeSuperSnap(nowMs);
  store1.recompute("init");

  // Default state: zenMode=false, zenTopicKeys=[], native pinned is NOT auto-imported into Zen
  assert.equal(store1.getZenMode(), false);
  assert.deepEqual(store1.getZenTopicKeys(), []);
  assert.equal(store1.isZenTopic("PinnedNative"), false);
  const m0 = store1.getModel();
  assert.deepEqual(m0.pinnedTopics, ["PinnedNative"]);
  assert.equal(m0.allPens.find((p) => p.key === "PinnedNative").pinned, true);

  // Invalid / special keys are safely rejected
  assert.equal(store1.addZenTopic(""), false);
  assert.equal(store1.addZenTopic("__free__"), false);
  assert.equal(store1.addZenTopic("__proto__"), false);
  assert.equal(store1.addZenTopic("__timer__:t1"), false);
  assert.deepEqual(store1.getZenTopicKeys(), []);

  // Add / toggle / remove Zen topics emit terrainDirty and never touch native pinned
  const dirtyFlags = [];
  store1.subscribe(({ terrainDirty }) => dirtyFlags.push(terrainDirty));

  assert.equal(store1.addZenTopic("FocusAlpha"), true);
  assert.equal(store1.addZenTopic("FocusAlpha"), false, "duplicate add is idempotent");
  assert.equal(store1.toggleZenTopic("FocusBeta"), true);
  assert.deepEqual(store1.getZenTopicKeys(), ["FocusAlpha", "FocusBeta"]);
  assert.equal(dirtyFlags.some(Boolean), true, "Zen watchlist changes must mark terrainDirty");

  // Collie native pinned remains completely untouched
  const m1 = store1.getModel();
  assert.deepEqual(m1.pinnedTopics, ["PinnedNative"]);
  assert.equal(m1.allPens.find((p) => p.key === "FocusAlpha").pinned, false);
  assert.equal(m1.allPens.find((p) => p.key === "PinnedNative").pinned, true);

  // Toggle zenMode persists to localStorage and syncs with Settings manager
  assert.equal(store1.toggleZenMode(), true);
  assert.equal(storage.getItem(Store.STORAGE_ZEN_MODE), "1");
  assert.deepEqual(JSON.parse(storage.getItem(Store.STORAGE_ZEN_TOPICS)), ["FocusAlpha", "FocusBeta"]);

  // Reload in a brand-new store & settings instance using the same storage
  const store2 = Store.createLiveStore({ storage, now: () => nowMs });
  assert.equal(store2.getZenMode(), true);
  assert.deepEqual(store2.getZenTopicKeys(), ["FocusAlpha", "FocusBeta"]);

  const settingsMgr = Settings.createSettingsManager({ storage });
  assert.equal(settingsMgr.get("zenMode"), true, "settings.js hydrates zenMode from legacy key");
  settingsMgr.reset();
  assert.equal(settingsMgr.get("zenMode"), false, "settings reset turns zenMode off");
  assert.equal(storage.getItem(Store.STORAGE_ZEN_MODE), "0");
  // Curated zenTopicKeys remain intact after settings reset
  assert.deepEqual(JSON.parse(storage.getItem(Store.STORAGE_ZEN_TOPICS)), ["FocusAlpha", "FocusBeta"]);

  // Removing a Zen topic persists cleanly
  assert.equal(store2.removeZenTopic("FocusBeta"), true);
  assert.deepEqual(store2.getZenTopicKeys(), ["FocusAlpha"]);
  assert.equal(store2.toggleZenTopic("FocusAlpha"), false);
  assert.deepEqual(store2.getZenTopicKeys(), []);
});

test("2. Zen mode filtering, foreground-center organic layout (1..N) & non-Zen restoration", () => {
  // Verify computeZenForegroundSlots geometry for 1..12 topics
  const zone = Layout.ZEN_COMFORT_ZONE;
  for (const count of [1, 2, 3, 4, 5, 6, 8, 12]) {
    const slots = Layout.computeZenForegroundSlots(count);
    assert.equal(slots.length, count);
    let sumX = 0;
    for (const s of slots) {
      assert.ok(s.x >= zone.minX && s.x <= zone.maxX, `count=${count}: x=${s.x} must stay in central comfort zone`);
      assert.ok(s.y >= zone.minY && s.y <= zone.maxY, `count=${count}: y=${s.y} must stay in foreground band`);
      assert.equal(Layout.isWalkable(s.x, s.y, 18), true, `count=${count}: (${s.x},${s.y}) must be walkable & clear of mailbox`);
      sumX += s.x;
    }
    const meanX = sumX / count;
    assert.ok(Math.abs(meanX - zone.centerX) <= 180, `count=${count}: meanX=${meanX} must stay balanced near ${zone.centerX}`);
    // Pairwise spacing check (zero crowding/pileups)
    for (let i = 0; i < slots.length; i++) {
      for (let j = i + 1; j < slots.length; j++) {
        const dist = Math.hypot(slots[i].x - slots[j].x, slots[i].y - slots[j].y);
        assert.ok(dist >= 110, `count=${count}: slots ${i} & ${j} too close (${dist.toFixed(1)}px)`);
      }
    }
  }

  // Full computeLayout test with Zen mode ON vs OFF
  const nowMs = Date.UTC(2026, 11, 22, 10, 0, 0);
  const customPositions = { FocusAlpha: { x: 2450, y: 1420 } };
  const model = Store.computePastureModel({
    superSnap: makeSuperSnap(nowMs),
    customSheepPositions: customPositions,
    zenMode: true,
    zenTopicKeys: ["FocusAlpha", "FocusBeta"],
    nowMs,
  });

  // Zen ON: only FocusAlpha & FocusBeta appear, gathered in central foreground, mailbox quiet for outside attention
  const zenLayout = Layout.computeLayout(model, "topic", {
    zenMode: true,
    zenTopicKeys: ["FocusAlpha", "FocusBeta"],
    customPositions,
  });
  assert.equal(zenLayout.zenMode, true);
  assert.equal(zenLayout.sheepNodes.length, 2);
  assert.deepEqual(zenLayout.sheepNodes.map((n) => n.key).sort(), ["FocusAlpha", "FocusBeta"]);
  assert.equal(zenLayout.mailbox.attentionCount, 0, "Zen-outside attention card must not alarm canvas mailbox");
  for (const sn of zenLayout.sheepNodes) {
    assert.equal(sn.zenPlaced, true);
    assert.ok(sn.x >= zone.minX && sn.x <= zone.maxX, `Zen sheep ${sn.key} must gather in central foreground (got x=${sn.x})`);
    assert.ok(sn.y >= zone.minY && sn.y <= zone.maxY, `Zen sheep ${sn.key} must sit in foreground band (got y=${sn.y})`);
  }

  // Empty Zen list produces 0 visible sheep cleanly
  const emptyZenLayout = Layout.computeLayout(model, "topic", { zenMode: true, zenTopicKeys: [] });
  assert.equal(emptyZenLayout.sheepNodes.length, 0);
  assert.equal(emptyZenLayout.zenCenter.x, zone.cameraFocusX);

  // syncLayoutData invalidates when zenMode toggles, succeeds when unchanged
  assert.equal(Layout.syncLayoutData(zenLayout, model, { zenMode: false }), null);
  assert.ok(Layout.syncLayoutData(zenLayout, model, { zenMode: true, zenTopicKeys: ["FocusAlpha", "FocusBeta"] }));

  // Zen OFF: all meadow topics return & saved customSheepPositions are preserved intact
  const fullLayout = Layout.computeLayout(model, "topic", {
    zenMode: false,
    customPositions,
  });
  assert.equal(fullLayout.zenMode, false);
  assert.equal(fullLayout.sheepNodes.length, 6);
  assert.equal(fullLayout.mailbox.attentionCount, 1, "Full pasture restores mailbox attention badge");
  const alphaFull = fullLayout.sheepNodes.find((n) => n.key === "FocusAlpha");
  assert.equal(alphaFull.customPlaced, true);
  assert.ok(alphaFull.x > 2200, "Non-Zen custom sheep position must survive Zen roundtrip untouched");
});

test("3. Zen-outside attention summary counts only true attention topics outside Zen", () => {
  const nowMs = Date.UTC(2026, 11, 22, 10, 0, 0);
  const baseModel = Store.computePastureModel({
    superSnap: makeSuperSnap(nowMs),
    zenMode: true,
    zenTopicKeys: ["FocusAlpha", "FocusBeta"],
    nowMs,
  });

  // OutsideAttn1 (pending opt card) + OutsideAttn2 (blocked unsilenced agent) = 2 outside attention topics!
  // OutsideCheck (--check review card) and FocusBeta (ask_silenced blocked worker) must NOT count as attention!
  const sum1 = baseModel.zenSummary;
  assert.equal(sum1.zenCount, 2);
  assert.equal(sum1.visibleCount, 2);
  assert.equal(sum1.outsideAttentionTopicCount, 2);
  assert.deepEqual(
    sum1.outsideAttentionTopics.map((t) => t.key).sort(),
    ["OutsideAttn1", "OutsideAttn2"]
  );

  // Moving OutsideAttn1 into Zen drops outside attention count from 2 -> 1
  const sum2 = Store.computeZenViewSummary(baseModel, ["FocusAlpha", "FocusBeta", "OutsideAttn1"]);
  assert.equal(sum2.outsideAttentionTopicCount, 1);
  assert.deepEqual(sum2.outsideAttentionTopics.map((t) => t.key), ["OutsideAttn2"]);

  // Adding both attention topics to Zen drops outside attention count to 0
  const sum3 = Store.computeZenViewSummary(baseModel, ["FocusAlpha", "OutsideAttn1", "OutsideAttn2"]);
  assert.equal(sum3.outsideAttentionTopicCount, 0);
  assert.deepEqual(sum3.outsideAttentionTopics, []);
});

test("4. Z shortcut guards: works on canvas, strictly ignores inputs/textarea/IME/Ctrl+Z/modals/games", () => {
  const inputEl = { nodeType: 1, tagName: "INPUT", type: "text", isContentEditable: false };
  const textareaEl = { nodeType: 1, tagName: "TEXTAREA", isContentEditable: false };
  const editableDiv = { nodeType: 1, tagName: "DIV", isContentEditable: true };
  const canvasEl = { nodeType: 1, tagName: "CANVAS", isContentEditable: false };

  // Plain z / Z on canvas triggers
  assert.equal(Search.shouldTriggerZenShortcut({ key: "z", target: canvasEl }, { activeElement: canvasEl }), true);
  assert.equal(Search.shouldTriggerZenShortcut({ key: "Z", target: canvasEl }, { activeElement: canvasEl }), true);

  // Editable targets MUST be ignored
  assert.equal(Search.shouldTriggerZenShortcut({ key: "z", target: inputEl }, { activeElement: inputEl }), false);
  assert.equal(Search.shouldTriggerZenShortcut({ key: "Z", target: textareaEl }, { activeElement: textareaEl }), false);
  assert.equal(Search.shouldTriggerZenShortcut({ key: "z", target: editableDiv }, { activeElement: editableDiv }), false);
  assert.equal(Search.shouldTriggerZenShortcut({ key: "z", target: canvasEl }, { activeElement: textareaEl }), false);

  // Modifier keys (especially Ctrl+Z / Cmd+Z undo) MUST be ignored
  assert.equal(Search.shouldTriggerZenShortcut({ key: "z", ctrlKey: true, target: canvasEl }, { activeElement: canvasEl }), false);
  assert.equal(Search.shouldTriggerZenShortcut({ key: "z", metaKey: true, target: canvasEl }, { activeElement: canvasEl }), false);
  assert.equal(Search.shouldTriggerZenShortcut({ key: "z", altKey: true, target: canvasEl }, { activeElement: canvasEl }), false);

  // IME composition, game mode, settings modal, search modal, lightbox MUST be ignored
  assert.equal(Search.shouldTriggerZenShortcut({ key: "z", isComposing: true, target: canvasEl }, { activeElement: canvasEl }), false);
  assert.equal(Search.shouldTriggerZenShortcut({ key: "z", keyCode: 229, target: canvasEl }, { activeElement: canvasEl }), false);
  assert.equal(Search.shouldTriggerZenShortcut({ key: "z", target: canvasEl }, { activeElement: canvasEl, gameModeActive: true }), false);
  assert.equal(Search.shouldTriggerZenShortcut({ key: "z", target: canvasEl }, { activeElement: canvasEl, settingsModalOpen: true }), false);
  assert.equal(Search.shouldTriggerZenShortcut({ key: "z", target: canvasEl }, { activeElement: canvasEl, searchModalOpen: true }), false);
  assert.equal(Search.shouldTriggerZenShortcut({ key: "z", target: canvasEl }, { activeElement: canvasEl, lightboxOpen: true }), false);
});

test("5. UI Zen entry points: Search palette topic row toggle & Topic drawer header toggle", () => {
  const doc = makeFakeDocument();
  const storage = createMemoryStorage();
  const nowMs = Date.UTC(2026, 11, 22, 10, 0, 0);
  const store = Store.createLiveStore({ storage, now: () => nowMs });
  store.state.superSnap = makeSuperSnap(nowMs);
  store.recompute("init");

  // Part A: Search palette topic row Zen toggle
  const modalEl = doc.createElement("div");
  const cardEl = doc.createElement("div");
  const inputEl = doc.createElement("input");
  const clearEl = doc.createElement("button");
  const closeEl = doc.createElement("button");
  const metaEl = doc.createElement("span");
  const panelEl = doc.createElement("div");
  const listEl = doc.createElement("div");
  const hintEl = doc.createElement("span");
  modalEl.append(cardEl);
  cardEl.append(inputEl, clearEl, closeEl, metaEl, panelEl, hintEl);
  panelEl.append(listEl);

  let selectedTopicCalls = 0;
  const palette = Search.createSearchPalette({
    modalEl,
    cardEl,
    inputEl,
    clearEl,
    closeEl,
    metaEl,
    panelEl,
    listEl,
    hintEl,
    getModel: () => store.getModel(),
    isZenTopic: (k) => store.isZenTopic(k),
    onToggleZenTopic: (k) => store.toggleZenTopic(k),
    onSelectTopic: () => { selectedTopicCalls += 1; },
  });

  palette.open();
  const zenBtns = listEl.querySelectorAll(".ss-zen-btn");
  assert.ok(zenBtns.length >= 2, "Recent topics in search palette must expose Zen toggle buttons");
  const alphaBtn = zenBtns.find((b) => b.dataset.topicKey === "FocusAlpha");
  assert.ok(alphaBtn, "FocusAlpha must have a Zen toggle button in search results");
  assert.equal(alphaBtn.getAttribute("aria-pressed"), "false");

  // Clicking Zen button toggles Zen WITHOUT closing search palette or firing onSelectTopic
  listEl.dispatchEvent({ type: "click", target: alphaBtn });
  assert.equal(store.isZenTopic("FocusAlpha"), true);
  assert.equal(palette.isOpen(), true, "Clicking Zen toggle in search keeps palette open");
  assert.equal(selectedTopicCalls, 0, "Clicking Zen toggle must not activate row navigation");
  const alphaBtnAfter = listEl.querySelectorAll(".ss-zen-btn").find((b) => b.dataset.topicKey === "FocusAlpha");
  assert.equal(alphaBtnAfter.getAttribute("aria-pressed"), "true");
  assert.equal(alphaBtnAfter.classList.contains("active"), true);
  palette.destroy();

  // Part B: Topic drawer header Zen button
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
    actions: { getTopicView: async () => null },
    toast: (m) => toasts.push(m),
  });

  drawer.open("topic", "FocusAlpha");
  const drawerZenBtn = extraEl.querySelector(".topic-zen-btn");
  assert.ok(drawerZenBtn, "Topic drawer header must render .topic-zen-btn");
  assert.equal(drawerZenBtn.getAttribute("aria-pressed"), "true", "FocusAlpha is already in Zen");
  assert.equal(drawerZenBtn.classList.contains("active"), true);

  drawerZenBtn.click();
  assert.equal(store.isZenTopic("FocusAlpha"), false);
  assert.equal(drawerZenBtn.getAttribute("aria-pressed"), "false");
  assert.equal(drawerZenBtn.classList.contains("active"), false);
  assert.equal(store.getModel().allPens.find((p) => p.key === "PinnedNative").pinned, true, "Drawer Zen toggle never mutates Collie pinned");
});

test("6. Smooth camera flyToTopic + 1.5–2s locate highlight pulse & focusZenCenter", () => {
  let fakeNow = 10000;
  const doc = makeFakeDocument();
  const stageWrap = doc.createElement("div");
  const canvas = doc.createElement("canvas");
  canvas.width = 1280;
  canvas.height = 720;
  stageWrap.appendChild(canvas);
  doc.body.appendChild(stageWrap);

  const sandbox = vm.createContext({
    window: null,
    document: doc,
    performance: { now: () => fakeNow },
    devicePixelRatio: 1,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    ResizeObserver: class { observe() {} disconnect() {} },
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
    console,
    ColliePastureCamera: Camera,
    ColliePastureLayout: Layout,
    ColliePastureStore: Store,
    ColliePastureWeather: require(path.join(ROOT, "static/weather.js")),
    ColliePastureSprites: require(path.join(ROOT, "static/sprites.js")),
    ColliePastureCreatures: require(path.join(ROOT, "static/creatures.js")),
  });
  sandbox.window = sandbox;
  sandbox.addEventListener = () => {};
  sandbox.removeEventListener = () => {};
  vm.runInContext(fs.readFileSync(path.join(ROOT, "static/renderer.js"), "utf8"), sandbox, { filename: "static/renderer.js" });

  const renderer = sandbox.ColliePastureRenderer.createRenderer({ canvas });
  renderer.camera.setViewport(1280, 720);

  const nowMs = Date.UTC(2026, 11, 22, 10, 0, 0);
  const model = Store.computePastureModel({
    superSnap: makeSuperSnap(nowMs),
    customSheepPositions: { OutsideAttn1: { x: 2420, y: 1380 } },
    nowMs,
  });
  const fullLayout = Layout.computeLayout(model, "topic", {
    zenMode: false,
    customPositions: { OutsideAttn1: { x: 2420, y: 1380 } },
  });
  renderer.setData(model, fullLayout, "topic");
  renderer.fitWorld(false);

  const txBefore = renderer.camera.state.tx;
  const landing = renderer.flyToTopic("OutsideAttn1", "#e37e22");
  assert.ok(landing && landing.target, "flyToTopic must return landing target info");
  assert.ok(landing.highlightDurationMs >= 1500 && landing.highlightDurationMs <= 2000, "Locate highlight duration must be 1.5–2.0s");
  // Camera smoothly glides (targetTx moves toward sheep while current tx starts gliding via step)
  assert.notEqual(renderer.camera.state.targetTx, txBefore, "flyToTopic must update camera targetTx smoothly");
  assert.equal(renderer.camera.state.tx, txBefore, "flyToTopic should smoothly glide via step(), not teleport");

  const hl = renderer.getHighlightState();
  assert.ok(hl, "Highlight state must be active immediately after flyToTopic");
  assert.equal(hl.kind, "topic");
  assert.equal(hl.id, "OutsideAttn1");
  assert.equal(hl.duration, 1800);
  assert.ok(hl.remainingMs > 1700 && hl.remainingMs <= 1800);

  // Step camera forward and confirm smooth convergence
  for (let i = 0; i < 40; i++) renderer.camera.step(0.05);
  assert.ok(Math.abs(renderer.camera.state.tx - renderer.camera.state.targetTx) < 2, "Camera converges smoothly onto target");

  // Highlight expires cleanly after 1800ms
  fakeNow += 1850;
  assert.equal(renderer.getHighlightState(), null, "Locate highlight pulse must expire cleanly after duration");

  // focusZenCenter aligns camera target to Zen foreground center at 1:1 comfort scale
  const zenLayout = Layout.computeLayout(model, "topic", { zenMode: true, zenTopicKeys: ["FocusAlpha"] });
  renderer.setData(model, zenLayout, "topic");
  renderer.focusZenCenter(true);
  assert.ok(
    Math.abs(renderer.camera.state.targetScale - renderer.camera.computeDefaultScale()) < 0.001,
    "focusZenCenter must align to 1:1 comfort default scale"
  );
});

test("7. Static HTML/CSS/app.js wiring guards for Zen HUD, context menu, and game compatibility", () => {
  const html = fs.readFileSync(path.join(ROOT, "static/index.html"), "utf8");
  const css = fs.readFileSync(path.join(ROOT, "static/style.css"), "utf8");
  const appJs = fs.readFileSync(path.join(ROOT, "static/app.js"), "utf8");

  assert.ok(html.includes('id="btn-zen"'), "Top HUD must include minimal #btn-zen toggle");
  assert.ok(html.includes('id="btn-zen-outside-attn"'), "Top HUD must include quiet #btn-zen-outside-attn badge");
  assert.ok(html.includes('id="zen-outside-popover"'), "Top HUD must include #zen-outside-popover list");
  assert.ok(html.includes('id="zen-empty-hint"'), "Stage must include lightweight non-blocking #zen-empty-hint");
  assert.ok(html.includes('id="topic-context-menu"'), "Stage must include #topic-context-menu");

  assert.ok(css.includes(".pill-zen"), "style.css must style .pill-zen");
  assert.ok(css.includes(".pill-zen-outside"), "style.css must style .pill-zen-outside");
  assert.ok(css.includes(".stage-wrap.game-mode-active .zen-empty-hint"), "Game mode must hide Zen hint & context menu cleanly");

  assert.ok(!appJs.includes("hideSearchDropdown("), "Removed stale hideSearchDropdown() reference in enterGameMode");
  assert.ok(appJs.includes("shouldTriggerZenShortcut"), "app.js must wire Z shortcut guard");
  assert.ok(appJs.includes("openTopicContextMenu"), "app.js must wire topic right-click context menu");
});

function createTestDrawerHarness({ storage, store, actions }) {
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
    URL: { createObjectURL: () => "blob:test", revokeObjectURL: () => {} },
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
    actions,
    toast: (m) => toasts.push(m),
  });

  return { doc, sandbox, drawer, root, bodyEl, footEl, extraEl, toasts };
}

test("8. Zen auto-enroll: explicit topic creation via whistle (say & spawn) vs non-Zen unchanged", async () => {
  let fakeNow = Date.UTC(2026, 11, 22, 11, 0, 0);
  const storage = createMemoryStorage();
  const map = storage._map;
  const store = Store.createLiveStore({ storage, zenMode: true, now: () => fakeNow });
  const baseSnap = makeSuperSnap(fakeNow);
  store.state.superSnap = baseSnap;
  store.recompute("init");

  const sayCalls = [];
  const spawnCalls = [];
  let seq = 1;
  const actions = {
    newClientMsgId: (prefix) => `cid_${prefix}_${seq++}`,
    whistleSay: async (_ev, payload) => {
      sayCalls.push(payload);
      return {
        entry: {
          id: `e_say_${sayCalls.length}`,
          root_id: `e_say_${sayCalls.length}`,
          client_msg_id: payload.clientMsgId,
          topic: payload.topic || "",
          text: payload.text,
          at: new Date(fakeNow).toISOString(),
        },
      };
    },
    directSpawn: async (_ev, payload) => {
      spawnCalls.push(payload);
      return {
        worker: {
          name: `w_spawn_${spawnCalls.length}`,
          topic: payload.topic || "",
        },
      };
    },
  };

  const { drawer, bodyEl } = createTestDrawerHarness({ storage, store, actions });

  // A. In Zen mode, creating a new topic with explicit topic name via whistle (say) auto-enrolls & persists immediately
  drawer.open("whistle", "", { tab: "say", topic: "ZenExplicitSay" });
  const sayForm = bodyEl.querySelector(".whistle-composer");
  const sayTextarea = bodyEl.querySelector(".whistle-textarea");
  assert.ok(sayForm && sayTextarea, "Whistle say form elements must exist");

  sayTextarea.value = "请帮我排查 Zen 新话题";
  sayForm.querySelector(".whistle-send-btn").dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(sayCalls.length, 1);
  assert.equal(store.isZenTopic("ZenExplicitSay"), true, "Explicitly created topic in Zen mode must auto-enroll");
  assert.ok(JSON.parse(map.get("collie.pasture.zenTopicKeys")).includes("ZenExplicitSay"), "Auto-enrolled topic must persist to localStorage");

  // Once backend reflects the new topic in superSnap, it appears immediately in Zen visibleMeadowTopics
  store.state.superSnap = {
    ...baseSnap,
    topics: [
      ...baseSnap.topics,
      { topic: "ZenExplicitSay", root_id: "e_say_1", latest_at: new Date(fakeNow + 1000).toISOString(), router_busy: true },
    ],
  };
  store.recompute("superSnap");
  assert.ok(
    store.getModel().zenSummary.visibleMeadowTopics.some((t) => t.key === "ZenExplicitSay"),
    "Auto-enrolled topic must be visible in Zen space immediately"
  );

  // B. In Zen mode, directSpawn with explicit topic also auto-enrolls
  drawer.open("whistle", "", { tab: "spawn" });
  const spawnForm = bodyEl.querySelector(".whistle-spawn-composer");
  const spawnTopicInput = spawnForm.querySelector(".input");
  const spawnTextarea = spawnForm.querySelector(".reply-textarea");
  spawnTopicInput.value = "ZenExplicitSpawn";
  spawnTextarea.value = "直派执行单测";
  spawnForm.querySelector(".reply-send-btn").dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(spawnCalls.length, 1);
  assert.equal(store.isZenTopic("ZenExplicitSpawn"), true, "Direct-spawned topic in Zen mode must auto-enroll");

  // C. In NON-Zen mode, creating a new topic (explicit or unnamed) MUST NOT auto-enroll
  store.setZenMode(false);
  drawer.open("whistle", "", { tab: "say", topic: "NonZenTopic" });
  const nonZenForm = bodyEl.querySelector(".whistle-composer");
  const nonZenTextarea = bodyEl.querySelector(".whistle-textarea");
  nonZenTextarea.value = "非 Zen 模式创建";
  nonZenForm.querySelector(".whistle-send-btn").dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(store.isZenTopic("NonZenTopic"), false, "Non-Zen mode creation must NOT auto-enroll into Zen");
  // Even if user switches Zen mode ON right after, NonZenTopic must still NOT be enrolled
  store.setZenMode(true);
  store.state.superSnap = {
    ...store.state.superSnap,
    topics: [
      ...store.state.superSnap.topics,
      { topic: "NonZenTopic", root_id: "e_say_2", latest_at: new Date(fakeNow + 2000).toISOString() },
    ],
  };
  store.recompute("superSnap");
  assert.equal(store.isZenTopic("NonZenTopic"), false, "Topic created in non-Zen mode stays outside Zen even after toggling Zen on");
});

test("9. Zen auto-enroll: unnamed/draft first message -> async backend classification without false-enrolling old topics", async () => {
  let fakeNow = Date.UTC(2026, 11, 22, 12, 0, 0);
  const storage = createMemoryStorage();
  const map = storage._map;
  const store = Store.createLiveStore({ storage, zenMode: true, now: () => fakeNow });
  const baseSnap = makeSuperSnap(fakeNow);
  store.state.superSnap = baseSnap;
  store.recompute("init");

  const actions = {
    newClientMsgId: () => "cid_unnamed_1",
    whistleSay: async (_ev, payload) => ({
      // Backend accepts draft message first with empty topic!
      entry: {
        id: "e_draft_101",
        root_id: "e_draft_101",
        client_msg_id: payload.clientMsgId,
        topic: "",
        role: "user",
        text: payload.text,
        at: new Date(fakeNow).toISOString(),
      },
    }),
  };

  const { drawer, bodyEl } = createTestDrawerHarness({ storage, store, actions });

  // Submit unnamed first message in Zen mode
  drawer.open("whistle", "", { tab: "say" });
  const form = bodyEl.querySelector(".whistle-composer");
  const ta = bodyEl.querySelector(".whistle-textarea");
  ta.value = "帮我分析一下内存泄漏原因";
  form.querySelector(".whistle-send-btn").dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 0));

  assert.deepEqual(store.getZenTopicKeys(), [], "No topic enrolled yet while backend topic is still empty");
  assert.equal(store.getPendingZenAutoEnrolls().length, 1, "Pending auto-enroll tracker must be active");

  // Tick 1: An unrelated OLD topic (OutsideAttn1) gets updated + our draft entry is still unclassified (topic: "")
  fakeNow += 2000;
  store.state.superSnap = {
    ...baseSnap,
    entries: [
      ...baseSnap.entries,
      { id: "e_old_noise", role: "collie", topic: "OutsideAttn1", text: "旧话题新进展", at: new Date(fakeNow).toISOString() },
      { id: "e_draft_101", root_id: "e_draft_101", client_msg_id: "cid_unnamed_1", role: "user", topic: "", text: "帮我分析一下内存泄漏原因", at: new Date(fakeNow - 2000).toISOString() },
    ],
  };
  store.recompute("superSnap");
  assert.deepEqual(store.getZenTopicKeys(), [], "Unrelated old topics must NEVER be mistakenly enrolled");

  // Tick 2: Backend Router finishes async classification and assigns formal topic name on root_id "e_draft_101"
  fakeNow += 4000;
  store.state.superSnap = {
    ...store.state.superSnap,
    topics: [
      ...baseSnap.topics,
      { topic: "内存泄漏排查", root_id: "e_draft_101", latest_at: new Date(fakeNow).toISOString(), router_busy: true },
    ],
    entries: [
      ...baseSnap.entries,
      { id: "e_draft_101", root_id: "e_draft_101", client_msg_id: "cid_unnamed_1", role: "user", topic: "内存泄漏排查", text: "帮我分析一下内存泄漏原因", at: new Date(fakeNow - 6000).toISOString() },
    ],
  };
  store.recompute("superSnap");

  assert.equal(store.isZenTopic("内存泄漏排查"), true, "Async classified formal topic must auto-enroll into Zen");
  assert.equal(store.isZenTopic("OutsideAttn1"), false, "Old topic remains outside Zen");
  assert.ok(JSON.parse(map.get("collie.pasture.zenTopicKeys")).includes("内存泄漏排查"), "Persisted to localStorage");
  assert.ok(
    store.getModel().zenSummary.visibleMeadowTopics.some((t) => t.key === "内存泄漏排查"),
    "Immediately visible in Zen space on the same recompute tick"
  );
});

test("10. Zen auto-enroll: temp/provisional topic name -> async backend rename + explicit user removal respected", () => {
  let fakeNow = Date.UTC(2026, 11, 22, 13, 0, 0);
  const storage = createMemoryStorage();
  const map = storage._map;
  const store = Store.createLiveStore({ storage, zenMode: true, now: () => fakeNow });
  const baseSnap = makeSuperSnap(fakeNow);
  store.state.superSnap = baseSnap;
  store.recompute("init");

  // Register creation where backend initially gave a temporary topic name "草稿-900" on root_id "e_900"
  const reg = store.registerZenTopicCreation({
    explicitTopic: "",
    clientMsgId: "cid_temp_900",
    text: "优化支付回调重试",
    sentRes: {
      entry: { id: "e_900", root_id: "e_900", topic: "草稿-900", client_msg_id: "cid_temp_900" },
    },
    createdAtMs: fakeNow,
  });
  assert.equal(reg.enrolledTopicKey, "草稿-900");
  assert.equal(store.isZenTopic("草稿-900"), true);

  // Tick 1: Backend shows temporary topic "草稿-900"
  fakeNow += 1000;
  store.state.superSnap = {
    ...baseSnap,
    topics: [
      ...baseSnap.topics,
      { topic: "草稿-900", root_id: "e_900", latest_at: new Date(fakeNow).toISOString(), router_busy: true },
    ],
  };
  store.recompute("superSnap");
  assert.ok(store.getModel().zenSummary.visibleMeadowTopics.some((t) => t.key === "草稿-900"));

  // Tick 2: Backend asynchronously renames root_id "e_900" to formal topic "支付回调重试优化"
  fakeNow += 5000;
  store.state.superSnap = {
    ...baseSnap,
    topics: [
      ...baseSnap.topics,
      { topic: "支付回调重试优化", root_id: "e_900", latest_at: new Date(fakeNow).toISOString(), router_busy: true },
    ],
  };
  store.recompute("superSnap");

  assert.equal(store.isZenTopic("支付回调重试优化"), true, "Formal renamed topic must automatically inherit Zen enrollment");
  assert.equal(store.isZenTopic("草稿-900"), false, "Obsolete temp topic name must be cleaned up from zenTopicKeys");
  assert.deepEqual(JSON.parse(map.get("collie.pasture.zenTopicKeys")), ["支付回调重试优化"]);
  assert.ok(store.getModel().zenSummary.visibleMeadowTopics.some((t) => t.key === "支付回调重试优化"));

  // If user explicitly removes "支付回调重试优化" from Zen, subsequent SSE ticks MUST NOT re-add it
  store.removeZenTopic("支付回调重试优化");
  assert.equal(store.isZenTopic("支付回调重试优化"), false);
  fakeNow += 2000;
  store.state.superSnap = {
    ...store.state.superSnap,
    topics: [
      ...baseSnap.topics,
      { topic: "支付回调重试优化", root_id: "e_900", latest_at: new Date(fakeNow).toISOString(), router_busy: false },
    ],
  };
  store.recompute("superSnap");
  assert.equal(store.isZenTopic("支付回调重试优化"), false, "Explicit user removal from Zen must not be overridden by pending tracker");
});

test("11. Zen auto-enroll: directSpawn worker resolution, SSE-before-POST race, and manual rename migration", () => {
  let fakeNow = Date.UTC(2026, 11, 22, 14, 0, 0);
  const storage = createMemoryStorage();
  const store = Store.createLiveStore({ storage, zenMode: true, now: () => fakeNow });
  const baseSnap = makeSuperSnap(fakeNow);
  store.state.superSnap = baseSnap;
  store.recompute("init");

  // Case A: directSpawn returned worker name without topic; worker later gets topic in superSnap
  store.registerZenTopicCreation({
    explicitTopic: "",
    text: "跑一下压测脚本",
    sentRes: { name: "worker-zen-bench" },
    createdAtMs: fakeNow,
  });
  fakeNow += 1500;
  store.state.superSnap = {
    ...baseSnap,
    topics: [
      ...baseSnap.topics,
      { topic: "压测专项", root_id: "e_bench_1", latest_at: new Date(fakeNow).toISOString(), workers: ["worker-zen-bench"] },
    ],
    workers: [
      ...baseSnap.workers,
      { name: "worker-zen-bench", topic: "压测专项", status: "running", kind: "codex" },
    ],
  };
  store.recompute("superSnap");
  assert.equal(store.isZenTopic("压测专项"), true, "Direct-spawned worker's topic must auto-enroll into Zen");

  // Case B: SSE arrives BEFORE POST response returns (knownTopicKeys snapshotted before POST)
  const knownBeforeRace = store.snapshotKnownTopicKeys();
  const raceStartMs = fakeNow + 1000;
  fakeNow = raceStartMs + 50;
  store.state.superSnap = {
    ...store.state.superSnap,
    topics: [
      ...store.state.superSnap.topics,
      { topic: "抢跑到达话题", root_id: "e_race_1", latest_at: new Date(fakeNow).toISOString(), router_busy: true },
    ],
    entries: [
      ...baseSnap.entries,
      { id: "e_race_1", root_id: "e_race_1", client_msg_id: "cid_race_1", role: "user", topic: "抢跑到达话题", text: "极速 SSE 测试", at: new Date(fakeNow).toISOString() },
    ],
  };
  store.recompute("superSnap");
  // POST resolves after SSE already updated state.superSnap
  const raceReg = store.registerZenTopicCreation({
    explicitTopic: "",
    clientMsgId: "cid_race_1",
    text: "极速 SSE 测试",
    sentRes: { ok: true },
    knownTopicKeys: knownBeforeRace,
    createdAtMs: raceStartMs,
  });
  assert.equal(raceReg.enrolledTopicKey, "抢跑到达话题", "SSE-before-POST race must resolve immediately upon registerZenTopicCreation");
  assert.equal(store.isZenTopic("抢跑到达话题"), true);

  // Case C: Manual rename migrates Zen membership cleanly
  assert.equal(store.renameZenTopic("抢跑到达话题", "重命名后的Zen话题"), true);
  assert.equal(store.isZenTopic("抢跑到达话题"), false);
  assert.equal(store.isZenTopic("重命名后的Zen话题"), true);
});

test("12. Zen organic depth scatter: front-to-back recency, non-grid scatter, determinism, anti-overlap & bounds", () => {
  const nowMs = Date.UTC(2026, 11, 23, 17, 30, 0);
  const zone = Layout.ZEN_COMFORT_ZONE;

  // 1. Scale sweep across 1..20 Zen topics: bounds, walkable clearance, anti-overlap, determinism & front-to-back recency
  for (const n of [1, 2, 3, 4, 6, 8, 12, 16, 20]) {
    const topics = Array.from({ length: n }, (_, i) => ({
      topic: `zen-org-${i}`,
      title: `zen-org-${i}`,
      pinned: false,
      latest_at: new Date(nowMs - i * 8 * 60_000).toISOString(),
      preview: `Zen 话题 ${i}`,
    }));
    const zenKeys = topics.map((t) => t.topic);
    const model = Store.computePastureModel({
      superSnap: {
        router: { alive: true, status: "idle" },
        topics,
        workers: [],
        entries: [],
        pending: [],
        waiting_timers: [],
      },
      manualMeadowTopics: zenKeys,
      zenMode: true,
      zenTopicKeys: zenKeys,
      nowMs,
    });

    const layA = Layout.computeLayout(model, "topic", { zenMode: true, zenTopicKeys: zenKeys, activitySortMode: "recent" });
    const layB = Layout.computeLayout(model, "topic", { zenMode: true, zenTopicKeys: zenKeys, activitySortMode: "recent" });

    assert.equal(layA.sheepNodes.length, n, `n=${n}: all Zen topics must be placed`);
    assert.deepEqual(
      layA.sheepNodes.map((s) => [s.key, s.x, s.y]),
      layB.sheepNodes.map((s) => [s.key, s.x, s.y]),
      `n=${n}: Zen organic layout must be 100% deterministic`
    );

    // Within ZEN_COMFORT_ZONE, walkable polygon & clear of mailbox collider
    for (const s of layA.sheepNodes) {
      assert.equal(s.zenPlaced, true);
      assert.ok(s.x >= zone.minX && s.x <= zone.maxX, `n=${n}: ${s.key} x=${s.x} escaped ZEN_COMFORT_ZONE`);
      assert.ok(s.y >= zone.minY && s.y <= zone.maxY, `n=${n}: ${s.key} y=${s.y} escaped ZEN_COMFORT_ZONE`);
      assert.ok(Layout.isPointInGroundPolygon(s.x, s.y, 0), `n=${n}: ${s.key} (${s.x},${s.y}) escaped walkable polygon`);
      assert.equal(Layout.isWalkable(s.x, s.y, 18), true, `n=${n}: ${s.key} (${s.x},${s.y}) collided with obstacle`);
    }

    // Anti-overlap minimum pairwise spacing
    const minReq = n <= 12 ? 120 : 95;
    for (let i = 0; i < layA.sheepNodes.length; i++) {
      for (let j = i + 1; j < layA.sheepNodes.length; j++) {
        const a = layA.sheepNodes[i];
        const b = layA.sheepNodes[j];
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        assert.ok(dist >= minReq, `n=${n}: ${a.key} & ${b.key} too close (${dist.toFixed(1)}px < ${minReq}px)`);
      }
    }

    // Front-to-back recency gradient (newest in foreground = larger Y & larger scale; oldest in back = smaller Y)
    const byRank = layA.sheepNodes.slice().sort((a, b) => a.activityRank - b.activityRank);
    if (n >= 2) {
      assert.ok(
        byRank[0].y > byRank[n - 1].y,
        `n=${n}: newest ${byRank[0].key} (y=${byRank[0].y}) must sit in front of oldest ${byRank[n - 1].key} (y=${byRank[n - 1].y})`
      );
      assert.ok(
        byRank[0].scale >= byRank[n - 1].scale,
        `n=${n}: newest perspective scale (${byRank[0].scale}) must be >= oldest (${byRank[n - 1].scale})`
      );
    }
    if (n >= 6) {
      const tier = Math.max(2, Math.floor(n / 3));
      const frontAvgY = byRank.slice(0, tier).reduce((s, x) => s + x.y, 0) / tier;
      const backAvgY = byRank.slice(-tier).reduce((s, x) => s + x.y, 0) / tier;
      assert.ok(
        frontAvgY - backAvgY >= 180,
        `n=${n}: recent front tier avg Y (${frontAvgY.toFixed(1)}) must sit well in front of older back tier (${backAvgY.toFixed(1)})`
      );
    }
  }

  // 2. Non-grid scatter check at 12 Zen topics: breaks horizontal rows & vertical columns
  const topics12 = Array.from({ length: 12 }, (_, i) => ({
    topic: `zen-scatter-${i}`,
    title: `zen-scatter-${i}`,
    latest_at: new Date(nowMs - i * 12 * 60_000).toISOString(),
  }));
  const keys12 = topics12.map((t) => t.topic);
  const model12 = Store.computePastureModel({
    superSnap: { router: { alive: true, status: "idle" }, topics: topics12, workers: [], entries: [], pending: [], waiting_timers: [] },
    manualMeadowTopics: keys12,
    zenMode: true,
    zenTopicKeys: keys12,
    nowMs,
  });
  const lay12 = Layout.computeLayout(model12, "topic", { zenMode: true, zenTopicKeys: keys12 });
  const xs12 = lay12.sheepNodes.map((s) => s.x);
  const ys12 = lay12.sheepNodes.map((s) => s.y);
  assert.ok(Math.max(...xs12) - Math.min(...xs12) >= 850, "12 Zen topics should scatter broadly across X in comfort zone");
  assert.ok(Math.max(...ys12) - Math.min(...ys12) >= 320, "12 Zen topics should span deep front-to-back Y in comfort zone");

  const rowBands = new Map();
  const colBands = new Map();
  for (const s of lay12.sheepNodes) {
    const rb = Math.round(s.y / 14);
    const cb = Math.round(s.x / 18);
    rowBands.set(rb, (rowBands.get(rb) || 0) + 1);
    colBands.set(cb, (colBands.get(cb) || 0) + 1);
  }
  assert.ok(Math.max(...rowBands.values()) <= 2, `Zen layout must break horizontal rows (max ${Math.max(...rowBands.values())} in 14px Y-band)`);
  assert.ok(Math.max(...colBands.values()) <= 2, `Zen layout must break vertical columns (max ${Math.max(...colBands.values())} in 18px X-band)`);
  assert.ok(rowBands.size >= 9, `12 Zen topics should scatter across >= 9 distinct Y-bands, got ${rowBands.size}`);

  // 3. Topic-ID determinism: different topic keys produce distinct jittered positions at same count
  const slotsAlpha = Layout.computeZenForegroundSlots(5, ["alpha-1", "alpha-2", "alpha-3", "alpha-4", "alpha-5"]);
  const slotsBeta = Layout.computeZenForegroundSlots(5, ["beta-9", "beta-8", "beta-7", "beta-6", "beta-5"]);
  assert.notDeepEqual(
    slotsAlpha.map((s) => [s.x, s.y]),
    slotsBeta.map((s) => [s.x, s.y]),
    "Different topic IDs must produce distinct deterministic jitter fingerprints"
  );
});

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

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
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
    _textContent: "",
    get textContent() {
      if (this.children.length > 0) return this.children.map((c) => c.textContent || "").join("");
      return this._textContent;
    },
    set textContent(v) {
      for (const ch of this.children) ch.parentNode = null;
      this.children.length = 0;
      this._textContent = String(v ?? "");
    },
    title: "",
    type: "",
    src: "",
    alt: "",
    loading: "",
    dataset: {},
    style: {},
    children: [],
    parentNode: null,
    scrollTop: 0,
    clientHeight: 320,
    scrollHeight: 240,
    value: "",
    disabled: false,
    hidden: false,
    focus() {},
    blur() {},
    setSelectionRange() {},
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
    getBoundingClientRect() {
      return { left: 18, top: 140, width: 144, height: 86 };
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
    setAttribute(k, v) {
      attrs.set(k, String(v));
      if (k === "class") this.className = String(v);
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
      const type = typeof ev === "string" ? ev : ev.type;
      const list = listeners.get(type) || [];
      const payload = typeof ev === "string"
        ? { type, target: this, preventDefault() {}, stopPropagation() {} }
        : ev;
      for (const fn of list.slice()) fn(payload);
    },
    click() {
      this.dispatchEvent({ type: "click", target: this, preventDefault() {}, stopPropagation() {} });
    },
    append(...nodes) {
      for (const n of nodes) {
        if (n === null || n === undefined) continue;
        if (typeof n === "string" || typeof n === "number") {
          const txt = { nodeType: 3, textContent: String(n), parentNode: this, children: [] };
          this.children.push(txt);
          continue;
        }
        if (n._isFrag) {
          for (const c of n.children.slice()) this.append(c);
          n.children.length = 0;
          continue;
        }
        if (n.parentNode && Array.isArray(n.parentNode.children)) {
          const idx = n.parentNode.children.indexOf(n);
          if (idx >= 0) n.parentNode.children.splice(idx, 1);
        }
        n.parentNode = this;
        this.children.push(n);
      }
    },
    prepend(...nodes) {
      for (let i = nodes.length - 1; i >= 0; i--) {
        const n = nodes[i];
        if (n === null || n === undefined) continue;
        if (typeof n === "string" || typeof n === "number") {
          this.children.unshift({ nodeType: 3, textContent: String(n), parentNode: this, children: [] });
          continue;
        }
        n.parentNode = this;
        this.children.unshift(n);
      }
    },
    appendChild(n) { this.append(n); return n; },
    replaceChildren(...nodes) {
      for (const ch of this.children) ch.parentNode = null;
      this.children.length = 0;
      this.append(...nodes);
    },
    matches(sel) {
      if (!sel) return false;
      return sel.split(",").some((part) => {
        const s = part.trim();
        if (!s) return false;
        const tokens = s.match(/([.#]?[^.#\s]+)/g) || [];
        return tokens.every((tok) => {
          if (tok.startsWith(".")) return this.classList.contains(tok.slice(1));
          if (tok.startsWith("#")) return this.id === tok.slice(1);
          return this.tagName.toLowerCase() === tok.toLowerCase();
        });
      });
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
        for (const ch of n.children || []) {
          if (ch.matches && ch.matches(sel)) out.push(ch);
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

function loadStageStrip() {
  const doc = {
    createElement: (tag) => makeFakeElement(tag),
    createElementNS: (_ns, tag) => makeFakeElement(tag),
  };
  const sandbox = {
    console, Date, Math, JSON, Map, Set, Array, Object, Number, String, Boolean,
    document: doc,
    window: {},
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  loadScript("static/stage_strip.js", sandbox);
  return { Mod: sandbox.window.ColliePastureStageStrip, doc };
}

test("6-tier sorting & Agent terminology: Pin > attention > unread > working > recent > pure scheduled", () => {
  const { Mod } = loadStageStrip();
  const topics = [
    { key: "IdleOld", title: "IdleOld", state: "idle", latestAt: "2026-12-28T06:00:00Z", latestMsgMs: 100 },
    { key: "SchedPure", title: "SchedPure", state: "scheduled", hasWaitingTimer: true, timerCountdown: "5m", latestMsgMs: 500 },
    { key: "SchedUnread", title: "SchedUnread", state: "scheduled", hasWaitingTimer: true, timerCountdown: "12m", hasUnread: true, unreadCount: 1, latestMsgMs: 650 },
    { key: "IdleUnread", title: "IdleUnread", state: "idle", hasUnread: true, unreadCount: 1, latestMsgMs: 700 },
    { key: "WorkUnread", title: "WorkUnread", state: "working", workingCount: 1, hasUnread: true, unreadCount: 2, latestMsgMs: 680 },
    { key: "Work1", title: "Work1", state: "working", workingCount: 1, latestMsgMs: 200 },
    { key: "Work2", title: "Work2", state: "working", workingCount: 2, latestMsgMs: 150 },
    { key: "Attn1", title: "Attn1", state: "attention", attentionTotal: 2, latestMsgMs: 50 },
    { key: "Attn2", title: "Attn2", state: "attention", attentionTotal: 1, latestMsgMs: 999 },
    { key: "IdleNew", title: "IdleNew", state: "idle", latestAt: "2026-12-28T08:50:00Z", latestMsgMs: 900 },
  ];

  const sorted = Mod.sortStageTopics(topics);
  assert.deepEqual(
    Array.from(sorted, (t) => t.key),
    ["Attn1", "Attn2", "IdleUnread", "WorkUnread", "SchedUnread", "Work2", "Work1", "IdleNew", "IdleOld", "SchedPure"],
    "strictly ranks attention (by count desc) > unread (by recency desc, ahead of working) > working (by Agent count desc) > recent (by recency desc) > pure scheduled"
  );

  assert.equal(Mod.formatStageTopicStatus(sorted[0]).label, "2 项待拍板");
  assert.equal(Mod.formatStageTopicStatus(sorted[0]).dotClass, "is-attn");
  assert.equal(Mod.formatStageTopicStatus(sorted[3]).label, "1 Agent 运行中 · 未读");
  assert.equal(Mod.formatStageTopicStatus(sorted[3]).dotClass, "is-unread");
  assert.equal(Mod.formatStageTopicStatus(sorted[4]).label, "定时 · 12m · 未读");
  assert.equal(Mod.formatStageTopicStatus(sorted[4]).dotClass, "is-unread");
  assert.equal(Mod.formatStageTopicStatus(sorted[5]).label, "2 Agent 运行中");
  assert.ok(!Mod.formatStageTopicStatus(sorted[5]).label.includes("只在跑"));
  assert.equal(Mod.formatStageTopicStatus(sorted[5]).dotClass, "is-working");
  assert.equal(Mod.formatStageTopicStatus({ key: "W0", state: "working", workingCount: 0, routerBusy: true }).label, "Agent 执行中");
  assert.equal(Mod.formatStageTopicStatus(sorted[7], { formatDuration: () => "3m" }).label, "3m前");
  assert.equal(Mod.formatStageTopicStatus(sorted[9]).label, "定时 · 5m");
  assert.equal(Mod.formatStageTopicStatus(sorted[9]).dotClass, "is-scheduled");
  assert.equal(Mod.isStageTopicStacked(sorted[0]), true, "multi-attention topic shows stacked rear card");
  assert.equal(Mod.isStageTopicStacked(sorted[5]), true, "multi-Agent topic shows stacked rear card");
  assert.equal(Mod.isStageTopicStacked(sorted[6]), false);

  // Verify exact 6-tier display hierarchy:
  // Pin 固定 > 待拍板 > 未读消息 > 运行中 > 最近交流 (strictly by real conversation recency, NEVER drawer-return MRU) > 纯等待定时
  const display = Mod.buildStageDisplayItems({
    topics: [
      { key: "PinnedIdle", title: "PinnedIdle", state: "idle", latestMsgMs: 10 },
      { key: "Attn", title: "Attn", state: "attention", attentionTotal: 1, latestMsgMs: 20 },
      { key: "UnreadChat", title: "UnreadChat", state: "idle", hasUnread: true, unreadCount: 1, latestMsgMs: 25 },
      { key: "Work", title: "Work", state: "working", workingCount: 2, latestMsgMs: 300 },
      { key: "ReturnedIdle", title: "ReturnedIdle", state: "idle", latestMsgMs: 40 },
      { key: "RecentChat", title: "RecentChat", state: "idle", latestMsgMs: 800 },
      { key: "PureTimer", title: "PureTimer", state: "scheduled", hasWaitingTimer: true, timerCountdown: "30m", latestMsgMs: 950 },
    ],
    pinnedTopicKeys: ["PinnedIdle"],
    recentReturnedKeys: ["ReturnedIdle"],
    viewportHeight: 900,
    maxCardsPref: "8",
  });
  assert.deepEqual(
    Array.from(display.visible, (t) => t.key),
    ["PinnedIdle", "Attn", "UnreadChat", "Work", "RecentChat", "ReturnedIdle", "PureTimer"],
    "merely returning a drawer from primary stage must NEVER leapfrog a topic with a newer real conversation"
  );
});

test("height-adaptive visible cap (4-6 cards) and overflow paging without scrollbar", () => {
  const { Mod } = loadStageStrip();
  assert.equal(Mod.resolveStageVisibleCap(680), 4);
  assert.equal(Mod.resolveStageVisibleCap(820), 5);
  assert.equal(Mod.resolveStageVisibleCap(960), 6);

  const topics = Array.from({ length: 9 }, (_, i) => ({
    key: `T${i + 1}`,
    title: `话题${i + 1}`,
    state: "idle",
    latestMsgMs: 1000 - i * 10,
  }));

  const d1 = Mod.buildStageDisplayItems({ topics, viewportHeight: 820, pageOffset: 0 });
  assert.equal(d1.cap, 5);
  assert.equal(d1.visible.length, 5);
  assert.equal(d1.overflowCount, 4);
  assert.equal(d1.remainingBelow, 4);

  const d2 = Mod.buildStageDisplayItems({ topics, viewportHeight: 680, pageOffset: 3 });
  assert.equal(d2.cap, 4);
  assert.equal(d2.visible.length, 4);
  assert.equal(d2.visible[0].key, "T4");
  assert.equal(d2.remainingBelow, 2);
});

test("macOS Stage Manager interactive flow: Stage Swap, returning card animation, stacked micro-windows, Pin compatibility, overflow pill & responsive collapse", () => {
  const { Mod } = loadStageStrip();
  const stripEl = makeFakeElement("aside");
  const listEl = makeFakeElement("div");
  const countEl = makeFakeElement("span");
  const collapseBtn = makeFakeElement("button");
  const overflowBtn = makeFakeElement("button");
  const toggleBtn = makeFakeElement("button");
  const toggleBadgeEl = makeFakeElement("span");
  const storage = makeMemoryStorage();

  const selected = [];
  const hovered = [];
  const pinToggled = [];
  let overflowClicks = 0;

  let viewportW = 1440;
  let viewportH = 820;
  const strip = Mod.createStageStrip({
    stripEl,
    listEl,
    countEl,
    collapseBtn,
    overflowBtn,
    toggleBtn,
    toggleBadgeEl,
    storage,
    getViewportWidth: () => viewportW,
    getViewportHeight: () => viewportH,
    getSkinId: () => "mario",
    spritesMod: {
      resolveSkinSheepCharacter: (_skin, key) => ({ id: key, src: `/skins/mario/${key}.webp`, sheetLayout: "single" }),
    },
    formatDuration: () => "2m",
    onSelectTopic: (k, _tp, _st, meta) => selected.push({ key: k, hasRect: Boolean(meta && meta.sourceRect) }),
    onHoverTopic: (k) => hovered.push(k),
    onTogglePinDrawer: (k) => pinToggled.push(k),
    onOverflowClick: () => { overflowClicks += 1; },
  });

  const topics = [
    { key: "TopicIdle1", title: "接口文档整理", state: "idle", hasUnread: true, unreadCount: 1, latestAt: "2026-12-28T08:00:00Z", latestMsgMs: 600, entries: [{ role: "user" }, { role: "collie" }] },
    { key: "TopicAttn", title: "推理内核重构", state: "attention", attentionTotal: 2, attentionCards: [{ options: ["批准方案", "先压测"] }], latestMsgMs: 500 },
    { key: "TopicWork", title: "草原皮肤动效", state: "working", workingCount: 2, latestMsgMs: 400 },
    { key: "TopicSched", title: "每日指标巡检", state: "scheduled", hasWaitingTimer: true, timerCountdown: "14m", latestMsgMs: 300 },
    { key: "TopicIdle2", title: "旧话题A", state: "idle", latestMsgMs: 200 },
    { key: "TopicIdle3", title: "旧话题B", state: "idle", latestMsgMs: 100 },
    { key: "TopicIdle4", title: "旧话题C", state: "idle", latestMsgMs: 50 },
  ];

  // Open TopicWork on primary floating stage, TopicAttn pinned on stage
  strip.update({
    topics,
    activeTopicKey: "TopicWork",
    primaryTopicKey: "TopicWork",
    pinnedTopicKeys: ["TopicAttn"],
    gameModeActive: false,
  });

  assert.equal(countEl.textContent, "7");
  assert.equal(stripEl.classList.contains("hidden"), false, "wide screen (>=1100px) defaults to expanded");
  assert.equal(toggleBtn.classList.contains("hidden"), true);

  // Stage Swap: TopicWork (primary open floating drawer) is excluded from left stack; cap=5 out of 6 eligible => 1 remaining
  const cards = listEl.querySelectorAll(".stage-card");
  assert.equal(cards.length, 5, "capped at 5 cards on 820px viewport");
  assert.ok(!cards.some((c) => c.dataset.topicKey === "TopicWork"), "primary open topic leaves the left stack");
  assert.equal(cards[0].dataset.topicKey, "TopicAttn", "pinned attention topic stays at top");
  assert.equal(cards[0].classList.contains("is-pinned"), true);
  assert.equal(cards[0].classList.contains("is-stacked"), true);
  assert.ok(cards[0].querySelector(".stage-card-stack-back"), "stacked card renders rear shadow card");
  assert.ok(cards[0].querySelector(".stage-skel-attn-bar"), "attention card renders micro approval skeleton");
  assert.ok(cards[0].querySelector(".stage-avatar-img").src.includes("TopicAttn.webp"));
  assert.equal(cards[1].dataset.topicKey, "TopicIdle1", "recently chatted/unread topic sits ahead of pure scheduled timer");
  assert.ok(!cards.some((c) => c.dataset.topicKey === "TopicSched"), "pure scheduled timer sits in last slot behind recent topics");
  assert.equal(overflowBtn.classList.contains("hidden"), false);
  assert.equal(overflowBtn.textContent, "还有 1 个话题 ▾");

  // Wheel down pages through overflow stack without scrollbar, revealing pure scheduled timer at bottom
  listEl.dispatchEvent({ type: "wheel", deltaY: 120, preventDefault() {}, stopPropagation() {} });
  assert.equal(strip.getPageOffset(), 1);
  assert.equal(overflowBtn.textContent, "前 1 个话题 ▴");

  // Clicking overflow pill triggers search callback
  overflowBtn.click();
  assert.equal(overflowClicks, 1);

  // Hover & click card passes sourceRect for FLIP fly-in
  const schedCard = listEl.querySelectorAll(".stage-card").find((c) => c.dataset.topicKey === "TopicSched");
  assert.ok(schedCard && schedCard.querySelector(".stage-skel-sched-pill"), "scheduled card renders micro timer skeleton");
  schedCard.dispatchEvent({ type: "mouseenter" });
  assert.equal(hovered[0], "TopicSched");
  schedCard.click();
  assert.deepEqual(selected, [{ key: "TopicSched", hasRect: true }]);

  // Stage Swap transition: TopicSched enters primary stage, previous primary TopicWork returns to left stack with .is-returning
  strip.update({
    topics,
    activeTopicKey: "TopicSched",
    primaryTopicKey: "TopicSched",
    pinnedTopicKeys: ["TopicAttn"],
    gameModeActive: false,
  });
  const afterSwapCards = listEl.querySelectorAll(".stage-card");
  assert.ok(!afterSwapCards.some((c) => c.dataset.topicKey === "TopicSched"), "newly active primary topic leaves left stack");
  const returnedWorkCard = afterSwapCards.find((c) => c.dataset.topicKey === "TopicWork");
  assert.ok(returnedWorkCard, "previous primary topic returns to left stack");
  assert.equal(returnedWorkCard.classList.contains("is-returning"), true, "returned topic plays smooth return animation");
  assert.ok(returnedWorkCard.querySelector(".stage-skel-work-bar"), "working card renders micro Agent progress bar");

  // Click quick pin button toggles pin WITHOUT double-firing card select
  const pinBtn = returnedWorkCard.querySelector(".stage-card-pin-btn");
  pinBtn.click();
  assert.deepEqual(pinToggled, ["TopicWork"]);
  assert.equal(selected.length, 1);

  // Collapse on desktop persists to localStorage
  collapseBtn.click();
  assert.equal(stripEl.classList.contains("hidden"), true);
  assert.equal(toggleBtn.classList.contains("hidden"), false);
  assert.equal(toggleBadgeEl.textContent, "!1", "collapsed toggle pill displays attention count badge");
  assert.equal(storage.getItem(Mod.STORAGE_STAGE_STRIP_COLLAPSED), "1");

  // Re-expanding persists "0"
  toggleBtn.click();
  assert.equal(stripEl.classList.contains("hidden"), false);
  assert.equal(storage.getItem(Mod.STORAGE_STAGE_STRIP_COLLAPSED), "0");

  // Narrow viewport (<1100px) auto-collapses without overwriting desktop preference
  viewportW = 960;
  viewportH = 680;
  strip.handleResize();
  assert.equal(stripEl.classList.contains("hidden"), true, "narrow viewport auto-collapses strip");
  assert.equal(toggleBtn.classList.contains("hidden"), false);
  assert.equal(storage.getItem(Mod.STORAGE_STAGE_STRIP_COLLAPSED), "0", "narrow auto-collapse does not overwrite desktop pref");

  // Expanding on narrow viewport opens overlay with compact 4-card cap; resizing back restores wide desktop state
  toggleBtn.click();
  assert.equal(stripEl.classList.contains("is-narrow-overlay"), true);
  assert.equal(stripEl.classList.contains("is-compact"), true);
  assert.equal(listEl.querySelectorAll(".stage-card").length, 4);

  viewportW = 1440;
  viewportH = 920;
  strip.handleResize();
  assert.equal(stripEl.classList.contains("hidden"), false);
  assert.equal(stripEl.classList.contains("is-narrow-overlay"), false);
  assert.equal(listEl.querySelectorAll(".stage-card").length, 6, "tall viewport (>=900px) adapts to 6 cards");

  // Game mode hides both rail and toggle pill
  strip.update({ topics, activeTopicKey: "", primaryTopicKey: "", pinnedTopicKeys: [], gameModeActive: true });
  assert.equal(stripEl.classList.contains("hidden"), true);
  assert.equal(toggleBtn.classList.contains("hidden"), true);
});

test("configurable card count preference: auto (4-6), manual presets (3-10), safe viewport clamping, persistence & quick-cycle pill", () => {
  const { Mod } = loadStageStrip();

  // Normalization & preset cycling
  assert.equal(Mod.normalizeStageMaxCards(null), "auto");
  assert.equal(Mod.normalizeStageMaxCards("auto"), "auto");
  assert.equal(Mod.normalizeStageMaxCards(2), "3");
  assert.equal(Mod.normalizeStageMaxCards("8"), "8");
  assert.equal(Mod.normalizeStageMaxCards(99), "10");
  assert.equal(Mod.nextStageMaxCardsPreset("auto"), "3");
  assert.equal(Mod.nextStageMaxCardsPreset("6"), "8");
  assert.equal(Mod.nextStageMaxCardsPreset("10"), "auto");

  // Layout safety invariant across all presets and viewport heights:
  // total card stack height NEVER exceeds safe available height between zone bar and footer
  for (const vh of [540, 640, 760, 820, 900, 1080]) {
    for (const pref of ["auto", "3", "4", "5", "6", "8", "10"]) {
      const m = Mod.resolveStageLayoutMetrics(vh, pref);
      const totalH = m.activeCount * m.cardHeight + Math.max(0, m.activeCount - 1) * m.gap;
      assert.ok(
        totalH <= m.availH,
        `vh=${vh} pref=${pref}: totalH ${totalH} must fit within safe availH ${m.availH}`
      );
      assert.ok(m.cardHeight >= Mod.STAGE_CARD_MIN_H && m.cardHeight <= Mod.STAGE_CARD_MAX_H);
      assert.ok(m.cardWidth >= 132 && m.cardWidth <= Mod.STAGE_CARD_MAX_W);
    }
  }

  // Manual 10 on tall desktop (900px) fits all 10 cards in dense mode
  const mTall10 = Mod.resolveStageLayoutMetrics(900, "10");
  assert.equal(mTall10.effectiveCap, 10);
  assert.equal(mTall10.clampedByViewport, false);
  assert.equal(mTall10.density, "dense");

  // Manual 10 on short screen (640px) safely clamps to prevent HUD/footer collision
  const mShort10 = Mod.resolveStageLayoutMetrics(640, "10");
  assert.equal(mShort10.clampedByViewport, true);
  assert.ok(mShort10.effectiveCap < 10 && mShort10.effectiveCap >= 4);

  // Interactive quick-cycle button + persistence + Shift+click settings jump + external sync
  const stripEl = makeFakeElement("aside");
  const listEl = makeFakeElement("div");
  const countPrefBtn = makeFakeElement("button");
  const overflowBtn = makeFakeElement("button");
  const storage = makeMemoryStorage({ [Mod.STORAGE_STAGE_STRIP_MAX_CARDS]: "8" });
  const prefChanges = [];
  let openedSettings = 0;

  const topics = Array.from({ length: 12 }, (_, i) => ({
    key: `Cfg${i + 1}`,
    title: `话题${i + 1}`,
    state: i === 0 ? "attention" : (i === 1 ? "working" : "idle"),
    workingCount: i === 1 ? 2 : 0,
    attentionTotal: i === 0 ? 1 : 0,
    latestMsgMs: 2000 - i * 10,
  }));

  let vh = 900;
  const strip = Mod.createStageStrip({
    stripEl,
    listEl,
    countPrefBtn,
    overflowBtn,
    storage,
    getViewportWidth: () => 1440,
    getViewportHeight: () => vh,
    onMaxCardsChange: (v) => prefChanges.push(v),
    onOpenSettings: () => { openedSettings += 1; },
  });

  strip.update({ topics, activeTopicKey: "", primaryTopicKey: "", pinnedTopicKeys: [], gameModeActive: false });
  assert.equal(strip.getMaxCards(), "8", "loads persisted stageStripMaxCards from localStorage");
  assert.equal(listEl.querySelectorAll(".stage-card").length, 8);
  assert.equal(countPrefBtn.textContent, "8张");
  assert.equal(countPrefBtn.classList.contains("is-custom"), true);
  assert.equal(overflowBtn.textContent, "还有 4 个话题 ▾");

  // Click quick pill cycles 8 -> 10
  countPrefBtn.click();
  assert.equal(strip.getMaxCards(), "10");
  assert.equal(storage.getItem(Mod.STORAGE_STAGE_STRIP_MAX_CARDS), "10");
  assert.deepEqual(prefChanges, ["10"]);
  assert.equal(listEl.querySelectorAll(".stage-card").length, 10);
  assert.equal(stripEl.classList.contains("is-dense"), true);

  // Shift+click opens settings directly without mutating count
  countPrefBtn.dispatchEvent({ type: "click", shiftKey: true, preventDefault() {}, stopPropagation() {} });
  assert.equal(openedSettings, 1);
  assert.equal(strip.getMaxCards(), "10");

  // Right-click opens settings directly
  countPrefBtn.dispatchEvent({ type: "contextmenu", preventDefault() {}, stopPropagation() {} });
  assert.equal(openedSettings, 2);

  // External settings update (silent: true) updates DOM without re-firing onMaxCardsChange
  strip.setMaxCards("3", { silent: true });
  assert.equal(strip.getMaxCards(), "3");
  assert.equal(listEl.querySelectorAll(".stage-card").length, 3);
  assert.equal(countPrefBtn.textContent, "3张");
  assert.deepEqual(prefChanges, ["10"]);

  // Verify settings.js registry exposes stageStripMaxCards cleanly
  const settingsSandbox = { console, Date, Math, JSON, Map, Set, Array, Object, Number, String, Boolean, window: {} };
  settingsSandbox.globalThis = settingsSandbox;
  vm.createContext(settingsSandbox);
  loadScript("static/settings.js", settingsSandbox);
  const SettingsMod = settingsSandbox.window.ColliePastureSettings;
  const sStorage = makeMemoryStorage();
  const mgr = SettingsMod.createSettingsManager({ storage: sStorage });
  assert.equal(mgr.get("stageStripMaxCards"), "auto");
  mgr.set("stageStripMaxCards", "8");
  assert.equal(mgr.get("stageStripMaxCards"), "8");
  assert.equal(sStorage.getItem(Mod.STORAGE_STAGE_STRIP_MAX_CARDS), "8");
  mgr.reset();
  assert.equal(mgr.get("stageStripMaxCards"), "auto");
});

test("static wiring & Zero-Chrome 3D CSS guard: server.py, index.html, style.css register macOS Stage Manager", () => {
  const serverPy = fs.readFileSync(path.join(ROOT, "server.py"), "utf8");
  const indexHtml = fs.readFileSync(path.join(ROOT, "static/index.html"), "utf8");
  const styleCss = fs.readFileSync(path.join(ROOT, "static/style.css"), "utf8");
  assert.ok(serverPy.includes('"/stage_strip.js"'), "server.py must whitelist /stage_strip.js");
  assert.ok(indexHtml.includes('id="stage-strip"'), "index.html must include #stage-strip");
  assert.ok(indexHtml.includes('id="stage-strip-count-btn"'), "index.html must include #stage-strip-count-btn");
  assert.ok(indexHtml.includes('id="stage-strip-overflow"'), "index.html must include #stage-strip-overflow");
  assert.ok(indexHtml.includes('id="stage-strip-toggle"'), "index.html must include #stage-strip-toggle");
  assert.ok(!indexHtml.includes("stage-strip-head"), "Zero-Chrome Stage Manager omits sidebar header bar");
  assert.ok(indexHtml.includes('src="./stage_strip.js"'), "index.html must load ./stage_strip.js");
  assert.ok(styleCss.includes("perspective: 900px"), "style.css configures 3D perspective");
  assert.ok(
    styleCss.includes("rotateY(22deg)") || styleCss.includes("--stage-card-tilt: 22deg"),
    "style.css configures 22deg default 3D tilt"
  );
  assert.ok(styleCss.includes(':root[data-eco-mode="1"] .stage-card'), "style.css degrades gracefully in eco mode");
});

test("regression: opening, switching, or closing a drawer NEVER promotes a topic in '最近交流'; only real conversation/interaction does", () => {
  const { Mod } = loadStageStrip();
  const stripEl = makeFakeElement("aside");
  const listEl = makeFakeElement("div");
  const strip = Mod.createStageStrip({
    stripEl,
    listEl,
    storage: makeMemoryStorage(),
    getViewportWidth: () => 1440,
    getViewportHeight: () => 920,
    initialMaxCards: "8",
  });

  const baseTopics = [
    { key: "RecentChat", title: "RecentChat", state: "idle", latestMsgMs: 5000 },
    { key: "MidChat", title: "MidChat", state: "idle", latestMsgMs: 3000 },
    { key: "OldChat", title: "OldChat", state: "idle", latestMsgMs: 1000 },
    { key: "PureTimer", title: "PureTimer", state: "scheduled", hasWaitingTimer: true, timerCountdown: "15m", latestMsgMs: 9000 },
  ];
  const visibleKeys = () => listEl.querySelectorAll(".stage-card").map((c) => c.dataset.topicKey);

  // Initial order strictly by tier + real conversation recency
  strip.update({ topics: baseTopics, activeTopicKey: "", primaryTopicKey: "", pinnedTopicKeys: [], gameModeActive: false });
  assert.deepEqual(visibleKeys(), ["RecentChat", "MidChat", "OldChat", "PureTimer"]);

  // 1. Open OldChat drawer (browse only), then close it -> OldChat returns with visual .is-returning, NEVER promoted
  strip.update({ topics: baseTopics, activeTopicKey: "OldChat", primaryTopicKey: "OldChat", pinnedTopicKeys: [], gameModeActive: false });
  assert.deepEqual(visibleKeys(), ["RecentChat", "MidChat", "PureTimer"]);
  strip.update({ topics: baseTopics, activeTopicKey: "", primaryTopicKey: "", pinnedTopicKeys: [], gameModeActive: false });
  assert.deepEqual(visibleKeys(), ["RecentChat", "MidChat", "OldChat", "PureTimer"], "browsing OldChat must not move it ahead of RecentChat/MidChat");
  const returnedOld = listEl.querySelectorAll(".stage-card").find((c) => c.dataset.topicKey === "OldChat");
  assert.equal(returnedOld.classList.contains("is-returning"), true, "visual return animation still plays on its rightful slot");

  // 2. Open PureTimer drawer, switch to MidChat, then close -> PureTimer stays in scheduled tier (last) and MidChat stays behind RecentChat
  strip.update({ topics: baseTopics, activeTopicKey: "PureTimer", primaryTopicKey: "PureTimer", pinnedTopicKeys: [], gameModeActive: false });
  strip.update({ topics: baseTopics, activeTopicKey: "MidChat", primaryTopicKey: "MidChat", pinnedTopicKeys: [], gameModeActive: false });
  assert.deepEqual(visibleKeys(), ["RecentChat", "OldChat", "PureTimer"], "switching away from PureTimer must not promote PureTimer into recent band");
  strip.update({ topics: baseTopics, activeTopicKey: "", primaryTopicKey: "", pinnedTopicKeys: [], gameModeActive: false });
  assert.deepEqual(visibleKeys(), ["RecentChat", "MidChat", "OldChat", "PureTimer"], "switching/closing drawers never distorts recent conversation order");

  // 3. Real interaction (lastInteractMs updated by user reply/decision/spawn) DOES promote OldChat ahead of RecentChat
  const afterInteract = baseTopics.map((t) => (t.key === "OldChat" ? { ...t, lastInteractMs: 8000 } : t));
  strip.update({ topics: afterInteract, activeTopicKey: "", primaryTopicKey: "", pinnedTopicKeys: [], gameModeActive: false });
  assert.deepEqual(visibleKeys(), ["OldChat", "RecentChat", "MidChat", "PureTimer"], "real user interaction immediately promotes OldChat");

  // 4. New Agent reply (newer latestMsgMs + unread -> then read) promotes MidChat ahead of OldChat
  const afterReplyUnread = afterInteract.map((t) => (t.key === "MidChat" ? { ...t, latestMsgMs: 9500, hasUnread: true, unreadCount: 1 } : t));
  strip.update({ topics: afterReplyUnread, activeTopicKey: "", primaryTopicKey: "", pinnedTopicKeys: [], gameModeActive: false });
  assert.deepEqual(visibleKeys(), ["MidChat", "OldChat", "RecentChat", "PureTimer"], "unread new reply jumps to unread tier");

  const afterReplyRead = afterReplyUnread.map((t) => (t.key === "MidChat" ? { ...t, hasUnread: false, unreadCount: 0 } : t));
  strip.update({ topics: afterReplyRead, activeTopicKey: "", primaryTopicKey: "", pinnedTopicKeys: [], gameModeActive: false });
  assert.deepEqual(visibleKeys(), ["MidChat", "OldChat", "RecentChat", "PureTimer"], "after reading the new reply, MidChat stays #1 in recent tier by real latestMsgMs");
});

test("regression: Store + StageStrip decouple markTopicRead/openDrawer from lastInteractMs, while recordTopicInteraction & new replies promote properly", () => {
  const doc = {
    createElement: (tag) => makeFakeElement(tag),
    createElementNS: (_ns, tag) => makeFakeElement(tag),
    hidden: false,
  };
  const sandbox = {
    console, Date, Math, JSON, Map, Set, Array, Object, Number, String, Boolean,
    document: doc,
    window: {},
    setTimeout,
    clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  loadScript("static/store.js", sandbox);
  loadScript("static/stage_strip.js", sandbox);

  const StoreMod = sandbox.window.ColliePastureStore;
  const StageMod = sandbox.window.ColliePastureStageStrip;
  const storage = makeMemoryStorage();

  const t0 = Date.parse("2026-12-29T10:00:00.000Z");
  let clockMs = t0 + 60_000;
  const liveStore = StoreMod.createLiveStore({
    storage,
    now: () => clockMs,
  });

  const makeSnap = ({ extraEntries = [], topicOverrides = {} } = {}) => ({
    router: { alive: true, status: "idle" },
    topic_read_cursors: { recenttopic: "e10", oldtopic: "e2", schedtopic: "e1" },
    topic_read_floor: "e1",
    topics: [
      { topic: "RecentTopic", title: "RecentTopic", latest_at: new Date(t0 + 50_000).toISOString(), unread: false, ...(topicOverrides.RecentTopic || {}) },
      { topic: "UnreadOld", title: "UnreadOld", latest_at: new Date(t0 + 20_000).toISOString(), unread: true, ...(topicOverrides.UnreadOld || {}) },
      { topic: "OldTopic", title: "OldTopic", latest_at: new Date(t0 + 10_000).toISOString(), unread: false, ...(topicOverrides.OldTopic || {}) },
      { topic: "SchedTopic", title: "SchedTopic", latest_at: new Date(t0 + 55_000).toISOString(), unread: false, has_waiting_timer: true, waiting_timer_next_run: new Date(t0 + 300_000).toISOString(), ...(topicOverrides.SchedTopic || {}) },
    ],
    entries: [
      { id: "e1", topic: "SchedTopic", role: "collie", text: "timer ready", at: new Date(t0 + 55_000).toISOString() },
      { id: "e2", topic: "OldTopic", role: "collie", text: "old reply", at: new Date(t0 + 10_000).toISOString() },
      { id: "e5", topic: "UnreadOld", role: "collie", text: "unread reply", at: new Date(t0 + 20_000).toISOString() },
      { id: "e10", topic: "RecentTopic", role: "collie", text: "recent reply", at: new Date(t0 + 50_000).toISOString() },
      ...extraEntries,
    ],
    workers: [],
    pending: [],
  });

  const applySnap = (opts) => {
    liveStore.state.superSnap = makeSnap(opts);
    liveStore.state.stateSnap = { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] };
    liveStore.recompute("test-snap");
  };
  applySnap();

  const listEl = makeFakeElement("div");
  const strip = StageMod.createStageStrip({
    stripEl: makeFakeElement("aside"),
    listEl,
    storage: makeMemoryStorage(),
    getViewportWidth: () => 1440,
    getViewportHeight: () => 920,
    initialMaxCards: "8",
  });
  const sync = (primaryKey = "") => {
    const m = liveStore.getModel();
    strip.update({ topics: m.meadowTopics, activeTopicKey: primaryKey, primaryTopicKey: primaryKey, pinnedTopicKeys: [], gameModeActive: false });
    return listEl.querySelectorAll(".stage-card").map((c) => c.dataset.topicKey);
  };

  // Initial: UnreadOld (unread tier) > RecentTopic (50s) > OldTopic (10s) > SchedTopic (scheduled)
  assert.deepEqual(sync(""), ["UnreadOld", "RecentTopic", "OldTopic", "SchedTopic"]);

  // Open OldTopic drawer & markTopicRead (browse-only) -> close drawer
  liveStore.setOpenTopicKey("OldTopic");
  liveStore.markTopicRead("OldTopic");
  sync("OldTopic");
  liveStore.setOpenTopicKey("");
  assert.deepEqual(sync(""), ["UnreadOld", "RecentTopic", "OldTopic", "SchedTopic"], "opening + marking read OldTopic must NOT write lastInteractAt or boost its sort rank");
  assert.equal(storage.getItem(StoreMod.STORAGE_LAST_INTERACT), null, "browse/mark-read must leave STORAGE_LAST_INTERACT untouched");

  // Open UnreadOld drawer -> auto markTopicRead clears unread badge -> close drawer:
  // UnreadOld leaves tier 3 (unread) and settles in tier 1 at its real message time (20s: behind RecentTopic 50s, ahead of OldTopic 10s)
  liveStore.setOpenTopicKey("UnreadOld");
  liveStore.markTopicRead("UnreadOld");
  sync("UnreadOld");
  liveStore.setOpenTopicKey("");
  const unreadPenAfter = liveStore.getModel().allPens.find((p) => p.key === "UnreadOld");
  assert.equal(unreadPenAfter.hasUnread, false, "unread red dot cleared normally");
  assert.deepEqual(sync(""), ["RecentTopic", "UnreadOld", "OldTopic", "SchedTopic"], "reading UnreadOld without replying ranks it strictly by real message time (20s < 50s)");

  // Open SchedTopic & markAllTopicsRead -> close drawer: SchedTopic remains in scheduled tier
  liveStore.setOpenTopicKey("SchedTopic");
  liveStore.markAllTopicsRead();
  sync("SchedTopic");
  liveStore.setOpenTopicKey("");
  assert.deepEqual(sync(""), ["RecentTopic", "UnreadOld", "OldTopic", "SchedTopic"], "browsing SchedTopic & markAllTopicsRead must not promote SchedTopic");

  // Now simulate real user conversation on OldTopic (e.g. reply / pickDecision / sendToAgent)
  clockMs = t0 + 90_000;
  assert.equal(liveStore.recordTopicInteraction("OldTopic", clockMs), true);
  assert.deepEqual(sync(""), ["OldTopic", "RecentTopic", "UnreadOld", "SchedTopic"], "real user interaction immediately promotes OldTopic to #1 in recent tier");
  const oldPen = liveStore.getModel().allPens.find((p) => p.key === "OldTopic");
  assert.equal(oldPen.lastInteractMs, clockMs);

  // Rename preserves recorded real interaction timestamp
  assert.equal(liveStore.renameTopicInteraction("OldTopic", "OldTopicRenamed"), true);
  assert.equal(liveStore.getPersistenceState().lastInteractAt.OldTopicRenamed, clockMs);
  assert.equal(liveStore.getPersistenceState().lastInteractAt.OldTopic, undefined);

  // Now simulate a new Agent reply arriving from server on UnreadOld at t0 + 120s
  clockMs = t0 + 120_000;
  applySnap({
    topicOverrides: {
      UnreadOld: { latest_at: new Date(clockMs).toISOString(), unread: true },
    },
    extraEntries: [
      { id: "e12", topic: "UnreadOld", role: "collie", text: "fresh agent answer", at: new Date(clockMs).toISOString() },
    ],
  });
  assert.deepEqual(sync(""), ["UnreadOld", "RecentTopic", "OldTopic", "SchedTopic"], "fresh server reply puts UnreadOld into unread tier");
  // Even after reading e12, UnreadOld's real latestMsgMs (120s) keeps it ahead of RecentTopic (50s)
  liveStore.markTopicRead("UnreadOld");
  assert.deepEqual(sync(""), ["UnreadOld", "RecentTopic", "OldTopic", "SchedTopic"], "after reading fresh server reply, UnreadOld stays #1 in recent tier by real message time");
});

test("regression: Drawer open/close never records interaction, while sending a real topic reply records interaction & promotes topic", async () => {
  const doc = {
    createElement: (tag) => makeFakeElement(tag),
    createElementNS: (_ns, tag) => makeFakeElement(tag),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t ?? ""), parentNode: null, children: [] }),
    createDocumentFragment: () => Object.assign(makeFakeElement("fragment"), { _isFrag: true }),
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
    body: makeFakeElement("body"),
    documentElement: makeFakeElement("html"),
    hidden: false,
  };
  const sandbox = {
    console, Date, Math, JSON, Map, Set, Array, Object, Number, String, Boolean, Promise, URL,
    document: doc,
    window: { innerWidth: 1440, innerHeight: 920, addEventListener() {}, removeEventListener() {} },
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
  };
  sandbox.window.document = doc;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  loadScript("static/store.js", sandbox);
  loadScript("static/settings.js", sandbox);
  loadScript("static/drawer.js", sandbox);
  loadScript("static/stage_strip.js", sandbox);

  const StoreMod = sandbox.window.ColliePastureStore;
  const SettingsMod = sandbox.window.ColliePastureSettings;
  const DrawerMod = sandbox.window.ColliePastureDrawer;
  const StageMod = sandbox.window.ColliePastureStageStrip;

  const storage = makeMemoryStorage();
  const settings = SettingsMod.createSettingsManager({ storage });
  const now = Date.now();
  const liveStore = StoreMod.createLiveStore({ storage });
  liveStore.state.superSnap = {
    router: { alive: true, status: "idle" },
    topic_read_cursors: { recentt: "e20", oldt: "e10" },
    topic_read_floor: "e5",
    topics: [
      { topic: "RecentT", title: "RecentT", latest_at: new Date(now - 20_000).toISOString(), unread: false },
      { topic: "OldT", title: "OldT", latest_at: new Date(now - 120_000).toISOString(), unread: false },
    ],
    entries: [
      { id: "e10", topic: "OldT", role: "collie", text: "older message", at: new Date(now - 120_000).toISOString() },
      { id: "e20", topic: "RecentT", role: "collie", text: "newer message", at: new Date(now - 20_000).toISOString() },
    ],
    workers: [],
    pending: [],
  };
  liveStore.state.stateSnap = { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] };
  liveStore.recompute("init");

  const listEl = makeFakeElement("div");
  const strip = StageMod.createStageStrip({
    stripEl: makeFakeElement("aside"),
    listEl,
    storage: makeMemoryStorage(),
    getViewportWidth: () => 1440,
    getViewportHeight: () => 920,
    initialMaxCards: "8",
  });
  let drawer = null;
  const syncStage = () => {
    const m = liveStore.getModel();
    const pk = drawer && typeof drawer.getPrimaryTopicKey === "function" ? drawer.getPrimaryTopicKey() : "";
    const ak = drawer && typeof drawer.getActiveTopicKey === "function" ? drawer.getActiveTopicKey() : "";
    strip.update({ topics: m.meadowTopics, activeTopicKey: ak, primaryTopicKey: pk, pinnedTopicKeys: [], gameModeActive: false });
  };
  liveStore.subscribe(() => syncStage());

  const root = makeFakeElement("div");
  const titleEl = makeFakeElement("div");
  const subEl = makeFakeElement("div");
  const extraEl = makeFakeElement("div");
  const agentsEl = makeFakeElement("div");
  const bodyEl = makeFakeElement("div");
  const footEl = makeFakeElement("div");
  const closeBtn = makeFakeElement("button");
  const arrowEl = makeFakeElement("div");
  root.append(titleEl, subEl, extraEl, agentsEl, bodyEl, footEl, closeBtn, arrowEl);

  const sayCalls = [];
  const fakeActions = {
    async whistleSay(_ev, payload) {
      sayCalls.push(payload);
      return { ok: true, entry: { id: "e25", topic: payload.topic, at: new Date(Date.now() + 5000).toISOString() } };
    },
    markTopicRead() {},
    flushMarkTopicRead() {},
  };

  drawer = DrawerMod.createDrawer({
    root,
    titleEl,
    subEl,
    extraEl,
    agentsEl,
    bodyEl,
    footEl,
    closeBtn,
    arrowEl,
    storage,
    store: liveStore,
    actions: fakeActions,
    settings,
    toast() {},
    onClose() {},
    onDrawerStateChange: () => syncStage(),
  });

  const visibleKeys = () => listEl.querySelectorAll(".stage-card").map((c) => c.dataset.topicKey);
  syncStage();
  assert.deepEqual(visibleKeys(), ["RecentT", "OldT"]);

  // 1. Merely open OldT drawer and close it -> order stays ["RecentT", "OldT"]
  drawer.open("topic", "OldT");
  assert.deepEqual(visibleKeys(), ["RecentT"]);
  drawer.close();
  assert.deepEqual(visibleKeys(), ["RecentT", "OldT"], "opening & closing drawer without replying must NOT reorder OldT ahead of RecentT");
  assert.equal(storage.getItem(StoreMod.STORAGE_LAST_INTERACT), null);

  // 2. Open OldT drawer and actually send a reply -> records interaction and promotes OldT ahead of RecentT!
  drawer.open("topic", "OldT");
  const replyInput = footEl.querySelector("textarea") || bodyEl.querySelector("textarea");
  const sendBtn = footEl.querySelector(".topic-send-btn") || footEl.querySelector("button.primary") || bodyEl.querySelector("button.primary");
  assert.ok(replyInput && sendBtn, "topic drawer renders reply input and send button");
  replyInput.value = "继续推进这个方案";
  replyInput.dispatchEvent({ type: "input", target: replyInput, preventDefault() {}, stopPropagation() {} });
  sendBtn.dispatchEvent({ type: "click", isTrusted: true, target: sendBtn, preventDefault() {}, stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sayCalls.length, 1);
  assert.equal(sayCalls[0].topic, "OldT");

  drawer.close();
  assert.deepEqual(visibleKeys(), ["OldT", "RecentT"], "actually sending a reply promotes OldT to the front of '最近交流'");
  const persisted = JSON.parse(storage.getItem(StoreMod.STORAGE_LAST_INTERACT) || "{}");
  assert.ok(Number(persisted.OldT) > now, "STORAGE_LAST_INTERACT records real reply timestamp for OldT");
});

test("adaptive card sizing by visible count: monotonic scaling, max-width cap, narrow-screen safety, DOM density attributes & excerpt rendering", () => {
  const { Mod } = loadStageStrip();

  // 1. Monotonic size progression on wide desktop (1440x900) as visible count increases from 1 -> 10
  const m1 = Mod.resolveStageLayoutMetrics(900, "auto", { viewportWidth: 1440, visibleCount: 1 });
  const m2 = Mod.resolveStageLayoutMetrics(900, "auto", { viewportWidth: 1440, visibleCount: 2 });
  const m3 = Mod.resolveStageLayoutMetrics(900, "auto", { viewportWidth: 1440, visibleCount: 3 });
  const m4 = Mod.resolveStageLayoutMetrics(900, "auto", { viewportWidth: 1440, visibleCount: 4 });
  const m5 = Mod.resolveStageLayoutMetrics(900, "auto", { viewportWidth: 1440, visibleCount: 5 });
  const m8 = Mod.resolveStageLayoutMetrics(900, "8", { viewportWidth: 1440, visibleCount: 8 });
  const m10 = Mod.resolveStageLayoutMetrics(900, "10", { viewportWidth: 1440, visibleCount: 10 });

  assert.equal(m1.density, "spacious");
  assert.equal(m2.density, "spacious");
  assert.equal(m3.density, "comfortable");
  assert.equal(m4.density, "comfortable");
  assert.equal(m5.density, "normal");
  assert.equal(m8.density, "compact");
  assert.equal(m10.density, "dense");

  assert.ok(m1.cardWidth > m2.cardWidth && m2.cardWidth > m3.cardWidth && m3.cardWidth > m4.cardWidth && m4.cardWidth > m5.cardWidth && m5.cardWidth > m8.cardWidth && m8.cardWidth > m10.cardWidth,
    "card width scales monotonically down as visible count rises");
  assert.ok(m1.cardHeight > m2.cardHeight && m2.cardHeight > m3.cardHeight && m3.cardHeight > m4.cardHeight && m4.cardHeight > m5.cardHeight && m5.cardHeight > m8.cardHeight && m8.cardHeight > m10.cardHeight,
    "card height scales monotonically down as visible count rises");
  assert.ok(m1.cardWidth <= Mod.STAGE_CARD_MAX_W && m1.cardHeight <= Mod.STAGE_CARD_MAX_H,
    "single card respects max width/height ceiling and never stretches into an oversized bar");

  // 2. Narrow, split-screen (1024px) & laptop short-height (1280x680) scaling + zero vertical overflow invariant
  const mLaptopShort1 = Mod.resolveStageLayoutMetrics(680, "auto", { viewportWidth: 1280, visibleCount: 1 });
  const mLaptopShort2 = Mod.resolveStageLayoutMetrics(680, "auto", { viewportWidth: 1280, visibleCount: 2 });
  const mLaptopShort3 = Mod.resolveStageLayoutMetrics(680, "auto", { viewportWidth: 1280, visibleCount: 3 });
  assert.equal(mLaptopShort1.density, "spacious", "1280x680 laptop viewport still enlarges 1 card to spacious");
  assert.equal(mLaptopShort1.cardWidth, 240);
  assert.equal(mLaptopShort1.cardHeight, 140);
  assert.equal(mLaptopShort2.density, "spacious", "1280x680 laptop viewport enlarges 2 cards to spacious");
  assert.equal(mLaptopShort3.density, "comfortable", "1280x680 laptop viewport enlarges 3 cards to comfortable");

  const mSplit1 = Mod.resolveStageLayoutMetrics(768, "auto", { viewportWidth: 1024, visibleCount: 1 });
  const mSplit3 = Mod.resolveStageLayoutMetrics(768, "auto", { viewportWidth: 1024, visibleCount: 3 });
  assert.equal(mSplit1.density, "spacious", "1024x768 split-screen enlarges 1 card to spacious");
  assert.ok(mSplit1.cardWidth >= 210 && mSplit1.cardWidth <= 220, "1024px width caps single card cleanly at ~220px");
  assert.equal(mSplit3.density, "comfortable", "1024x768 split-screen enlarges 3 cards to comfortable");

  const mNarrow1 = Mod.resolveStageLayoutMetrics(780, "auto", { viewportWidth: 960, visibleCount: 1 });
  assert.equal(mNarrow1.density, "spacious");
  assert.ok(mNarrow1.cardWidth <= 192, "narrow overlay (<1024px) caps card width at 192px to protect canvas");
  const mShortTiny1 = Mod.resolveStageLayoutMetrics(640, "auto", { viewportWidth: 640, visibleCount: 1 });
  assert.equal(mShortTiny1.density, "compact", "tiny mobile viewport (640x640) stays compact");
  assert.ok(mShortTiny1.cardWidth <= 141);

  for (const vh of [540, 640, 680, 720, 760, 820, 900, 1080]) {
    for (const vw of [640, 960, 1024, 1280, 1440]) {
      for (const vc of [1, 2, 3, 4, 5, 6, 8, 10]) {
        const pref = vc > 6 ? String(vc) : "auto";
        const m = Mod.resolveStageLayoutMetrics(vh, pref, { viewportWidth: vw, visibleCount: vc });
        const totalH = m.activeCount * m.cardHeight + Math.max(0, m.activeCount - 1) * m.gap;
        assert.ok(totalH <= m.availH, `vh=${vh} vw=${vw} vc=${vc}: totalH ${totalH} <= availH ${m.availH}`);
        assert.ok(m.cardWidth >= 132 && m.cardWidth <= m.maxCardWidth);
      }
    }
  }

  // 3. Live StageStrip DOM transitions across 1 -> 2 -> 3 -> Stage Swap(2) -> 4 -> 6 -> 10 cards
  const stripEl = makeFakeElement("aside");
  const listEl = makeFakeElement("div");
  let vw = 1440;
  let vh = 900;
  const strip = Mod.createStageStrip({
    stripEl,
    listEl,
    storage: makeMemoryStorage(),
    getViewportWidth: () => vw,
    getViewportHeight: () => vh,
  });

  const makeTopics = (n) => Array.from({ length: n }, (_, i) => ({
    key: `T${i + 1}`,
    title: `话题${i + 1}`,
    state: i === 0 ? "attention" : (i === 1 ? "working" : "idle"),
    attentionTotal: i === 0 ? 1 : 0,
    workingCount: i === 1 ? 1 : 0,
    latestSummary: `这是话题${i + 1}的最新进展摘要内容，方便在卡片较少时一眼看清当前上下文与关键结论`,
    latestMsgMs: 5000 - i * 100,
  }));

  // 1 visible card -> spacious (240x140) with 3-line excerpt
  strip.update({ topics: makeTopics(1), activeTopicKey: "", primaryTopicKey: "", pinnedTopicKeys: [], gameModeActive: false });
  assert.equal(stripEl.getAttribute("data-card-density"), "spacious");
  assert.equal(stripEl.getAttribute("data-card-count"), "1");
  assert.equal(stripEl.classList.contains("is-spacious"), true);
  assert.equal(stripEl.classList.contains("is-comfortable"), false);
  assert.equal(stripEl.style["--stage-card-w"], "240px");
  assert.equal(stripEl.style["--stage-card-h"], "140px");
  const ex1 = listEl.querySelector(".stage-card-excerpt");
  assert.ok(ex1 && ex1.textContent.includes("话题1"), "spacious card renders readable summary excerpt");
  assert.equal(ex1.classList.contains("is-three-line"), true, "single spacious card allows up to 3 lines of excerpt");

  // 2 visible cards -> spacious (216x124) with 2-line excerpt
  strip.update({ topics: makeTopics(2), activeTopicKey: "", primaryTopicKey: "", pinnedTopicKeys: [], gameModeActive: false });
  assert.equal(stripEl.getAttribute("data-card-density"), "spacious");
  assert.equal(stripEl.style["--stage-card-w"], "216px");
  assert.equal(stripEl.style["--stage-card-h"], "124px");
  const ex2 = listEl.querySelector(".stage-card-excerpt");
  assert.ok(ex2 && ex2.classList.contains("is-two-line"), "2-card spacious renders 2-line excerpt");

  // 3 visible cards -> comfortable (192x112) with 2-line excerpt
  const topics3 = makeTopics(3);
  strip.update({ topics: topics3, activeTopicKey: "", primaryTopicKey: "", pinnedTopicKeys: [], gameModeActive: false });
  assert.equal(stripEl.getAttribute("data-card-density"), "comfortable");
  assert.equal(stripEl.classList.contains("is-comfortable"), true);
  assert.equal(stripEl.classList.contains("is-spacious"), false);
  assert.equal(stripEl.style["--stage-card-w"], "192px");
  assert.equal(stripEl.style["--stage-card-h"], "112px");
  const ex3 = listEl.querySelector(".stage-card-excerpt");
  assert.ok(ex3 && ex3.classList.contains("is-two-line"), "3-card comfortable renders 2-line excerpt");

  // Stage Swap: opening 1 of the 3 topics leaves 2 in the left stack -> automatically steps up to spacious (216x124)!
  strip.update({ topics: topics3, activeTopicKey: "T1", primaryTopicKey: "T1", pinnedTopicKeys: [], gameModeActive: false });
  assert.equal(stripEl.getAttribute("data-card-count"), "2");
  assert.equal(stripEl.getAttribute("data-card-density"), "spacious");
  assert.equal(stripEl.style["--stage-card-w"], "216px");

  // 4 visible cards -> comfortable (168x100) with 1-line excerpt
  strip.update({ topics: makeTopics(4), activeTopicKey: "", primaryTopicKey: "", pinnedTopicKeys: [], gameModeActive: false });
  assert.equal(stripEl.getAttribute("data-card-density"), "comfortable");
  assert.equal(stripEl.style["--stage-card-w"], "168px");
  assert.equal(stripEl.style["--stage-card-h"], "100px");
  const ex4 = listEl.querySelector(".stage-card-excerpt");
  assert.ok(ex4 && ex4.classList.contains("is-single-line"), "4-card comfortable renders 1-line excerpt");

  // 6 visible cards -> normal (144x86), clean visual silhouettes without excerpt clutter
  strip.update({ topics: makeTopics(6), activeTopicKey: "", primaryTopicKey: "", pinnedTopicKeys: [], gameModeActive: false });
  assert.equal(stripEl.getAttribute("data-card-density"), "normal");
  assert.equal(stripEl.classList.contains("is-spacious"), false);
  assert.equal(stripEl.classList.contains("is-comfortable"), false);
  assert.equal(stripEl.classList.contains("is-compact"), false);
  assert.equal(stripEl.style["--stage-card-w"], "144px");
  assert.equal(stripEl.style["--stage-card-h"], "86px");
  assert.equal(listEl.querySelector(".stage-card-excerpt"), null, "normal/high-count tier stays clean skeleton silhouette");

  // 10 visible cards -> dense (132x63)
  strip.setMaxCards("10");
  strip.update({ topics: makeTopics(10), activeTopicKey: "", primaryTopicKey: "", pinnedTopicKeys: [], gameModeActive: false });
  assert.equal(stripEl.getAttribute("data-card-density"), "dense");
  assert.equal(stripEl.classList.contains("is-dense"), true);
  assert.equal(stripEl.classList.contains("is-compact"), true);
  assert.equal(stripEl.style["--stage-card-w"], "132px");

  // Tiny mobile viewport (640x640) with 1 card stays compact & bounded
  vw = 640;
  vh = 640;
  strip.setMaxCards("auto");
  strip.update({ topics: makeTopics(1), activeTopicKey: "", primaryTopicKey: "", pinnedTopicKeys: [], gameModeActive: false });
  assert.equal(stripEl.getAttribute("data-card-density"), "compact");
  assert.equal(stripEl.classList.contains("is-compact"), true);

  // 4. CSS wiring guard for adaptive tiers & width ceiling
  const styleCss = fs.readFileSync(path.join(ROOT, "static/style.css"), "utf8");
  assert.ok(styleCss.includes(".stage-strip.is-spacious .stage-card-title"), "style.css styles spacious density tier");
  assert.ok(styleCss.includes(".stage-strip.is-comfortable .stage-card-title"), "style.css styles comfortable density tier");
  assert.ok(styleCss.includes(".stage-card-excerpt"), "style.css styles readable excerpt for low-count cards");
  assert.ok(styleCss.includes("max-width: 248px"), "style.css enforces 248px max-width ceiling on stage cards");
});

test("regression: Stage Strip card keydown ignores Enter/Space on .stage-card-pin-btn so pin button handles keyboard activation", () => {
  const { Mod } = loadStageStrip();
  const stripEl = makeFakeElement("aside");
  const listEl = makeFakeElement("div");
  const selected = [];
  const strip = Mod.createStageStrip({
    stripEl,
    listEl,
    storage: makeMemoryStorage(),
    getViewportWidth: () => 1440,
    getViewportHeight: () => 900,
    onSelectTopic: (key) => selected.push(key),
    onTogglePinTopic: () => {},
  });
  const now = Date.now();
  strip.update({
    topics: [{ key: "TopicPinKey", title: "TopicPinKey", state: "working", lastActivityMs: now, latestMsgMs: now, agents: [{ name: "a1", state: "working" }] }],
    activeTopicKey: "",
    primaryTopicKey: "",
    pinnedTopicKeys: [],
    gameModeActive: false,
  });

  const card = listEl.querySelector(".stage-card");
  const pinBtnEl = card && card.querySelector(".stage-card-pin-btn");
  assert.ok(card && pinBtnEl, "stage card and pin button rendered");

  // Enter & Space targeting .stage-card-pin-btn must NOT select the card or preventDefault on card handler
  for (const key of ["Enter", " "]) {
    let prevented = false;
    card.dispatchEvent({
      type: "keydown",
      key,
      target: pinBtnEl,
      preventDefault() { prevented = true; },
    });
    assert.equal(prevented, false, `card keydown must not preventDefault for ${JSON.stringify(key)} on pin button`);
    assert.equal(selected.length, 0, `card keydown must not select topic for ${JSON.stringify(key)} on pin button`);
  }

  // Enter targeting the card itself still selects the topic
  let cardPrevented = false;
  card.dispatchEvent({
    type: "keydown",
    key: "Enter",
    target: card,
    preventDefault() { cardPrevented = true; },
  });
  assert.equal(cardPrevented, true, "card keydown prevents default for Enter on card itself");
  assert.deepEqual(selected, ["TopicPinKey"], "card keydown selects topic when target is card itself");
});

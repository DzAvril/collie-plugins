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
      if (this.children.length > 0) return this.children.map((c) => c.textContent || "").join("");
      return this._textContent;
    },
    set textContent(v) {
      for (const ch of this.children) ch.parentNode = null;
      this.children.length = 0;
      this._textContent = String(v ?? "");
    },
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
    get parentElement() { return this.parentNode; },
    isConnected: true,
    offsetWidth: 400,
    offsetHeight: 460,
    scrollTop: 0,
    clientHeight: 240,
    scrollHeight: 240,
    _focused: false,
    _selStart: 0,
    _selEnd: 0,
    get firstElementChild() { return this.children[0] || null; },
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
      if (k === "id") this.id = String(v);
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
        ? { type, target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {} }
        : ev;
      for (const fn of list.slice()) fn(payload);
    },
    click() {
      this.dispatchEvent({ type: "click", isTrusted: true, target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {} });
    },
    focus() { this._focused = true; },
    setSelectionRange(a, b) { this._selStart = a; this._selEnd = b; },
    getBoundingClientRect() { return { top: 0, bottom: 720, left: 0, right: 1440, width: 1440, height: 720 }; },
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        if (n._isFragment) {
          for (const ch of n.children.slice()) {
            ch.parentNode = this;
            this.children.push(ch);
          }
          n.children.length = 0;
        } else {
          n.parentNode = this;
          this.children.push(n);
        }
      }
    },
    appendChild(n) { this.append(n); return n; },
    insertBefore(n, ref) {
      if (!n) return n;
      n.parentNode = this;
      const idx = this.children.indexOf(ref);
      if (idx >= 0) this.children.splice(idx, 0, n);
      else this.children.push(n);
      return n;
    },
    replaceChildren(...nodes) {
      for (const ch of this.children) ch.parentNode = null;
      this.children.length = 0;
      this.append(...nodes);
    },
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
      this.isConnected = false;
    },
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    matches(sel) {
      if (!sel) return false;
      return sel.split(",").some((part) => {
        const s = part.trim();
        if (s.startsWith("#")) return this.id === s.slice(1);
        if (s.startsWith(".")) return this.classList.contains(s.slice(1));
        if (s.startsWith("[data-")) {
          const attr = s.slice(1, -1);
          const camel = attr.replace(/^data-/, "").replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          return camel in this.dataset;
        }
        return this.tagName.toLowerCase() === s.toLowerCase();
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
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
  };
  return el;
}

function makePen(key, entries) {
  return {
    key,
    title: key,
    state: "idle",
    stateLabel: "近期活跃",
    isFreePasture: false,
    isTimerOnly: false,
    hasWaitingTimer: false,
    hasUnread: false,
    agents: [],
    barnAgents: [],
    attentionCards: [],
    reviewCards: [],
    workingCount: 0,
    attentionAgentCount: 0,
    entries,
  };
}

function createHarness(initialModel, viewW = 1440) {
  let curModel = initialModel;
  const toasts = [];
  const stageWrap = makeFakeElement("div");
  stageWrap.getBoundingClientRect = () => ({ left: 0, top: 0, width: viewW, height: 860, right: viewW, bottom: 860 });

  const root = makeFakeElement("div");
  root.id = "popover";
  root.className = "popover";
  const arrowEl = makeFakeElement("div");
  arrowEl.className = "popover-arrow";
  const headEl = makeFakeElement("div");
  headEl.className = "popover-head";
  const titleEl = makeFakeElement("h2");
  const subEl = makeFakeElement("div");
  const extraEl = makeFakeElement("span");
  const pinBtn = makeFakeElement("button");
  pinBtn.id = "popover-pin";
  pinBtn.className = "popover-pin hidden";
  const widenBtn = makeFakeElement("button");
  widenBtn.id = "popover-widen";
  widenBtn.className = "popover-widen hidden";
  const closeBtn = makeFakeElement("button");
  closeBtn.id = "popover-close";
  closeBtn.className = "popover-close";
  const agentsEl = makeFakeElement("div");
  const bodyEl = makeFakeElement("div");
  const footEl = makeFakeElement("div");
  headEl.append(titleEl, subEl, extraEl, pinBtn, widenBtn, closeBtn);
  root.append(arrowEl, headEl, agentsEl, bodyEl, footEl);
  stageWrap.append(root);

  const doc = {
    hidden: false,
    body: makeFakeElement("body"),
    activeElement: null,
    createElement: (tag) => makeFakeElement(tag),
    createElementNS: (_ns, tag) => makeFakeElement(tag),
    createTextNode: (txt) => ({ nodeType: 3, textContent: String(txt || ""), children: [] }),
    createDocumentFragment: () => ({ _isFragment: true, children: [], append(...nodes) { for (const n of nodes) if (n) this.children.push(n); }, appendChild(n) { if (n) this.children.push(n); return n; } }),
    getElementById: () => null,
    querySelector: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
    getSelection: () => null,
  };
  doc.body.append(stageWrap);

  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    Number,
    String,
    Boolean,
    RegExp,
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
    requestAnimationFrame: (fn) => { try { fn(); } catch (_) {} return 1; },
    cancelAnimationFrame: () => {},
    document: doc,
    window: {
      innerWidth: viewW,
      innerHeight: 860,
      addEventListener: () => {},
      removeEventListener: () => {},
      getSelection: () => null,
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  loadScript("static/store.js", sandbox);
  loadScript("static/drawer.js", sandbox);

  const Drawer = sandbox.window.ColliePastureDrawer;
  const store = {
    getModel: () => curModel,
    setModel: (m) => { curModel = m; },
    setOpenTopicKey: () => {},
    getTopicHistoryState: () => ({ hasMore: false, loadedCount: 0 }),
    getHideDrawerActivity: () => false,
    isZenTopic: () => false,
    getZenMode: () => false,
    markTopicRead: () => {},
    getResolvedChoice: () => null,
  };
  const actions = { whistleSay: async () => ({ ok: true, id: "e999" }) };

  const drawer = Drawer.createDrawer({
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
    store,
    actions,
    toast: (msg, isErr) => toasts.push({ msg, isErr: Boolean(isErr) }),
  });

  return { Drawer, drawer, store, doc, stageWrap, root, pinBtn, bodyEl, footEl, toasts };
}

test("pure helpers: resolveMaxPinnedDrawers & computePinnedDrawerPosition tile cleanly without overlap", () => {
  const { Drawer } = createHarness({ meadowTopics: [], barnTopics: [], allPens: [], identity: { displayName: "Collie" } }, 1440);
  assert.equal(Drawer.resolveMaxPinnedDrawers(1440), 3);
  assert.equal(Drawer.resolveMaxPinnedDrawers(1024), 2);
  assert.equal(Drawer.resolveMaxPinnedDrawers(720), 1);

  const p0 = Drawer.computePinnedDrawerPosition({ slotIdx: 0, totalPinned: 3, popW: 400, popH: 460, viewW: 1440, viewH: 860 });
  const p1 = Drawer.computePinnedDrawerPosition({ slotIdx: 1, totalPinned: 3, popW: 400, popH: 460, viewW: 1440, viewH: 860 });
  const p2 = Drawer.computePinnedDrawerPosition({ slotIdx: 2, totalPinned: 3, popW: 400, popH: 460, viewW: 1440, viewH: 860 });
  assert.ok(p0.left >= p1.left + 400 + 10, "slot 0 and slot 1 do not overlap horizontally");
  assert.ok(p1.left >= p2.left + 400 + 10, "slot 1 and slot 2 do not overlap horizontally");
  assert.ok(p2.left >= 12, "leftmost slot stays inside left margin");
});

test("multi-open pinned drawers: pin preserves draft, opening new topic keeps pinned, duplicate open focuses existing, SSE refreshes all, Tab & Escape route strictly to focused drawer", () => {
  const penA = makePen("TopicA", [
    { id: "e1", role: "collie", text: "A已完成", suggest: "继续处理A", at: "2026-12-28T08:00:00Z" },
  ]);
  const penB = makePen("TopicB", [
    { id: "e2", role: "collie", text: "B已完成", suggest: "继续处理B", at: "2026-12-28T08:01:00Z" },
  ]);
  const penC = makePen("TopicC", [
    { id: "e3", role: "collie", text: "C已完成", at: "2026-12-28T08:02:00Z" },
  ]);
  const penD = makePen("TopicD", [
    { id: "e4", role: "collie", text: "D已完成", at: "2026-12-28T08:03:00Z" },
  ]);
  const model = {
    identity: { displayName: "Collie" },
    meadowTopics: [penA, penB, penC, penD],
    barnTopics: [],
    allPens: [penA, penB, penC, penD],
    attentionCards: [],
    reviewCards: [],
  };
  const { drawer, store, doc, stageWrap, root, pinBtn, footEl, toasts } = createHarness(model, 1440);

  // 1. Open TopicA -> pin button is visible; type draft and click pin
  drawer.open("topic", "TopicA");
  assert.equal(pinBtn.classList.contains("hidden"), false, "pin button visible on topic drawer");
  const primaryInputA = footEl.querySelector(".reply-textarea");
  primaryInputA.value = "草稿A";
  pinBtn.click();

  assert.equal(drawer.isOpen(), false, "primary drawer closed after promoting TopicA to pinned");
  assert.deepEqual(drawer.getPinnedTopicKeys(), ["TopicA"]);
  const pinnedA = stageWrap.children.find((ch) => ch.dataset && ch.dataset.pinnedTopic === "TopicA");
  assert.ok(pinnedA, "pinned DOM node created for TopicA");
  assert.equal(pinnedA.querySelector(".reply-textarea").value, "草稿A", "draft text preserved across pin");

  // Clear TopicA draft so we can test Tab suggest isolation later
  pinnedA.querySelector(".reply-textarea").value = "";
  pinnedA.querySelector(".reply-textarea").dispatchEvent({ type: "input" });

  // 2. Open TopicB -> opens in primary drawer without affecting pinned TopicA
  drawer.open("topic", "TopicB");
  assert.equal(drawer.isOpen(), true);
  assert.equal(drawer.getCurrentView().id, "TopicB");
  assert.deepEqual(drawer.getPinnedTopicKeys(), ["TopicA"]);

  // 3. Re-opening TopicA does NOT duplicate; focuses & bumps z-index of existing pinned TopicA
  const prevZ = Number(pinnedA.style.zIndex || 0);
  drawer.open("topic", "TopicA");
  assert.deepEqual(drawer.getPinnedTopicKeys(), ["TopicA"]);
  assert.equal(drawer.getCurrentView().id, "TopicB", "primary drawer stays on TopicB");
  assert.ok(Number(pinnedA.style.zIndex || 0) > prevZ, "existing pinned TopicA brought to front");

  // 4. Multi-drawer Tab prediction isolation: Tab in TopicA only fills TopicA; Tab in TopicB only fills TopicB
  const evTabA = {
    type: "keydown",
    key: "Tab",
    target: pinnedA.querySelector(".popover-body"),
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() {},
  };
  assert.equal(drawer.tryAcceptTopicSuggest(evTabA), true);
  assert.equal(pinnedA.querySelector(".reply-textarea").value, "继续处理A");
  assert.equal(footEl.querySelector(".reply-textarea").value, "", "TopicB untouched by TopicA Tab");

  const evTabB = {
    type: "keydown",
    key: "Tab",
    target: root.querySelector(".popover-body"),
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() {},
  };
  assert.equal(drawer.tryAcceptTopicSuggest(evTabB), true);
  assert.equal(footEl.querySelector(".reply-textarea").value, "继续处理B");

  // 5. Clicking blank canvas (drawer.close()) closes ONLY primary TopicB, leaving TopicA pinned
  drawer.close();
  assert.equal(drawer.isOpen(), false);
  assert.deepEqual(drawer.getPinnedTopicKeys(), ["TopicA"]);

  // 6. Live SSE refresh updates pinned TopicA independently
  const penAUpdated = makePen("TopicA", [
    ...penA.entries,
    { id: "e100", role: "collie", text: "来自 SSE 的新回复", at: "2026-12-28T08:10:00Z" },
  ]);
  store.setModel({ ...model, meadowTopics: [penAUpdated, penB, penC, penD], allPens: [penAUpdated, penB, penC, penD] });
  drawer.refreshIfOpen();
  assert.ok(pinnedA.textContent.includes("来自 SSE 的新回复"), "SSE refresh updates pinned TopicA");

  // 7. Pin TopicB & TopicC (reaching desktop max=3); pinning TopicD is blocked with toast
  drawer.open("topic", "TopicB");
  assert.equal(drawer.pinCurrentTopic(), true);
  drawer.open("topic", "TopicC");
  assert.equal(drawer.pinCurrentTopic(), true);
  assert.deepEqual(drawer.getPinnedTopicKeys(), ["TopicA", "TopicB", "TopicC"]);

  drawer.open("topic", "TopicD");
  assert.equal(drawer.pinCurrentTopic(), false, "4th pin blocked at desktop cap=3");
  assert.ok(toasts.some((t) => t.isErr && t.msg.includes("最多同时固定 3 个")), "cap toast shown");

  // 8. Escape (closeFocusedOrPrimary) closes ONLY primary TopicD first, then focused pinned TopicC
  assert.equal(drawer.closeFocusedOrPrimary(), true);
  assert.equal(drawer.isOpen(), false);
  assert.deepEqual(drawer.getPinnedTopicKeys(), ["TopicA", "TopicB", "TopicC"]);

  const pinnedC = stageWrap.children.find((ch) => ch.dataset && ch.dataset.pinnedTopic === "TopicC");
  doc.activeElement = pinnedC.querySelector(".reply-textarea");
  assert.equal(drawer.closeFocusedOrPrimary(), true);
  assert.deepEqual(drawer.getPinnedTopicKeys(), ["TopicA", "TopicB"], "Escape closed only focused pinned TopicC");

  // 9. Unpinning TopicA removes pinned node and hands it back to primary drawer when primary is closed
  doc.activeElement = null;
  assert.equal(drawer.unpinTopic("TopicA"), true);
  assert.deepEqual(drawer.getPinnedTopicKeys(), ["TopicB"]);
  assert.equal(drawer.isOpen(), true);
  assert.equal(drawer.getCurrentView().id, "TopicA");
  assert.equal(footEl.querySelector(".reply-textarea").value, "继续处理A", "draft preserved when unpinning back to primary");
});

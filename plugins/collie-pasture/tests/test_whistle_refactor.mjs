import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const Drawer = require(path.join(ROOT, "static/drawer.js"));
const Settings = require(path.join(ROOT, "static/settings.js"));

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    _map: map,
  };
}

function makeMockNode(tag, docRef) {
  const attrs = new Map();
  const listeners = new Map();
  const classSet = new Set();
  const node = {
    nodeType: 1,
    tagName: String(tag || "div").toUpperCase(),
    id: "",
    ownerDocument: docRef || null,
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
    disabled: false,
    hidden: false,
    dataset: {},
    style: {},
    children: [],
    parentNode: null,
    get parentElement() { return this.parentNode; },
    offsetWidth: 560,
    offsetHeight: 108,
    scrollHeight: 60,
    classList: {
      add(...cs) { cs.forEach((c) => c && classSet.add(c)); node._className = [...classSet].join(" "); },
      remove(...cs) { cs.forEach((c) => c && classSet.delete(c)); node._className = [...classSet].join(" "); },
      toggle(c, force) {
        const on = force === undefined ? !classSet.has(c) : Boolean(force);
        if (on) classSet.add(c); else classSet.delete(c);
        node._className = [...classSet].join(" ");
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
      if (typeof e.preventDefault !== "function") e.preventDefault = () => { e.defaultPrevented = true; };
      if (typeof e.stopPropagation !== "function") e.stopPropagation = () => {};
      for (const fn of (listeners.get(e.type) || []).slice()) fn(e);
    },
    click(opts) {
      this.dispatchEvent({ type: "click", isTrusted: true, ...(opts || {}) });
    },
    appendChild(child) {
      if (!child) return child;
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    append(...nodes) { for (const n of nodes) this.appendChild(n); },
    replaceChildren(...nodes) {
      this.children.forEach((c) => { c.parentNode = null; });
      this.children.length = 0;
      this.append(...nodes);
    },
    focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; },
    blur() {},
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 1280, height: 720, right: 1280, bottom: 720 };
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const ch of (n.children || [])) {
          if (ch.nodeType === 1) {
            const matched = sel.startsWith(".")
              ? ch.classList.contains(sel.slice(1))
              : ch.tagName === sel.toUpperCase();
            if (matched) out.push(ch);
            walk(ch);
          }
        }
      };
      walk(this);
      return out;
    },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
  };
  return node;
}

test("computeWhistleBottomCenterPosition centers horizontally and clears bottom bar across desktop, laptop, tablet, mobile & landscape", () => {
  // 1. Wide desktop (1920x1080)
  const wide = Drawer.computeWhistleBottomCenterPosition({ viewW: 1920, viewH: 1080, popH: 112, footHeight: 44 });
  assert.equal(wide.placement, "bottom-center");
  assert.equal(wide.width, Drawer.WHISTLE_POPOVER_MAX_WIDTH);
  assert.equal(wide.left, Math.round((1920 - wide.width) / 2));
  assert.equal(wide.bottomOffset, 44 + Drawer.WHISTLE_POPOVER_GAP_ABOVE_FOOT);
  assert.ok(wide.top >= wide.topSafe && wide.top + 112 <= 1080 - wide.bottomOffset + 1);

  // 2. Laptop (1280x720) — matches Collie #super-composer base width (780px) centered cleanly
  const laptop = Drawer.computeWhistleBottomCenterPosition({ viewW: 1280, viewH: 720, popH: 112, footHeight: 44 });
  assert.equal(laptop.placement, "bottom-center");
  assert.equal(laptop.width, 780);
  assert.equal(laptop.left, 250);
  assert.equal(laptop.bottomOffset, 58);

  // 3. Tablet (768x1024) — clamps cleanly to viewport minus margins
  const tablet = Drawer.computeWhistleBottomCenterPosition({ viewW: 768, viewH: 1024, popH: 120 });
  assert.equal(tablet.width, 744);
  assert.equal(tablet.left, 12);
  assert.equal(tablet.topSafe, 92);

  // 4. Narrow mobile portrait (390x844) -> fits within margins with zero horizontal clipping
  const mobile = Drawer.computeWhistleBottomCenterPosition({ viewW: 390, viewH: 844, popH: 110, footHeight: 40 });
  assert.equal(mobile.margin, 10);
  assert.equal(mobile.width, 370);
  assert.equal(mobile.left, 10);
  assert.ok(mobile.left + mobile.width <= 390 - 10);
  assert.ok(mobile.bottomOffset >= 52);

  // 5. Short landscape mobile (667x375) -> maxHeight stays strictly bounded between top HUD & bottom bar
  const landscape = Drawer.computeWhistleBottomCenterPosition({ viewW: 667, viewH: 375, popH: 260, footHeight: 40 });
  assert.equal(landscape.placement, "bottom-center");
  assert.ok(landscape.maxHeight <= 375 - landscape.topSafe - landscape.bottomOffset);
  assert.ok(landscape.top >= landscape.topSafe);
});

test("Whistle popover locks at bottom-center regardless of anchor, closes via Esc or ×, and cleans up on view switch", () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const footNode = {
    getBoundingClientRect: () => ({ left: 14, top: 676, width: 1252, height: 32, right: 1266, bottom: 708 }),
  };
  const doc = {
    activeElement: null,
    createElement: (tag) => makeMockNode(tag, doc),
    createElementNS: (_ns, tag) => makeMockNode(tag, doc),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t ?? ""), children: [], parentNode: null }),
    getElementById: () => null,
    querySelector: (sel) => (sel === ".foot-float" ? footNode : null),
    addEventListener() {},
    removeEventListener() {},
  };
  const stage = makeMockNode("div", doc);
  stage.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1280, height: 720, right: 1280, bottom: 720 });
  const root = makeMockNode("div", doc);
  const headEl = makeMockNode("div", doc);
  const arrowEl = makeMockNode("div", doc);
  const titleEl = makeMockNode("h2", doc);
  const subEl = makeMockNode("div", doc);
  const extraEl = makeMockNode("span", doc);
  const agentsEl = makeMockNode("div", doc);
  const bodyEl = makeMockNode("div", doc);
  const footEl = makeMockNode("div", doc);
  const closeBtn = makeMockNode("button", doc);
  root.append(arrowEl, headEl, agentsEl, bodyEl, footEl);
  stage.append(root);

  try {
    globalThis.document = doc;
    globalThis.window = { innerWidth: 1280, innerHeight: 720, addEventListener() {}, removeEventListener() {} };

    const model = {
      router: { alive: true, status: "idle", kind: "agy", model: "gemini-4-neon", contextPct: 0, rotateAt: 75 },
      identity: { displayName: "Bingo" },
      machines: [{ id: "local", name: "本机", local: true, online: true }],
      allPens: [{ key: "t1", title: "测试话题", state: "idle", entries: [], agents: [], attentionCards: [], reviewCards: [] }],
      meadowTopics: [{ key: "t1", title: "测试话题", state: "idle" }],
      barnTopics: [],
      recentEntries: [{ id: "e1", role: "collie", text: "主线动态" }],
      customSheepPositions: { t1: { x: 100, y: 100 } },
    };

    const drw = Drawer.createDrawer({
      root,
      headEl,
      arrowEl,
      titleEl,
      subEl,
      extraEl,
      agentsEl,
      bodyEl,
      footEl,
      closeBtn,
      store: { getModel: () => model },
      actions: {},
      toast: () => {},
    });

    // Open with an extreme top-left anchor — must STILL lock at bottom-center!
    drw.open("whistle", "", { tab: "say", anchor: { x: 40, y: 60 } });
    assert.equal(root.classList.contains("popover-whistle"), true);
    assert.equal(root.classList.contains("popover-whistle-say"), true);
    assert.equal(root.dataset.placement, "bottom-center");
    assert.equal(root.style.top, "auto");
    assert.equal(root.style.left, "250px");
    assert.equal(root.style.width, "780px");
    assert.ok(String(root.style.bottom).includes("58px") && String(root.style.bottom).includes("env(safe-area-inset-bottom, 0px)"));

    // Only single clean input box in DOM: no config cards, no tabs, no topic counters, no recent timeline
    const cbox = bodyEl.querySelector(".whistle-cbox");
    const taInit = bodyEl.querySelector(".whistle-textarea");
    const attachBtn = bodyEl.querySelector(".whistle-attach-btn");
    const sendBtn = bodyEl.querySelector(".whistle-send-btn");
    assert.ok(cbox);
    assert.ok(taInit);
    assert.equal(taInit.rows, 1, "Single-row default height matches Collie #super-input rows=1");
    assert.ok(attachBtn);
    assert.ok(sendBtn);
    const attachSvg = attachBtn.querySelector("svg");
    const sendSvg = sendBtn.querySelector("svg");
    assert.equal(attachSvg && attachSvg.getAttribute("width"), "18", "Attach + icon matches Collie 18px svg");
    assert.equal(sendSvg && sendSvg.getAttribute("width"), "17", "Send ↑ icon matches Collie 17px svg");
    assert.ok(bodyEl.querySelector(".whistle-close-btn"));
    assert.ok(bodyEl.querySelector(".whistle-dispatch-pill"), "Collie-aligned 派活 · 默认 pill must be in whistle toolbar");
    assert.equal(bodyEl.querySelector(".whistle-dispatch-controls").hidden, true, "Dispatch controls start collapsed");
    assert.equal(bodyEl.querySelector(".coat-pill"), null);
    assert.equal(bodyEl.querySelector(".pet-variant-pill"), null);
    assert.equal(bodyEl.querySelector(".tab-btn"), null);
    assert.equal(bodyEl.querySelector("details"), null);

    // Pressing Escape inside textarea immediately closes whistle bar
    const ta = bodyEl.querySelector(".whistle-textarea");
    ta.dispatchEvent({ type: "keydown", key: "Escape", isTrusted: true });
    assert.equal(drw.isOpen(), false);
    assert.equal(root.classList.contains("popover-whistle"), false);
    assert.equal(root.classList.contains("popover-whistle-say"), false);
    assert.equal(root.style.bottom, "");
    assert.equal(root.style.maxHeight, "");

    // Re-open and close via inline × button
    drw.open("whistle", "", { tab: "say" });
    assert.equal(drw.isOpen(), true);
    bodyEl.querySelector(".whistle-close-btn").click();
    assert.equal(drw.isOpen(), false);

    // Re-open whistle then switch to topic drawer -> clears whistle classes & bottom/maxHeight styles
    drw.open("whistle", "", { tab: "say" });
    drw.open("topic", "t1", { anchor: { x: 400, y: 300 } });
    assert.equal(root.classList.contains("popover-whistle"), false);
    assert.equal(root.classList.contains("popover-whistle-say"), false);
    assert.equal(root.style.bottom, "");
    assert.equal(root.style.maxHeight, "");
    assert.notEqual(root.dataset.placement, "bottom-center");
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test("Migrated settings preserve legacy collie.coat key, persist dispatch defaults, and keep isDefault clean for action rows", () => {
  // 1. Legacy collie.coat migrates seamlessly
  const mem = createMemoryStorage({ "collie.coat": JSON.stringify("shiba") });
  const mgr = Settings.createSettingsManager({ storage: mem });
  assert.equal(mgr.get("petCoat"), "shiba");
  assert.equal(mgr.get("defaultDispatchMachine"), "");
  assert.equal(mgr.get("defaultDispatchKind"), "");

  // 2. Updating petCoat writes back JSON-encoded legacy key collie.coat for Collie Hub sync
  mgr.set("petCoat", "husky");
  assert.equal(mem.getItem("collie.coat"), JSON.stringify("husky"));

  // 3. Dispatch defaults persist and validate strictly
  mgr.set("defaultDispatchMachine", "remote-gpu-1");
  mgr.set("defaultDispatchKind", "codex");
  const reloaded = Settings.createSettingsManager({ storage: mem });
  assert.equal(reloaded.get("petCoat"), "husky");
  assert.equal(reloaded.get("defaultDispatchMachine"), "remote-gpu-1");
  assert.equal(reloaded.get("defaultDispatchKind"), "codex");

  // Invalid dispatch kind normalizes safely back to ""
  reloaded.set("defaultDispatchKind", "unknown-engine");
  assert.equal(reloaded.get("defaultDispatchKind"), "");

  // 4. Reset restores all migrated settings and action item layoutActions never pollutes isDefault / getModifiedKeys
  reloaded.reset();
  assert.equal(reloaded.isDefault(), true);
  assert.deepEqual(reloaded.getModifiedKeys(), []);
  assert.equal(reloaded.get("petCoat"), "border-collie");
  assert.equal(reloaded.get("defaultDispatchMachine"), "");
  assert.equal(reloaded.get("defaultDispatchKind"), "");
  assert.equal(Object.prototype.hasOwnProperty.call(reloaded.getAll(), "layoutActions"), false);

  // 5. CSS 1:1 Collie #super-composer alignment & responsive rules exist
  const css = fs.readFileSync(path.join(ROOT, "static/style.css"), "utf8");
  assert.ok(css.includes(".popover.popover-whistle-say"));
  assert.ok(css.includes(".settings-row-petAppearance"));
  assert.ok(css.includes(".settings-action-btns"));
  assert.ok(css.includes("--composer-bg: var(--bg);"), "Light/dark --composer-bg token must be defined");
  assert.ok(css.includes("--composer-bg: #fdfbf5;"), "Shiba light --composer-bg matches Collie");
  assert.ok(css.includes("--composer-bg: #211b16;"), "Shiba dark --composer-bg matches Collie");
  assert.ok(
    /\.popover\.popover-whistle-say\s*\{[^}]*background:\s*transparent;[^}]*border:\s*0;[^}]*box-shadow:\s*none;/s.test(css),
    "Outer popover-whistle-say must be frameless (no double border)"
  );
  assert.ok(
    /\.popover\.popover-whistle-say\s*>\s*\.popover-body\s*\{[^}]*padding:\s*0;/s.test(css),
    "popover-whistle-say body must have padding: 0 so .whistle-cbox is the single card"
  );
  assert.ok(
    /\.whistle-cbox\s*\{[^}]*border:\s*1px solid var\(--line-2\);[^}]*border-radius:\s*18px;[^}]*background:\s*var\(--composer-bg,\s*var\(--bg\)\);[^}]*box-shadow:\s*var\(--shadow\);/s.test(css),
    ".whistle-cbox must match Collie .cbox 18px radius, 1px line-2 border, --composer-bg and --shadow"
  );
  assert.ok(
    /\.whistle-cbox:focus-within\s*\{\s*border-color:\s*var\(--fg-3\);\s*\}/s.test(css),
    ".whistle-cbox:focus-within must match Collie neutral --fg-3 border"
  );
  assert.ok(
    /\.whistle-textarea\s*\{[^}]*min-height:\s*44px;[^}]*padding:\s*12px 42px 4px 16px;[^}]*font-size:\s*14px;[^}]*line-height:\s*1\.5;/s.test(css),
    ".whistle-textarea must match Collie 14px/1.5/44px/12px 16px padding"
  );
  assert.ok(
    /\.whistle-cbar\s*\{[^}]*gap:\s*4px;[^}]*padding:\s*4px 8px 8px;/s.test(css),
    ".whistle-cbar must match Collie gap:4px padding:4px 8px 8px"
  );
  assert.ok(
    /\.whistle-attach-btn\s*\{[^}]*width:\s*32px;[^}]*height:\s*32px;[^}]*border-radius:\s*8px;[^}]*border:\s*0;/s.test(css),
    ".whistle-attach-btn must match Collie 32px icon-btn with 8px radius and border: 0"
  );
  assert.ok(
    /\.whistle-send-btn\s*\{[^}]*width:\s*32px;[^}]*height:\s*32px;[^}]*border-radius:\s*50%;[^}]*border:\s*0;/s.test(css),
    ".whistle-send-btn must match Collie 32px circular borderless .send button"
  );
  assert.ok(
    /\.whistle-send-btn:disabled\s*\{[^}]*opacity:\s*\.35;/s.test(css),
    ".whistle-send-btn:disabled must keep solid fill with Collie opacity: .35"
  );
});

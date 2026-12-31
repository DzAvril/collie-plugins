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
    href: "",
    target: "",
    rel: "",
    disabled: false,
    hidden: false,
    rows: 1,
    dataset: {},
    style: {},
    children: [],
    parentNode: null,
    isConnected: true,
    scrollTop: 0,
    clientHeight: 240,
    scrollHeight: 240,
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
    },
    getAttribute(k) { return attrs.get(k) ?? null; },
    removeAttribute(k) { attrs.delete(k); },
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    removeEventListener() {},
    dispatchEvent(ev) {
      const type = typeof ev === "string" ? ev : ev.type;
      const list = listeners.get(type) || [];
      for (const fn of list.slice()) fn(ev);
    },
    focus() {},
    getBoundingClientRect() { return { top: 0, bottom: 240, left: 0, right: 320, width: 320, height: 240 }; },
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        if (n._isFragment) {
          for (const ch of n.children.slice()) { ch.parentNode = this; this.children.push(ch); }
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
    replaceChild(next, old) {
      const idx = this.children.indexOf(old);
      if (idx >= 0) {
        old.parentNode = null;
        next.parentNode = this;
        this.children[idx] = next;
      }
      return old;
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
    },
    contains(node) {
      let cur = node;
      while (cur) { if (cur === this) return true; cur = cur.parentNode; }
      return false;
    },
    matches(sel) {
      if (!sel) return false;
      return sel.split(",").some((part) => {
        const s = part.trim();
        if (s.startsWith(".")) return this.classList.contains(s.slice(1));
        return this.tagName.toLowerCase() === s.toLowerCase();
      });
    },
    closest(sel) {
      let cur = this;
      while (cur) { if (cur.matches && cur.matches(sel)) return cur; cur = cur.parentNode; }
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

function createHarness(initialModel) {
  let curModel = initialModel;
  const root = makeFakeElement("div");
  const titleEl = makeFakeElement("h2");
  const subEl = makeFakeElement("div");
  const extraEl = makeFakeElement("span");
  const agentsEl = makeFakeElement("div");
  const bodyEl = makeFakeElement("div");
  const footEl = makeFakeElement("div");
  const closeBtn = makeFakeElement("button");
  const widenBtn = makeFakeElement("button");
  root.append(titleEl, subEl, extraEl, agentsEl, bodyEl, footEl, closeBtn, widenBtn);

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
  doc.body.append(root);

  const sandbox = {
    console, Date, Math, JSON, Map, Set, Array, Object, Number, String, Boolean, RegExp, Error, Promise, URL,
    parseInt, parseFloat, isNaN, isFinite,
    setTimeout, clearTimeout, setInterval, clearInterval,
    requestAnimationFrame: (fn) => { try { fn(); } catch (_) {} return 1; },
    cancelAnimationFrame: () => {},
    document: doc,
    window: { innerWidth: 1280, innerHeight: 800, addEventListener: () => {}, removeEventListener: () => {}, getSelection: () => null },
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
  const drawer = Drawer.createDrawer({
    root, titleEl, subEl, extraEl, agentsEl, bodyEl, footEl, closeBtn, widenBtn,
    store, actions: {}, toast: () => {},
  });
  return { Drawer, drawer, store, bodyEl };
}

test("pure helpers: resolveEntrySourceBadge & parseSafeSourceUrl align with Collie main app & block unsafe schemes", () => {
  const { Drawer } = createHarness({ meadowTopics: [], barnTopics: [], allPens: [], identity: { displayName: "Collie" } });

  const b1 = Drawer.resolveEntrySourceBadge({
    role: "collie",
    source_label: "Swarm 协作台",
    source_url: "http://127.0.0.1:7788/plugins/agy-swarm-viewer/?swarm=abc",
  });
  assert.equal(b1.label, "Swarm 协作台");
  assert.equal(b1.href, "http://127.0.0.1:7788/plugins/agy-swarm-viewer/?swarm=abc");

  assert.equal(Drawer.parseSafeSourceUrl("javascript:alert(1)"), "");
  assert.equal(Drawer.parseSafeSourceUrl("data:text/html,<script>alert(1)</script>"), "");
  assert.equal(Drawer.parseSafeSourceUrl("file:///etc/passwd"), "");

  const bCh = Drawer.resolveEntrySourceBadge({ role: "user", channel: "feishu" });
  assert.equal(bCh.label, "飞书");
  assert.equal(bCh.kind, "channel");
});

test("topic drawer renders Swarm source badge (.src-badge) and live-updating inline subagent status rows (.msg-workers)", () => {
  const swarmEntry = {
    id: "e500",
    role: "collie",
    text: "[托管蜂群已启动] MR !286 pecore_age L20 优化多视角审查",
    source_label: "Swarm 协作台",
    source_url: "http://127.0.0.1:7788/plugins/agy-swarm-viewer/",
    at: "2026-12-28T12:45:00Z",
  };
  const entries = [
    swarmEntry,
    { id: "e501", role: "event", tone: "spawn", ref: "sw-runtime", text: "派出 sw-runtime", at: "2026-12-28T12:45:02Z" },
    { id: "e502", role: "event", tone: "spawn", ref: "sw-coord", text: "派出 sw-coord", at: "2026-12-28T12:45:03Z" },
  ];
  const makePenModel = (runtimeDone) => {
    const liveAgents = runtimeDone ? [] : [
      { name: "sw-runtime", label: "MR !286 · @runtime-deploy", state: "working", rawStatus: "working", ended: false, origin_entry: "e500" },
    ];
    const barnAgents = [
      { name: "sw-coord", label: "MR !286 · @coordinator", state: "idle", rawStatus: "done", ended: true, origin_entry: "e500" },
      ...(runtimeDone ? [{ name: "sw-runtime", label: "MR !286 · @runtime-deploy", state: "idle", rawStatus: "done", ended: true, origin_entry: "e500" }] : []),
    ];
    const pen = {
      key: "SwarmReview",
      title: "SwarmReview",
      state: runtimeDone ? "idle" : "working",
      stateLabel: runtimeDone ? "近期活跃" : "正在执行",
      isFreePasture: false,
      isTimerOnly: false,
      hasWaitingTimer: false,
      hasUnread: false,
      agents: liveAgents,
      barnAgents,
      attentionCards: [],
      reviewCards: [],
      workingCount: liveAgents.length,
      attentionAgentCount: 0,
      entries,
    };
    return {
      identity: { displayName: "Collie" },
      meadowTopics: [pen],
      barnTopics: [],
      allPens: [pen],
      liveAgents,
      barnAgents,
      attentionCards: [],
      reviewCards: [],
    };
  };

  const { drawer, store, bodyEl } = createHarness(makePenModel(false));
  drawer.open("topic", "SwarmReview");

  // 1. Top source badge rendered with Swarm label + safe link
  const badge = bodyEl.querySelector(".src-badge");
  assert.ok(badge, ".src-badge must render at top of Swarm message");
  assert.equal(badge.tagName, "A");
  assert.equal(badge.href, "http://127.0.0.1:7788/plugins/agy-swarm-viewer/");
  assert.equal(badge.querySelector(".src-badge-lbl").textContent, "Swarm 协作台");
  assert.ok(badge.querySelector(".src-badge-ext"), "external link arrow rendered");

  // 2. Inline subagent status rows rendered under message body
  let rows = bodyEl.querySelectorAll(".msg-worker-row");
  assert.equal(rows.length, 2, "two attached Swarm subagent rows rendered");
  assert.equal(rows[0].querySelector(".dl-label").textContent, "MR !286 · @runtime-deploy");
  assert.equal(rows[0].querySelector(".dl-state").textContent, "进行中");
  assert.ok(rows[0].querySelector(".dl-spin"), "running subagent shows spinner indicator");
  assert.equal(rows[1].querySelector(".dl-label").textContent, "MR !286 · @coordinator");
  assert.equal(rows[1].querySelector(".dl-state").textContent, "已完成");
  assert.ok(rows[1].querySelector(".dl-dot"), "completed subagent shows dot indicator");

  // 3. Live SSE update transitions @runtime-deploy from 进行中 -> 已完成 in place
  store.setModel(makePenModel(true));
  drawer.refreshIfOpen();
  rows = bodyEl.querySelectorAll(".msg-worker-row");
  assert.equal(rows.length, 2);
  assert.equal(rows[0].querySelector(".dl-state").textContent, "已完成");
  assert.ok(rows[0].querySelector(".dl-dot"), "finished subagent switches to dot indicator");
});

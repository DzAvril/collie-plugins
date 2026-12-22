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

function makeFakeElement(tag, initialClass) {
  const attrs = new Map();
  const listeners = new Map();
  const classSet = new Set();
  const capturedPointers = [];
  const releasedPointers = [];

  const el = {
    tagName: String(tag || "div").toUpperCase(),
    nodeType: 1,
    _className: "",
    get className() { return this._className; },
    set className(v) {
      this._className = String(v || "");
      classSet.clear();
      for (const c of this._className.split(/\s+/).filter(Boolean)) classSet.add(c);
    },
    _textContent: "",
    get textContent() {
      if (this.children.length > 0) {
        return this.children.map((c) => c.textContent || "").join("");
      }
      return this._textContent;
    },
    set textContent(v) {
      for (const ch of this.children) ch.parentNode = null;
      this.children.length = 0;
      this._textContent = String(v ?? "");
    },
    id: "",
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
    offsetWidth: 410,
    offsetHeight: 420,
    scrollTop: 0,
    clientHeight: 260,
    scrollHeight: 500,
    _capturedPointers: capturedPointers,
    _releasedPointers: releasedPointers,
    classList: {
      add(...cls) { for (const c of cls) if (c) classSet.add(c); el._className = Array.from(classSet).join(" "); },
      remove(...cls) { for (const c of cls) classSet.delete(c); el._className = Array.from(classSet).join(" "); },
      toggle(c, force) {
        const on = force === undefined ? !classSet.has(c) : Boolean(force);
        if (on) classSet.add(c); else classSet.delete(c);
        el._className = Array.from(classSet).join(" ");
        return on;
      },
      contains(c) { return classSet.has(c); },
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
      if (k === "id") this.id = String(v);
      if (k.startsWith("data-")) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = String(v);
      }
    },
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
      const type = typeof ev === "string" ? ev : ev.type;
      const payload = typeof ev === "string"
        ? { type, target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} }
        : { target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...ev };
      const list = listeners.get(type) || [];
      for (const fn of list.slice()) fn(payload);
    },
    click() {
      this.dispatchEvent({ type: "click", isTrusted: true, target: this });
    },
    setPointerCapture(pid) {
      capturedPointers.push(pid);
    },
    releasePointerCapture(pid) {
      releasedPointers.push(pid);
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
    insertBefore(child, ref) {
      if (!child) return child;
      child.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      return child;
    },
    replaceChildren(...nodes) {
      for (const ch of this.children) ch.parentNode = null;
      this.children.length = 0;
      this._textContent = "";
      for (const n of nodes) this.appendChild(n);
    },
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    getBoundingClientRect() {
      const left = parseFloat(this.style.left) || 0;
      const top = parseFloat(this.style.top) || 0;
      const width = parseFloat(this.style.width) || this.offsetWidth || 410;
      const height = this.offsetHeight || 420;
      return { left, top, right: left + width, bottom: top + height, width, height };
    },
    querySelectorAll(sel) {
      const out = [];
      const parts = String(sel || "").split(",").map((s) => s.trim()).filter(Boolean);
      const matchesOne = (node, s) => {
        if (!node || node.nodeType !== 1) return false;
        const attrMatches = [];
        const rest = s.replace(/\[([^\]]+)\]/g, (_, expr) => {
          const [k, v] = expr.split("=");
          attrMatches.push([k.trim(), v ? v.replace(/^["']|["']$/g, "") : null]);
          return "";
        });
        const idMatch = rest.match(/#([a-zA-Z0-9_-]+)/);
        if (idMatch && node.id !== idMatch[1]) return false;
        const cleaned = rest.replace(/#[a-zA-Z0-9_-]+/g, "");
        const classTokens = cleaned.split(".").filter(Boolean);
        const tagToken = cleaned && !cleaned.startsWith(".") ? classTokens.shift() : "";
        if (tagToken && node.tagName.toLowerCase() !== tagToken.toLowerCase()) return false;
        for (const c of classTokens) {
          if (!node.classList.contains(c)) return false;
        }
        for (const [ak, av] of attrMatches) {
          let actual = node.getAttribute(ak);
          if (actual === null && ak.startsWith("data-")) {
            const camel = ak.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
            if (node.dataset && camel in node.dataset) actual = String(node.dataset[camel]);
          }
          if (actual === null) return false;
          if (av !== null && actual !== av) return false;
        }
        return true;
      };
      const walk = (n) => {
        for (const ch of n.children || []) {
          if (parts.some((p) => matchesOne(ch, p))) out.push(ch);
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
  if (initialClass) el.className = initialClass;
  return el;
}

function createHarness(viewW = 1280, viewH = 800) {
  const windowListeners = new Map();
  let curViewW = viewW;
  let curViewH = viewH;

  const body = makeFakeElement("body");
  const stageWrap = makeFakeElement("div", "stage-wrap");
  stageWrap.getBoundingClientRect = () => ({ left: 0, top: 0, right: curViewW, bottom: curViewH, width: curViewW, height: curViewH });

  const root = makeFakeElement("div", "popover");
  root.id = "popover";
  root.offsetWidth = 410;
  root.offsetHeight = 420;

  const arrowEl = makeFakeElement("div", "popover-arrow");
  arrowEl.id = "popover-arrow";

  const headEl = makeFakeElement("div", "popover-head");
  const titleWrap = makeFakeElement("div", "popover-title-wrap");
  const titleEl = makeFakeElement("h2", "popover-title");
  titleEl.id = "popover-title";
  const subEl = makeFakeElement("div", "popover-sub");
  subEl.id = "popover-sub";
  titleWrap.append(titleEl, subEl);

  const actionsWrap = makeFakeElement("div", "popover-actions");
  const extraEl = makeFakeElement("span");
  extraEl.id = "popover-head-extra";
  const widenBtn = makeFakeElement("button", "popover-widen hidden");
  widenBtn.id = "popover-widen";
  const widenIcon = makeFakeElement("svg");
  widenIcon.id = "popover-widen-icon-expand";
  widenBtn.appendChild(widenIcon);
  const closeBtn = makeFakeElement("button", "popover-close");
  closeBtn.id = "popover-close";
  const closeIcon = makeFakeElement("span");
  closeIcon.textContent = "×";
  closeBtn.appendChild(closeIcon);
  actionsWrap.append(extraEl, widenBtn, closeBtn);
  headEl.append(titleWrap, actionsWrap);

  const agentsEl = makeFakeElement("div", "popover-agents hidden");
  agentsEl.id = "popover-agents";
  agentsEl.hidden = true;
  const bodyEl = makeFakeElement("div", "popover-body");
  bodyEl.id = "popover-body";
  const footEl = makeFakeElement("div", "popover-foot hidden");
  footEl.id = "popover-foot";

  root.append(arrowEl, headEl, agentsEl, bodyEl, footEl);
  stageWrap.appendChild(root);
  body.appendChild(stageWrap);

  const byId = new Map([
    ["popover", root],
    ["popover-arrow", arrowEl],
    ["popover-title", titleEl],
    ["popover-sub", subEl],
    ["popover-head-extra", extraEl],
    ["popover-agents", agentsEl],
    ["popover-body", bodyEl],
    ["popover-foot", footEl],
    ["popover-widen", widenBtn],
    ["popover-close", closeBtn],
  ]);

  const fakeWindow = {
    get innerWidth() { return curViewW; },
    get innerHeight() { return curViewH; },
    addEventListener(ev, fn) {
      if (!windowListeners.has(ev)) windowListeners.set(ev, []);
      windowListeners.get(ev).push(fn);
    },
    removeEventListener(ev, fn) {
      const list = windowListeners.get(ev);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(ev) {
      const type = typeof ev === "string" ? ev : ev.type;
      const payload = typeof ev === "string" ? { type } : ev;
      for (const fn of (windowListeners.get(type) || []).slice()) fn(payload);
    },
    matchMedia() { return { matches: false }; },
  };

  const fakeDocument = {
    body,
    documentElement: stageWrap,
    activeElement: null,
    hidden: false,
    getElementById(id) { return byId.get(id) || null; },
    createElement(tag) { return makeFakeElement(tag); },
    createElementNS(_ns, tag) { return makeFakeElement(tag); },
    createTextNode(txt) { return { nodeType: 3, textContent: String(txt || ""), parentNode: null, get parentElement() { return this.parentNode; } }; },
    createDocumentFragment() { return { _isFrag: true, children: [], appendChild(c) { this.children.push(c); return c; } }; },
    addEventListener() {},
    removeEventListener() {},
    getSelection() { return null; },
  };

  const sandbox = {
    window: fakeWindow,
    document: fakeDocument,
    console,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Promise,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
    parseFloat,
    parseInt,
    isFinite,
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame: () => {},
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  loadScript("static/store.js", sandbox);
  loadScript("static/drawer.js", sandbox);

  const penA = {
    key: "topic-a",
    title: "Agent可视化办公室",
    state: "working",
    stateLabel: "正在执行",
    entries: [
      { id: "e1", role: "user", text: "帮我支持抽屉拖动", at: "2026-12-21T08:00:00Z" },
      { id: "e2", role: "collie", text: "好的，这就安排", at: "2026-12-21T08:01:00Z" },
    ],
    agents: [
      { name: "pasture-drawer-draggable", label: "抽屉拖动", status: "working", state: "working", paneId: "%12" },
    ],
    barnAgents: [],
    attentionCards: [],
    reviewCards: [],
    latestAt: "2026-12-21T08:01:00Z",
    latestMsgMs: Date.parse("2026-12-21T08:01:00Z"),
  };

  const penB = {
    key: "topic-b",
    title: "第二个话题",
    state: "idle",
    stateLabel: "空闲",
    entries: [{ id: "e10", role: "collie", text: "你好", at: "2026-12-21T07:00:00Z" }],
    agents: [],
    barnAgents: [],
    attentionCards: [],
    reviewCards: [],
    latestAt: "2026-12-21T07:00:00Z",
    latestMsgMs: Date.parse("2026-12-21T07:00:00Z"),
  };

  const model = {
    identity: { displayName: "Collie" },
    allPens: [penA, penB],
    meadowTopics: [penA, penB],
    barnTopics: [],
    liveAgents: penA.agents,
    barnAgents: [],
    attentionCards: [],
    reviewCards: [],
    counts: { barn: 0, barnAgents: 0, timers: 0 },
    timers: [],
    machines: [],
    peers: [],
  };

  const store = {
    getModel: () => model,
    setOpenTopicKey: () => {},
    markTopicRead: () => false,
    needsTopicHydration: () => false,
  };

  const Drawer = sandbox.window.ColliePastureDrawer || sandbox.ColliePastureDrawer;
  const drawer = Drawer.createDrawer({
    root,
    arrowEl,
    titleEl,
    subEl,
    extraEl,
    agentsEl,
    bodyEl,
    footEl,
    widenBtn,
    closeBtn,
    store,
    actions: {},
    toast: () => {},
  });

  return {
    Drawer,
    drawer,
    root,
    headEl,
    titleEl,
    subEl,
    extraEl,
    agentsEl,
    bodyEl,
    closeBtn,
    closeIcon,
    widenBtn,
    widenIcon,
    body,
    fakeWindow,
    model,
    penA,
    setViewport(w, h) {
      curViewW = w;
      curViewH = h;
      fakeWindow.dispatchEvent({ type: "resize" });
    },
  };
}

test("Pure drag helpers: clampPopoverPosition, computePopoverDragPosition, isPopoverDragExcludedTarget", () => {
  const { Drawer, headEl, titleEl, closeBtn, closeIcon, widenBtn, widenIcon } = createHarness();

  const plain = (o) => (o ? { left: o.left, top: o.top } : o);
  // 1. Clamp inside safe viewport
  assert.deepEqual(
    plain(Drawer.clampPopoverPosition({ left: 200, top: 120, popW: 410, popH: 420, viewW: 1280, viewH: 800 })),
    { left: 200, top: 120 }
  );
  // Negative overflow -> clamped to margin=12, topSafe=54
  assert.deepEqual(
    plain(Drawer.clampPopoverPosition({ left: -240, top: -80, popW: 410, popH: 420, viewW: 1280, viewH: 800 })),
    { left: 12, top: 54 }
  );
  // Bottom-right overflow -> clamped to viewW - 12 - popW = 858, viewH - 48 - popH = 332
  assert.deepEqual(
    plain(Drawer.clampPopoverPosition({ left: 1600, top: 999, popW: 410, popH: 420, viewW: 1280, viewH: 800 })),
    { left: 858, top: 332 }
  );

  // 2. computePopoverDragPosition applies delta + clamps
  assert.deepEqual(
    plain(Drawer.computePopoverDragPosition({ startLeft: 300, startTop: 140, deltaX: 120, deltaY: -40, popW: 410, popH: 420, viewW: 1280, viewH: 800 })),
    { left: 420, top: 100 }
  );
  assert.deepEqual(
    plain(Drawer.computePopoverDragPosition({ startLeft: 300, startTop: 140, deltaX: -500, deltaY: -300, popW: 410, popH: 420, viewW: 1280, viewH: 800 })),
    { left: 12, top: 54 }
  );

  // 3. Excluded targets inside .popover-head
  assert.equal(Drawer.isPopoverDragExcludedTarget(headEl, headEl), false);
  assert.equal(Drawer.isPopoverDragExcludedTarget(titleEl, headEl), false);
  assert.equal(Drawer.isPopoverDragExcludedTarget(closeBtn, headEl), true);
  assert.equal(Drawer.isPopoverDragExcludedTarget(closeIcon, headEl), true);
  assert.equal(Drawer.isPopoverDragExcludedTarget(widenBtn, headEl), true);
  assert.equal(Drawer.isPopoverDragExcludedTarget(widenIcon, headEl), true);

  const link = makeFakeElement("a");
  headEl.appendChild(link);
  assert.equal(Drawer.isPopoverDragExcludedTarget(link, headEl), true);

  const inp = makeFakeElement("input");
  headEl.appendChild(inp);
  assert.equal(Drawer.isPopoverDragExcludedTarget(inp, headEl), true);

  const noDragWrap = makeFakeElement("div");
  noDragWrap.setAttribute("data-no-drag", "");
  const noDragChild = makeFakeElement("span");
  noDragWrap.appendChild(noDragChild);
  headEl.appendChild(noDragWrap);
  assert.equal(Drawer.isPopoverDragExcludedTarget(noDragWrap, headEl), true);
  assert.equal(Drawer.isPopoverDragExcludedTarget(noDragChild, headEl), true);
});

test("Dragging .popover-head moves drawer via Pointer Events, clamps viewport, and survives live refresh & resize", () => {
  const { drawer, root, headEl, titleEl, agentsEl, body, fakeWindow, penA, setViewport } = createHarness(1280, 800);

  drawer.open("topic", "topic-a", { anchor: { x: 260, y: 300 }, anchorClearance: 64 });
  assert.equal(drawer.isOpen(), true);
  assert.equal(drawer.getCustomPosition(), null);
  assert.equal(agentsEl.hidden, false, "Pinned #popover-agents must remain visible for topic with agents");

  const initLeft = parseFloat(root.style.left);
  const initTop = parseFloat(root.style.top);
  assert.ok(Number.isFinite(initLeft) && Number.isFinite(initTop));

  // Pointer down on title -> move below threshold (2px) should NOT start drag
  headEl.dispatchEvent({ type: "pointerdown", pointerId: 7, pointerType: "mouse", button: 0, buttons: 1, clientX: 400, clientY: 120, target: titleEl });
  assert.deepEqual(headEl._capturedPointers, [7], "Should call setPointerCapture on pointerdown");
  fakeWindow.dispatchEvent({ type: "pointermove", pointerId: 7, pointerType: "mouse", buttons: 1, clientX: 401, clientY: 121 });
  assert.equal(drawer.getCustomPosition(), null, "Sub-threshold jitter should not switch to custom position");
  assert.equal(root.classList.contains("dragging"), false);

  // Move beyond threshold (+150, +60)
  fakeWindow.dispatchEvent({ type: "pointermove", pointerId: 7, pointerType: "mouse", buttons: 1, clientX: 550, clientY: 180 });
  assert.equal(root.classList.contains("dragging"), true);
  assert.equal(root.classList.contains("is-dragged"), true);
  assert.equal(body.classList.contains("popover-dragging"), true);
  assert.equal(root.dataset.placement, "center", "Directional arrow hides when dragged away from anchor");
  assert.deepEqual({ ...drawer.getCustomPosition() }, { left: initLeft + 150, top: initTop + 60 });
  assert.equal(root.style.left, `${initLeft + 150}px`);
  assert.equal(root.style.top, `${initTop + 60}px`);

  // Release pointer
  fakeWindow.dispatchEvent({ type: "pointerup", pointerId: 7, pointerType: "mouse", buttons: 0, clientX: 550, clientY: 180 });
  assert.equal(root.classList.contains("dragging"), false);
  assert.equal(body.classList.contains("popover-dragging"), false);
  assert.deepEqual(headEl._releasedPointers, [7], "Should release pointer capture on pointerup");
  assert.deepEqual({ ...drawer.getCustomPosition() }, { left: initLeft + 150, top: initTop + 60 });

  // Live polling refresh & reposition MUST NOT jump drawer back to original anchor
  penA.entries.push({ id: "e3", role: "collie", text: "实时刷新新消息", at: "2026-12-21T08:02:00Z" });
  drawer.refreshIfOpen();
  drawer.reposition();
  assert.deepEqual({ ...drawer.getCustomPosition() }, { left: initLeft + 150, top: initTop + 60 });
  assert.equal(root.style.left, `${initLeft + 150}px`);
  assert.equal(root.style.top, `${initTop + 60}px`);
  assert.equal(agentsEl.hidden, false, "Pinned #popover-agents must stay intact after drag + live refresh");

  // Drag far beyond bottom-right -> clamped strictly inside viewport (1280x800, pop 410x420 => maxLeft=858, maxTop=332)
  headEl.dispatchEvent({ type: "pointerdown", pointerId: 8, pointerType: "mouse", button: 0, buttons: 1, clientX: 550, clientY: 180, target: headEl });
  fakeWindow.dispatchEvent({ type: "pointermove", pointerId: 8, pointerType: "mouse", buttons: 1, clientX: 2500, clientY: 2000 });
  fakeWindow.dispatchEvent({ type: "pointerup", pointerId: 8, pointerType: "mouse", buttons: 0, clientX: 2500, clientY: 2000 });
  assert.deepEqual({ ...drawer.getCustomPosition() }, { left: 858, top: 332 });
  assert.equal(root.style.left, "858px");
  assert.equal(root.style.top, "332px");

  // Window shrinks to 900x600 -> resize re-clamps custom position (maxLeft = 900-12-410 = 478, maxTop = 600-48-420 = 132)
  setViewport(900, 600);
  assert.deepEqual({ ...drawer.getCustomPosition() }, { left: 478, top: 132 });
  assert.equal(root.style.left, "478px");
  assert.equal(root.style.top, "132px");
});

test("Interactive buttons inside .popover-head do not trigger drag, and close/reopen or view switch resets custom position", () => {
  const { drawer, root, headEl, extraEl, closeBtn, closeIcon, widenBtn, fakeWindow } = createHarness(1280, 800);

  drawer.open("topic", "topic-a", { anchor: { x: 260, y: 300 }, anchorClearance: 64 });
  const initLeft = parseFloat(root.style.left);
  const initTop = parseFloat(root.style.top);

  // Pressing close button (or its child icon), widen button, or dynamic button in #popover-head-extra must NOT drag
  const dynBtn = makeFakeElement("button", "btn sm");
  extraEl.appendChild(dynBtn);
  for (const target of [closeBtn, closeIcon, widenBtn, dynBtn]) {
    headEl._capturedPointers.length = 0;
    headEl.dispatchEvent({ type: "pointerdown", pointerId: 11, pointerType: "mouse", button: 0, buttons: 1, clientX: 500, clientY: 120, target });
    fakeWindow.dispatchEvent({ type: "pointermove", pointerId: 11, pointerType: "mouse", buttons: 1, clientX: 720, clientY: 260 });
    fakeWindow.dispatchEvent({ type: "pointerup", pointerId: 11, pointerType: "mouse", buttons: 0, clientX: 720, clientY: 260 });
    assert.equal(headEl._capturedPointers.length, 0, "Interactive head controls must not capture pointer for drag");
    assert.equal(drawer.getCustomPosition(), null, "Interactive head controls must not move drawer");
    assert.equal(root.style.left, `${initLeft}px`);
    assert.equal(root.style.top, `${initTop}px`);
  }

  // Right-click (button: 2) on header must not initiate drag
  headEl.dispatchEvent({ type: "pointerdown", pointerId: 12, pointerType: "mouse", button: 2, buttons: 2, clientX: 400, clientY: 120, target: headEl });
  fakeWindow.dispatchEvent({ type: "pointermove", pointerId: 12, pointerType: "mouse", buttons: 2, clientX: 600, clientY: 220 });
  assert.equal(drawer.getCustomPosition(), null);

  // Touch drag works smoothly
  headEl.dispatchEvent({ type: "pointerdown", pointerId: 21, pointerType: "touch", clientX: 400, clientY: 120, target: headEl });
  fakeWindow.dispatchEvent({ type: "pointermove", pointerId: 21, pointerType: "touch", clientX: 500, clientY: 200 });
  fakeWindow.dispatchEvent({ type: "pointerup", pointerId: 21, pointerType: "touch", clientX: 500, clientY: 200 });
  assert.deepEqual({ ...drawer.getCustomPosition() }, { left: initLeft + 100, top: initTop + 80 });

  // Switching to another topic resets custom position cleanly
  drawer.open("topic", "topic-b", { anchor: { x: 960, y: 300 }, anchorClearance: 64 });
  assert.equal(drawer.getCustomPosition(), null, "Switching view must reset custom position");
  assert.equal(root.classList.contains("is-dragged"), false);
  assert.equal(root.dataset.placement, "left", "Anchor on right side should place popover to the left");

  // Drag again, then click close button -> closes cleanly & clears custom position
  headEl.dispatchEvent({ type: "pointerdown", pointerId: 22, pointerType: "mouse", button: 0, buttons: 1, clientX: 400, clientY: 120, target: headEl });
  fakeWindow.dispatchEvent({ type: "pointermove", pointerId: 22, pointerType: "mouse", buttons: 1, clientX: 300, clientY: 180 });
  fakeWindow.dispatchEvent({ type: "pointerup", pointerId: 22, pointerType: "mouse", buttons: 0, clientX: 300, clientY: 180 });
  assert.ok(drawer.getCustomPosition() !== null);

  closeBtn.click();
  assert.equal(drawer.isOpen(), false);
  assert.equal(drawer.getCustomPosition(), null);

  // Reopen -> back to anchor positioning
  drawer.open("topic", "topic-a", { anchor: { x: 260, y: 300 }, anchorClearance: 64 });
  assert.equal(drawer.getCustomPosition(), null);
  assert.equal(root.dataset.placement, "right");
});

test("CSS guards: .popover-head grab cursor, dragging state disables transitions/selection and locks canvas", () => {
  const cssSrc = fs.readFileSync(path.join(ROOT, "static/style.css"), "utf8");
  assert.ok(cssSrc.includes(".popover.dragging,\n.popover.dragging *"), "Dragging must disable transitions & text selection");
  assert.ok(cssSrc.includes("body.popover-dragging #pasture-canvas"), "Dragging must disable pasture canvas pointer events");
  assert.ok(cssSrc.includes("cursor: grab;"), ".popover-head must advertise grab cursor");
  assert.ok(cssSrc.includes("touch-action: none;"), ".popover-head must set touch-action: none for touch/trackpad pointer drag");
  assert.ok(cssSrc.includes(".popover.dragging .popover-head"), "Dragging header must switch cursor to grabbing");
});

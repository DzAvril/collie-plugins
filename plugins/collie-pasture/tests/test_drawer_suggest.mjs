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
    _focused: false,
    _selStart: 0,
    _selEnd: 0,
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
    getBoundingClientRect() { return { top: 0, bottom: 240, left: 0, right: 320, width: 320, height: 240 }; },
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
        if (s.startsWith(".")) return this.classList.contains(s.slice(1));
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

function createDrawerHarness(initialModel) {
  let curModel = initialModel;
  const root = makeFakeElement("div");
  const titleEl = makeFakeElement("div");
  const subEl = makeFakeElement("div");
  const extraEl = makeFakeElement("div");
  const agentsEl = makeFakeElement("div");
  const bodyEl = makeFakeElement("div");
  const footEl = makeFakeElement("div");
  const closeBtn = makeFakeElement("button");
  const wideBtn = makeFakeElement("button");
  const stageWrap = makeFakeElement("div");
  root.append(titleEl, subEl, extraEl, agentsEl, bodyEl, footEl, closeBtn, wideBtn);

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
      innerWidth: 1280,
      innerHeight: 800,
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
  const actions = {
    whistleSay: async () => ({ ok: true, id: "e999" }),
  };

  const drawer = Drawer.createDrawer({
    root,
    titleEl,
    subEl,
    extraEl,
    agentsEl,
    bodyEl,
    footEl,
    closeBtn,
    wideBtn,
    stageWrap,
    store,
    actions,
    toast: () => {},
  });

  return { Drawer, drawer, store, root, bodyEl, footEl };
}

function makePen(key, entries, extra = {}) {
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
    ...extra,
  };
}

test("pure helpers: resolveTopicSuggestCandidate & canAcceptTopicSuggestWithTab align with Collie main app", () => {
  const { Drawer } = createDrawerHarness({ meadowTopics: [], barnTopics: [], allPens: [], identity: { displayName: "Collie" } });

  assert.equal(Drawer.normalizeSuggestText("  继续\n  跑全套单测 \t "), "继续 跑全套单测");

  // 1. Tail collie entry with suggest -> eligible
  const penOk = makePen("TopicA", [
    { id: "e1", role: "user", text: "修一下 bug", at: "2026-12-28T08:00:00Z" },
    { id: "e2", role: "collie", text: "已修复", suggest: "帮我跑下回归测试", at: "2026-12-28T08:01:00Z" },
  ]);
  const cand = Drawer.resolveTopicSuggestCandidate(penOk);
  assert.ok(cand);
  assert.equal(cand.entryId, "e2");
  assert.equal(cand.text, "帮我跑下回归测试");

  // 2. User already replied after Collie -> null
  const penReplied = makePen("TopicA", [
    { id: "e2", role: "collie", text: "已修复", suggest: "帮我跑下回归测试", at: "2026-12-28T08:01:00Z" },
    { id: "e3", role: "user", text: "收到", at: "2026-12-28T08:02:00Z" },
  ]);
  assert.equal(Drawer.resolveTopicSuggestCandidate(penReplied), null);

  // 3. Active pending decision card or --check or unresolved --opt -> null
  const penPending = makePen("TopicA", penOk.entries, {
    attentionCards: [{ id: "e2", kind: "opt", isAttention: true }],
  });
  assert.equal(Drawer.resolveTopicSuggestCandidate(penPending), null);
  assert.equal(
    Drawer.resolveTopicSuggestCandidate(makePen("TopicA", [{ id: "e2", role: "collie", text: "验收", check: true, suggest: "确认通过" }])),
    null
  );
  assert.equal(
    Drawer.resolveTopicSuggestCandidate(makePen("TopicA", [{ id: "e2", role: "collie", text: "选一个", options: ["A", "B"], suggest: "选 A" }])),
    null
  );

  // 4. Suppressed entryId -> null
  assert.equal(Drawer.resolveTopicSuggestCandidate(penOk, { suppressedIds: new Set(["e2"]) }), null);

  // 5. Tab acceptance guards
  assert.equal(Drawer.canAcceptTopicSuggestWithTab(cand, { inputValue: "", isComposing: false, pendingFileCount: 0, hasReplyQuote: false, visible: true }), true);
  assert.equal(Drawer.canAcceptTopicSuggestWithTab(cand, { inputValue: "a" }), false);
  assert.equal(Drawer.canAcceptTopicSuggestWithTab(cand, { inputValue: "", isComposing: true }), false);
  assert.equal(Drawer.canAcceptTopicSuggestWithTab(cand, { inputValue: "", pendingFileCount: 1 }), false);
  assert.equal(Drawer.canAcceptTopicSuggestWithTab(cand, { inputValue: "", hasReplyQuote: true }), false);
  assert.equal(Drawer.canAcceptTopicSuggestWithTab(cand, { inputValue: "", visible: false }), false);
  assert.equal(Drawer.canAcceptTopicSuggestWithTab(cand, { inputValue: "", disabled: true }), false);
});

test("topic drawer DOM: renders Collie suggest pill, accepts on Tab, respects IME/non-empty/Escape, updates on topic switch & live refresh", () => {
  const penA = makePen("TopicA", [
    { id: "e10", role: "user", text: "排查下接口超时", at: "2026-12-28T08:00:00Z" },
    { id: "e11", role: "collie", text: "已定位到慢查", suggest: "顺便加个索引并跑单测", at: "2026-12-28T08:01:00Z" },
  ]);
  const penB = makePen("TopicB", [
    { id: "e20", role: "collie", text: "没有预测的普通回复", at: "2026-12-28T08:05:00Z" },
  ]);
  const model = {
    identity: { displayName: "Collie" },
    meadowTopics: [penA, penB],
    barnTopics: [],
    allPens: [penA, penB],
    attentionCards: [],
    reviewCards: [],
  };
  const { drawer, store, bodyEl, footEl } = createDrawerHarness(model);

  drawer.open("topic", "TopicA");
  const replyInput = footEl.querySelector(".reply-textarea");
  assert.ok(replyInput, "composer textarea rendered");

  // 1. Suggest pill rendered inside latest Collie message with Tab badge & aria-description
  let sgBtn = bodyEl.querySelector(".msg-suggest");
  assert.ok(sgBtn, ".msg-suggest rendered from Collie entry.suggest");
  assert.equal(sgBtn.dataset.msgSuggest, "e11");
  assert.equal(sgBtn.querySelector(".ms-text").textContent, "顺便加个索引并跑单测");
  assert.ok(sgBtn.querySelector(".ms-kbd"), "Tab kbd badge shown when input is empty");
  assert.equal(replyInput.getAttribute("aria-description"), "按 Tab 填入建议：顺便加个索引并跑单测");

  // 2. IME composing must NOT accept on Tab
  replyInput.dispatchEvent({ type: "compositionstart" });
  assert.equal(sgBtn.querySelector(".ms-kbd"), null, "Tab kbd hidden during IME composition");
  let evIme = { type: "keydown", key: "Tab", isComposing: true, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {} };
  replyInput.dispatchEvent(evIme);
  assert.equal(evIme.defaultPrevented, false);
  assert.equal(replyInput.value, "");
  replyInput.dispatchEvent({ type: "compositionend" });
  assert.ok(sgBtn.querySelector(".ms-kbd"), "Tab kbd restored after compositionend");

  // 3. Pressing Tab accepts suggestion into textarea, focuses, dims pill, hides kbd
  let evTab = { type: "keydown", key: "Tab", shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, isComposing: false, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {} };
  replyInput.dispatchEvent(evTab);
  assert.equal(evTab.defaultPrevented, true);
  assert.equal(replyInput.value, "顺便加个索引并跑单测");
  assert.equal(replyInput._focused, true);
  assert.equal(replyInput._selStart, "顺便加个索引并跑单测".length);
  assert.equal(sgBtn.classList.contains("is-picked"), true);
  assert.equal(sgBtn.querySelector(".ms-kbd"), null, "Tab kbd hidden once input is non-empty");
  assert.equal(replyInput.getAttribute("aria-description"), null);

  // 4. Non-empty input must NOT re-trigger Tab accept
  replyInput.value = "自定义文本";
  replyInput.dispatchEvent({ type: "input" });
  let evTab2 = { type: "keydown", key: "Tab", defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {} };
  replyInput.dispatchEvent(evTab2);
  assert.equal(evTab2.defaultPrevented, false);
  assert.equal(replyInput.value, "自定义文本");

  // 5. Clearing input restores Tab badge; Escape dismisses suggest
  replyInput.value = "";
  replyInput.dispatchEvent({ type: "input" });
  assert.ok(sgBtn.querySelector(".ms-kbd"), "Tab kbd restored when cleared");
  let evEsc = { type: "keydown", key: "Escape", defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {} };
  replyInput.dispatchEvent(evEsc);
  assert.equal(evEsc.defaultPrevented, true);
  assert.equal(bodyEl.querySelector(".msg-suggest"), null, "Escape dismisses suggest row");

  // 6. Switching to TopicB (no suggest) keeps no suggest; switching to TopicC with suggest shows TopicC's suggest
  drawer.open("topic", "TopicB");
  assert.equal(bodyEl.querySelector(".msg-suggest"), null);

  const penC = makePen("TopicC", [
    { id: "e30", role: "collie", text: "准备就绪", suggest: "开始执行灰度", at: "2026-12-28T08:10:00Z" },
  ]);
  store.setModel({ ...model, meadowTopics: [penA, penB, penC], allPens: [penA, penB, penC] });
  drawer.open("topic", "TopicC");
  const sgC = bodyEl.querySelector(".msg-suggest");
  assert.ok(sgC);
  assert.equal(sgC.querySelector(".ms-text").textContent, "开始执行灰度");

  // 7. Global Tab inside drawer body (via tryAcceptTopicSuggest) accepts TopicC suggest
  const evGlobalTab = { type: "keydown", key: "Tab", target: bodyEl, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {} };
  assert.equal(drawer.tryAcceptTopicSuggest(evGlobalTab), true);
  assert.equal(evGlobalTab.defaultPrevented, true);
  assert.equal(footEl.querySelector(".reply-textarea").value, "开始执行灰度");

  // 8. Live SSE update where user replies removes suggest row automatically
  const penCReplied = makePen("TopicC", [
    ...penC.entries,
    { id: "e31", role: "user", text: "开始执行灰度", at: "2026-12-28T08:11:00Z" },
  ]);
  store.setModel({ ...model, meadowTopics: [penA, penB, penCReplied], allPens: [penA, penB, penCReplied] });
  drawer.refreshIfOpen();
  assert.equal(bodyEl.querySelector(".msg-suggest"), null, "live user reply removes suggest row");
});

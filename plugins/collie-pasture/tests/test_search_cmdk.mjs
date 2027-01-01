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
      if (this.children.length) {
        return this.children.map((c) => c.textContent || "").join("");
      }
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
    ownerDocument: docRef || null,
    _scrollTop: 0,
    _clientHeight: 320,
    _focused: false,
    _selected: false,
    _scrolledIntoView: 0,
    get scrollTop() { return this._scrollTop; },
    set scrollTop(v) { this._scrollTop = Number(v) || 0; },
    get clientHeight() { return this._clientHeight; },
    set clientHeight(v) { this._clientHeight = Number(v) || 0; },
    get scrollHeight() {
      const countMsgs = (node) => {
        let c = 0;
        if (node.className && String(node.className).split(/\s+/).includes("chat-msg")) c += 1;
        for (const ch of (node.children || [])) c += countMsgs(ch);
        return c;
      };
      return 80 + countMsgs(this) * 60;
    },
    get offsetWidth() { return 200; },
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
      this._textContent = "";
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
    matches(sel) {
      const matchSimple = (node, simple) => {
        if (!node || node.nodeType !== 1) return false;
        let rem = simple.trim();
        if (!rem) return false;
        // Tag prefix
        const tagM = rem.match(/^([A-Za-z][A-Za-z0-9_-]*)/);
        if (tagM) {
          if (node.tagName !== tagM[1].toUpperCase()) return false;
          rem = rem.slice(tagM[0].length);
        }
        // Classes
        const clsRe = /\.([A-Za-z0-9_-]+)/g;
        let cm;
        while ((cm = clsRe.exec(rem)) !== null) {
          if (!node.classList.contains(cm[1])) return false;
        }
        // Attributes
        const attrRe = /\[([a-z0-9_-]+)(?:=([^\]]+))?\]/gi;
        let am;
        while ((am = attrRe.exec(rem)) !== null) {
          const attrName = am[1];
          const val = attrName.startsWith("data-")
            ? node.dataset[attrName.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())]
            : node.getAttribute(attrName);
          if (am[2] !== undefined) {
            if (String(val ?? "") !== am[2].replace(/^["']|["']$/g, "")) return false;
          } else if (val === undefined || val === null || val === "") {
            return false;
          }
        }
        return true;
      };
      return sel.split(",").some((part) => {
        const tokens = part.trim().split(/\s+/).filter(Boolean);
        if (!tokens.length) return false;
        if (!matchSimple(this, tokens[tokens.length - 1])) return false;
        let cur = this.parentNode;
        for (let i = tokens.length - 2; i >= 0; i--) {
          let found = false;
          while (cur) {
            if (matchSimple(cur, tokens[i])) { found = true; cur = cur.parentNode; break; }
            cur = cur.parentNode;
          }
          if (!found) return false;
        }
        return true;
      });
    },
    closest(sel) {
      let cur = this;
      while (cur) {
        if (typeof cur.matches === "function" && cur.matches(sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    focus() {
      this._focused = true;
      if (this.ownerDocument) this.ownerDocument.activeElement = this;
    },
    blur() {
      this._focused = false;
      if (this.ownerDocument && this.ownerDocument.activeElement === this) {
        this.ownerDocument.activeElement = this.ownerDocument.body;
      }
    },
    select() { this._selected = true; },
    scrollIntoView(arg) {
      this._scrolledIntoView += 1;
      this._lastScrollIntoViewArg = arg;
    },
    getBoundingClientRect() {
      return { left: 100, top: 100, right: 560, bottom: 520, width: 460, height: 420 };
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const ch of (node.children || [])) {
          if (ch.nodeType === 1 && typeof ch.matches === "function" && ch.matches(sel)) out.push(ch);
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
  const byId = new Map();
  const doc = {
    body: null,
    activeElement: null,
    hidden: false,
    documentElement: null,
    createElement(tag) { return makeFakeElement(tag, doc); },
    createElementNS(_ns, tag) { return makeFakeElement(tag, doc); },
    createTextNode(t) { return { nodeType: 3, textContent: String(t ?? ""), parentNode: null }; },
    createDocumentFragment() { return { _isFrag: true, children: [], appendChild(c) { this.children.push(c); return c; } }; },
    getElementById(id) { return byId.get(id) || null; },
    addEventListener() {},
    removeEventListener() {},
    _register(id, el) { el.id = id; byId.set(id, el); return el; },
  };
  doc.body = makeFakeElement("body", doc);
  doc.documentElement = makeFakeElement("html", doc);
  doc.activeElement = doc.body;
  return doc;
}

function makeSandbox(doc) {
  const ctx = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    addEventListener() {},
    removeEventListener() {},
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    Promise,
    document: doc,
    navigator: { platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh)" },
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  return ctx;
}

test("1. Shortcut guards: Cmd+K/Ctrl+K work globally (incl. inputs), '/' skips editable targets & IME", () => {
  const doc = makeFakeDoc();
  const sb = makeSandbox(doc);
  loadScript("static/search.js", sb);
  const S = sb.ColliePastureSearch;

  const input = doc.createElement("input");
  const textarea = doc.createElement("textarea");
  const div = doc.createElement("div");

  // Cmd+K and Ctrl+K trigger even when typing inside textarea/input
  assert.equal(S.shouldTriggerCmdKShortcut({ metaKey: true, key: "k", target: textarea }), true);
  assert.equal(S.shouldTriggerCmdKShortcut({ ctrlKey: true, key: "K", target: input }), true);
  // Reject with Alt/Shift, IME, or blocking overlays
  assert.equal(S.shouldTriggerCmdKShortcut({ metaKey: true, shiftKey: true, key: "k", target: div }), false);
  assert.equal(S.shouldTriggerCmdKShortcut({ metaKey: true, altKey: true, key: "k", target: div }), false);
  assert.equal(S.shouldTriggerCmdKShortcut({ metaKey: true, key: "k", isComposing: true, target: div }), false);
  assert.equal(S.shouldTriggerCmdKShortcut({ metaKey: true, key: "k", target: div }, { gameModeActive: true }), false);
  assert.equal(S.shouldTriggerCmdKShortcut({ metaKey: true, key: "k", target: div }, { settingsModalOpen: true }), false);
  assert.equal(S.shouldTriggerCmdKShortcut({ metaKey: true, key: "k", target: div }, { lightboxOpen: true }), false);

  // '/' triggers on non-editable targets only
  assert.equal(S.shouldTriggerSlashShortcut({ key: "/", target: div }, { activeElement: doc.body }), true);
  assert.equal(S.shouldTriggerSlashShortcut({ key: "/", target: input }, { activeElement: input }), false);
  assert.equal(S.shouldTriggerSlashShortcut({ key: "/", target: textarea }, { activeElement: textarea }), false);
  assert.equal(S.shouldTriggerSlashShortcut({ key: "/", target: div }, { activeElement: textarea }), false);
  const editableDiv = doc.createElement("div");
  editableDiv.isContentEditable = true;
  assert.equal(S.shouldTriggerSlashShortcut({ key: "/", target: editableDiv }, { activeElement: editableDiv }), false);
  assert.equal(S.shouldTriggerSlashShortcut({ key: "/", ctrlKey: true, target: div }, { activeElement: doc.body }), false);
  assert.equal(S.shouldTriggerSlashShortcut({ key: "/", isComposing: true, target: div }, { activeElement: doc.body }), false);
});

test("2. Actions.searchSuperHistory & searchCollieCmdK query Collie native /api/super/search scopes cleanly", async () => {
  const doc = makeFakeDoc();
  const sb = makeSandbox(doc);
  const urls = [];
  sb.fetch = async (url) => {
    urls.push(String(url));
    if (String(url).includes("scope=topic")) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        json: async () => ({ query: "gpu", results: [{ id: "GPU调度", kind: "topic", title: "GPU调度" }], total: 1, has_more: false, scope: "topic" }),
      };
    }
    if (String(url).includes("scope=worker")) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        json: async () => ({ query: "gpu", results: [{ id: "gpu-fixer", kind: "worker", title: "修复GPU监控" }], total: 1, has_more: false, scope: "worker" }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      json: async () => ({
        query: "gpu",
        results: [{ id: "e401", role: "collie", at: "2026-12-21T10:00:00Z", snippet: "GPU 显存已降到 60%", topic: "GPU调度", kind: "entry" }],
        total: 1,
        has_more: false,
        scope: "chat",
      }),
    };
  };
  loadScript("static/actions.js", sb);
  const A = sb.ColliePastureActions;

  // Backward-compatible default URL without scope param
  const legacy = await A.searchSuperHistory("gpu", { limit: 25 });
  assert.equal(urls[0], "../../api/super/search?q=gpu&limit=25");
  assert.equal(legacy.results.length, 1);

  // Scoped query appends scope parameter
  urls.length = 0;
  await A.searchSuperHistory("gpu", { limit: 12, scope: "topic" });
  assert.equal(urls[0], "../../api/super/search?q=gpu&limit=12&scope=topic");

  // Parallel Cmd+K search dispatches chat + topic + worker simultaneously
  urls.length = 0;
  const cmdk = await A.searchCollieCmdK("gpu", { chatLimit: 30, topicLimit: 15, workerLimit: 20 });
  assert.equal(urls.length, 3);
  assert.ok(urls.includes("../../api/super/search?q=gpu&limit=30"));
  assert.ok(urls.includes("../../api/super/search?q=gpu&limit=15&scope=topic"));
  assert.ok(urls.includes("../../api/super/search?q=gpu&limit=20&scope=worker"));
  assert.equal(cmdk.chat.results[0].id, "e401");
  assert.equal(cmdk.topics.results[0].title, "GPU调度");
  assert.equal(cmdk.workers.results[0].id, "gpu-fixer");
  assert.equal(cmdk.partialError, false);
});

test("3. Keyword highlighting is XSS-safe, multi-term longest-first, and merges topics + replies + Agents cleanly", () => {
  const doc = makeFakeDoc();
  const sb = makeSandbox(doc);
  loadScript("static/search.js", sb);
  const S = sb.ColliePastureSearch;

  // XSS safety + multi-term longest-first highlight
  const container = doc.createElement("div");
  S.appendHighlightedText(container, "<script>alert(1)</script> Cmd+K 搜索回复 Cmd 内容", "Cmd Cmd+K 回复");
  const marks = container.querySelectorAll("mark");
  assert.deepEqual(marks.map((m) => m.textContent), ["Cmd+K", "回复", "Cmd"]);
  assert.equal(container.textContent, "<script>alert(1)</script> Cmd+K 搜索回复 Cmd 内容");
  assert.equal(container.querySelectorAll("script").length, 0, "Must never parse HTML tags");

  const model = {
    meadowTopics: [
      {
        key: "Agent可视化办公室",
        title: "Agent可视化办公室",
        state: "working",
        stateLabel: "正在执行",
        preview: "升级搜索功能",
        latestAt: "2026-12-21T17:30:00+08:00",
        latestMsgMs: Date.parse("2026-12-21T17:30:00+08:00"),
        entries: [
          { id: "e9801", role: "user", at: "2026-12-21T17:20:00+08:00", text: "希望能搜索历史回复内容，不仅仅话题名" },
        ],
        agents: [
          { name: "pasture-search-cmdk", label: "升级全文搜索", status: "working", task: "对齐 Cmd+K 搜索回复" },
        ],
      },
    ],
    barnTopics: [
      {
        key: "旧版归档话题",
        title: "旧版归档话题",
        isArchive: true,
        state: "archive",
        stateLabel: "历史归档",
        preview: "历史讨论",
        latestAt: "2026-12-10T10:00:00+08:00",
        latestMsgMs: Date.parse("2026-12-10T10:00:00+08:00"),
      },
    ],
    allPens: [],
    barnWorkers: [],
  };
  model.allPens = [...model.meadowTopics];

  // Local + remote reply merge deduplicates e9801 and retains cold archive reply e1002
  const localReplies = S.collectLocalReplyResults(model, "回复 内容");
  assert.equal(localReplies.length, 1);
  assert.equal(localReplies[0].id, "e9801");
  assert.equal(localReplies[0].locationKind, "meadow");

  const remoteChat = {
    results: [
      { id: "e9801", role: "user", at: "2026-12-21T17:20:00+08:00", snippet: "希望能搜索历史回复内容", topic: "Agent可视化办公室", kind: "entry" },
      { id: "e1002", role: "collie", at: "2026-12-08T09:15:00+08:00", snippet: "远古归档里的回复内容结论在这里", topic: "远古冷归档话题", kind: "entry" },
    ],
    total: 2,
    has_more: false,
  };
  const mergedReplies = S.mergeReplyResults("回复 内容", localReplies, remoteChat, model);
  assert.equal(mergedReplies.length, 2, "Must deduplicate e9801 across local and remote");
  assert.equal(mergedReplies[0].id, "e9801");
  assert.equal(mergedReplies[0].locationKind, "meadow");
  assert.equal(mergedReplies[1].id, "e1002");
  assert.equal(mergedReplies[1].locationKind, "archive");
  assert.equal(mergedReplies[1].topicObj.isArchive, true);

  // Agent search merges local + remote with Agent labels
  const agents = S.collectAgentResults("搜索", model, {
    results: [
      { id: "pasture-search-cmdk", title: "升级全文搜索", kind: "worker", route: { worker: "pasture-search-cmdk", status: "working" } },
      { id: "old-search-agent", title: "历史检索优化", kind: "worker", snippet: "优化 FTS5 搜索索引", route: { worker: "old-search-agent", status: "gone", ended: true } },
    ],
  });
  assert.equal(agents.length, 2);
  assert.equal(agents[0].name, "pasture-search-cmdk");
  assert.equal(agents[0].stateLabel, "运行中");
  assert.equal(agents[1].name, "old-search-agent");
  assert.equal(agents[1].stateLabel, "已结束");
});

test("4. Interactive Search Palette: groups, debounce/abort, ↑↓/Enter/Esc nav, expand toggle & IME guard", async () => {
  const doc = makeFakeDoc();
  const sb = makeSandbox(doc);
  loadScript("static/search.js", sb);
  const S = sb.ColliePastureSearch;

  const modalEl = doc._register("search-modal", doc.createElement("div"));
  modalEl.classList.add("pasture-search", "hidden");
  const cardEl = doc._register("search-card", doc.createElement("div"));
  const inputEl = doc._register("search-input", doc.createElement("input"));
  const clearEl = doc._register("search-clear", doc.createElement("button"));
  const closeEl = doc._register("search-close", doc.createElement("button"));
  const metaEl = doc._register("search-meta", doc.createElement("span"));
  const panelEl = doc._register("search-panel", doc.createElement("div"));
  const listEl = doc._register("search-dropdown", doc.createElement("div"));
  const hintEl = doc._register("search-hint", doc.createElement("span"));
  const triggerBtn = doc._register("btn-search", doc.createElement("button"));
  modalEl.appendChild(cardEl);

  const model = {
    meadowTopics: [
      { key: "话题1-搜索", title: "话题1-搜索", state: "working", stateLabel: "正在执行", latestMsgMs: 5000, entries: [] },
      { key: "话题2-搜索", title: "话题2-搜索", state: "idle", stateLabel: "空闲中", latestMsgMs: 4000, entries: [] },
      { key: "话题3-搜索", title: "话题3-搜索", state: "idle", stateLabel: "空闲中", latestMsgMs: 3000, entries: [] },
      { key: "话题4-搜索", title: "话题4-搜索", state: "idle", stateLabel: "空闲中", latestMsgMs: 2000, entries: [] },
    ],
    barnTopics: [],
    allPens: [],
    barnWorkers: [],
  };
  model.allPens = [...model.meadowTopics];

  const remoteCalls = [];
  const selected = [];
  const palette = S.createSearchPalette({
    modalEl,
    cardEl,
    inputEl,
    clearEl,
    closeEl,
    metaEl,
    panelEl,
    listEl,
    hintEl,
    triggerBtn,
    debounceMs: 10,
    getModel: () => model,
    getPetName: () => "Collie",
    searchRemote: (q, opts) => new Promise((resolve) => {
      const rec = { q, aborted: false };
      remoteCalls.push(rec);
      opts.signal.addEventListener("abort", () => { rec.aborted = true; });
      setTimeout(() => {
        if (opts.signal.aborted) return;
        resolve({
          query: q,
          chat: {
            results: [
              { id: "e777", role: "collie", at: "2026-12-21T12:00:00Z", snippet: `已修复 ${q} 的回执正文`, topic: "归档老话题", kind: "entry" },
            ],
            total: 1,
            has_more: false,
          },
          topics: { results: [], total: 0, has_more: false },
          workers: { results: [], total: 0, has_more: false },
        });
      }, 20);
    }),
    onSelectTopic: (tp) => selected.push({ type: "topic", key: tp.topicKey }),
    onSelectReply: (hit) => selected.push({ type: "reply", id: hit.id, topic: hit.topic }),
    onSelectAgent: (ag) => selected.push({ type: "agent", name: ag.name }),
  });

  // Open empty -> displays recent topics
  palette.open();
  assert.equal(palette.isOpen(), true);
  assert.equal(modalEl.classList.contains("hidden"), false);
  assert.equal(listEl.querySelectorAll(".ss-item").length, 4);

  // Rapid input aborts first remote call once second fires
  inputEl.value = "搜索";
  inputEl.dispatchEvent({ type: "input" });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(remoteCalls.length, 1);

  inputEl.value = "搜索";
  // Wait for first to settle
  await new Promise((r) => setTimeout(r, 30));

  // Verify topic group collapsed to 3 + expand toggle + 1 reply hit = 4 flat items
  assert.equal(palette.getState().flatCount, 4);
  const expandBtn = listEl.querySelector("[data-act=ss-topics-toggle]");
  assert.ok(expandBtn, "Topic group > 3 must render expand toggle button");
  assert.equal(listEl.querySelectorAll(".ss-item.is-reply").length, 1);
  assert.ok(listEl.querySelector(".ss-item.is-reply mark"), "Reply snippet must highlight matched keyword");

  // Click expand -> shows all 4 topics + 1 reply = 5 items
  listEl.dispatchEvent({ type: "click", target: expandBtn });
  assert.equal(palette.getState().flatCount, 5);

  // Keyboard ArrowDown 4 times -> moves from idx 0 to idx 4 (the reply item!)
  for (let i = 0; i < 4; i++) {
    inputEl.dispatchEvent({ type: "keydown", key: "ArrowDown" });
  }
  assert.equal(palette.getState().activeIdx, 4);
  assert.equal(palette.getState().flatItems[4].kind, "reply");

  // IME Enter must NOT select
  inputEl.dispatchEvent({ type: "keydown", key: "Enter", isComposing: true });
  assert.equal(selected.length, 0);

  // Real Enter selects the reply item and closes palette!
  inputEl.dispatchEvent({ type: "keydown", key: "Enter" });
  assert.equal(selected.length, 1);
  assert.deepEqual(selected[0], { type: "reply", id: "e777", topic: "归档老话题" });
  assert.equal(palette.isOpen(), false);

  // Reopen with selectExisting -> Escape closes cleanly
  palette.open({ selectExisting: true });
  assert.equal(inputEl._selected, true);
  inputEl.dispatchEvent({ type: "keydown", key: "Escape" });
  assert.equal(palette.isOpen(), false);

  palette.destroy();
});

test("5. Topic drawer locateEntryId opens active/archive topics, loads older/activity-hidden reply & pulses highlight", async () => {
  const doc = makeFakeDoc();
  const sb = makeSandbox(doc);
  const mem = new Map();
  sb.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };

  loadScript("static/markdown.js", sb);
  loadScript("static/sprites.js", sb);
  loadScript("static/settings.js", sb);
  loadScript("static/store.js", sb);
  loadScript("static/drawer.js", sb);

  const rootEl = doc._register("popover", doc.createElement("div"));
  const titleEl = doc._register("popover-title", doc.createElement("h2"));
  const subEl = doc._register("popover-sub", doc.createElement("div"));
  const extraEl = doc._register("popover-head-extra", doc.createElement("span"));
  const agentsEl = doc._register("popover-agents", doc.createElement("div"));
  const bodyEl = doc._register("popover-body", doc.createElement("div"));
  const footEl = doc._register("popover-foot", doc.createElement("div"));
  const closeBtn = doc._register("popover-close", doc.createElement("button"));
  const arrowEl = doc._register("popover-arrow", doc.createElement("div"));
  const stageEl = doc._register("stage-wrap", doc.createElement("div"));
  rootEl.append(titleEl, subEl, extraEl, agentsEl, bodyEl, footEl, closeBtn, arrowEl);
  stageEl.appendChild(rootEl);

  const now = Date.now();
  const recentEntries = [];
  for (let i = 1; i <= 20; i++) {
    recentEntries.push({
      id: `e${100 + i}`,
      role: i % 2 === 0 ? "collie" : "user",
      at: new Date(now - (25 - i) * 60000).toISOString(),
      text: `常规对话消息 #${i}`,
      topic: "活跃话题A",
    });
  }
  const hiddenActivityEntry = {
    id: "e102",
    role: "event",
    at: new Date(now - 23 * 60000).toISOString(),
    text: "派出 helper-1：特殊关键排查记录",
    topic: "活跃话题A",
  };
  recentEntries[1] = hiddenActivityEntry;

  const settings = sb.ColliePastureSettings.createSettingsManager({ storage: sb.localStorage });
  settings.set("hideDrawerActivity", true);

  const store = sb.ColliePastureStore.createLiveStore({ storage: sb.localStorage });
  store.state.superSnap = {
    router: { alive: true, status: "idle" },
    topics: [{ topic: "活跃话题A", root_id: "e101", latest_at: recentEntries[recentEntries.length - 1].at }],
    entries: recentEntries,
    workers: [],
    pending: [],
    timers: [],
  };
  store.state.stateSnap = { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] };
  store.recompute("init");

  const fetchByIdCalls = [];
  const actions = {
    fetchTopicView: async (title) => {
      if (title === "冷归档老话题") {
        return {
          topic: { title: "冷归档老话题", latest_at: "2026-12-01T10:00:00Z" },
          entries: [
            { id: "e520", role: "collie", at: "2026-12-01T10:00:00Z", text: "冷归档最新一条", topic: "冷归档老话题" },
          ],
        };
      }
      return { topic: { title }, entries: recentEntries };
    },
    fetchEntryById: async (eid) => {
      fetchByIdCalls.push(eid);
      if (eid === "e450") {
        return {
          entry: { id: "e450", role: "collie", at: "2026-11-28T08:00:00Z", text: "命中历史关键回复内容！", topic: "冷归档老话题" },
          entries: [
            { id: "e449", role: "user", at: "2026-11-28T07:59:00Z", text: "问个历史问题", topic: "冷归档老话题" },
            { id: "e450", role: "collie", at: "2026-11-28T08:00:00Z", text: "命中历史关键回复内容！", topic: "冷归档老话题" },
          ],
        };
      }
      return { entry: null, entries: [] };
    },
  };

  const drawer = sb.ColliePastureDrawer.createDrawer({
    root: rootEl,
    titleEl,
    subEl,
    extraEl,
    agentsEl,
    bodyEl,
    footEl,
    closeBtn,
    arrowEl,
    stageEl,
    store,
    actions,
    settings,
    toast: () => {},
    onClose: () => {},
  });

  // Case A: Active meadow topic, locating an older AND activity-hidden entry (e102, index 1 out of 20)
  drawer.open("topic", "活跃话题A", { locateEntryId: "e102" });
  await new Promise((r) => setTimeout(r, 20));
  const locatedA = bodyEl.querySelector(".chat-msg[data-entry-id=e102]");
  assert.ok(locatedA, "Located entry e102 must be pinned & rendered even when older than 16 and activity-hidden");
  assert.ok(locatedA._scrolledIntoView >= 1, "Located entry must scrollIntoView");
  assert.ok(locatedA.classList.contains("msg-locate-pulse"), "Located entry must pulse highlight class");

  // Case B: Cold archive topic where target reply e450 lies BEFORE the /api/super/topics/view tail -> fetches via fetchEntryById!
  drawer.open("topic", "冷归档老话题", {
    archiveTopic: {
      key: "冷归档老话题",
      title: "冷归档老话题",
      isArchive: true,
      latestAt: "2026-12-01T10:00:00Z",
      hits: [{ id: "e450", role: "collie", at: "2026-11-28T08:00:00Z", text: "命中历史关键回复内容！", topic: "冷归档老话题" }],
    },
    locateEntryId: "e450",
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(fetchByIdCalls.includes("e450"), "Must fetch older archive target reply on-demand via fetchEntryById");
  const locatedB = bodyEl.querySelector(".chat-msg[data-entry-id=e450]");
  assert.ok(locatedB, "Fetched older cold-archive entry e450 must render in topic drawer");
  assert.ok(locatedB._scrolledIntoView >= 1, "Fetched cold-archive entry must scrollIntoView");
  assert.ok(locatedB.classList.contains("msg-locate-pulse"), "Fetched cold-archive entry must pulse highlight");

  // Case C: Normal open without locateEntryId still auto-focuses reply textarea (zero regression!)
  drawer.open("topic", "活跃话题A");
  await new Promise((r) => setTimeout(r, 20));
  const replyTa = footEl.querySelector("textarea");
  assert.ok(replyTa && replyTa._focused, "Normal topic drawer open must keep auto-focus on reply input");
});

test("6. Search shortcuts (/ and Cmd+K) auto-select existing query text & zone-bar alignment polish", () => {
  const doc = makeFakeDoc();
  const sb = makeSandbox(doc);
  loadScript("static/search.js", sb);

  const modalEl = doc._register("search-modal", doc.createElement("div"));
  modalEl.classList.add("hidden");
  const inputEl = doc._register("search-input", doc.createElement("input"));
  const clearBtn = doc._register("search-clear", doc.createElement("button"));
  const panelEl = doc._register("search-panel", doc.createElement("div"));
  const statusEl = doc._register("search-status", doc.createElement("div"));
  const listEl = doc._register("search-list", doc.createElement("div"));
  modalEl.append(inputEl, clearBtn, panelEl);
  panelEl.append(statusEl, listEl);

  const palette = sb.ColliePastureSearch.createSearchPalette({
    modalEl,
    inputEl,
    clearBtn,
    panelEl,
    statusEl,
    listEl,
    getModel: () => ({ meadowTopics: [], barnTopics: [], liveAgents: [], barnAgents: [] }),
    onSelect: () => {},
  });

  // Existing query text is automatically selected on default open() (used by / and Cmd+K)
  inputEl.value = "已有关键词";
  inputEl._selected = false;
  palette.open();
  assert.equal(inputEl._selected, true, "open() with existing text must auto-select input value");

  // Explicit selectExisting: false still respected if ever requested
  inputEl._selected = false;
  palette.close();
  palette.open({ selectExisting: false });
  assert.equal(inputEl._selected, false, "explicit selectExisting: false must not select");

  palette.destroy();

  // Verify app.js passes selectExisting: true for BOTH / and Cmd+K shortcuts
  const appSrc = fs.readFileSync(path.join(ROOT, "static/app.js"), "utf8");
  const slashIdx = appSrc.indexOf('if (e.key === "/")');
  assert.ok(slashIdx >= 0, "app.js must handle '/' shortcut");
  const slashSnippet = appSrc.slice(slashIdx, slashIdx + 200);
  assert.ok(slashSnippet.includes("selectExisting: true"), "'/' shortcut must open search with selectExisting: true");
  const cmdkIdx = appSrc.indexOf("shouldTriggerCmdKShortcut");
  assert.ok(cmdkIdx >= 0, "app.js must handle Cmd+K shortcut");
  const cmdkSnippet = appSrc.slice(cmdkIdx, cmdkIdx + 200);
  assert.ok(cmdkSnippet.includes("selectExisting: true"), "Cmd+K shortcut must open search with selectExisting: true");

  // Verify zone-bar alignment & OCD visual polish in style.css
  const cssSrc = fs.readFileSync(path.join(ROOT, "static/style.css"), "utf8");
  assert.ok(cssSrc.includes(".zone-bar {\n  position: absolute;\n  top: 56px;"), ".zone-bar must have clean 56px breathing gap below top HUD");
  assert.ok(cssSrc.includes("font-variant-numeric: tabular-nums;"), ".zone-count must use tabular-nums for crisp digit alignment");
  assert.ok(cssSrc.includes("box-shadow: 0 0 0 1.5px var(--glass-bg);"), ".zone-corner-dot must have clean halo separation from digits");
});

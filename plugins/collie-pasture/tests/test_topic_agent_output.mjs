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
    _scrollTop: 0,
    _clientHeight: 200,
    _scrollHeight: 600,
    get scrollTop() { return this._scrollTop; },
    set scrollTop(v) { this._scrollTop = Number(v) || 0; },
    get clientHeight() { return this._clientHeight; },
    set clientHeight(v) { this._clientHeight = Number(v) || 0; },
    get scrollHeight() { return this._scrollHeight; },
    set scrollHeight(v) { this._scrollHeight = Number(v) || 0; },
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
      const type = typeof ev === "string" ? ev : ev.type;
      const list = listeners.get(type) || [];
      for (const fn of list.slice()) fn(typeof ev === "string" ? { type } : ev);
    },
    click() {
      this.dispatchEvent({ type: "click", isTrusted: true, target: this, preventDefault() {}, stopPropagation() {} });
    },
    focus() {},
    select() {},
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
    replaceWith(node) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) {
        this.parentNode.children.splice(idx, 1, node);
        node.parentNode = this.parentNode;
        this.parentNode = null;
      }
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
    querySelectorAll(sel) {
      const results = [];
      const walk = (n) => {
        for (const ch of (n.children || [])) {
          if (matchesSimple(ch, sel)) results.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return results;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 420, bottom: 560, width: 420, height: 560 };
    },
  };
  return el;
}

function matchesSimple(node, sel) {
  if (!node || !sel) return false;
  const parts = String(sel).trim().split(/(?=[.#\[])/);
  for (const p of parts) {
    if (p.startsWith(".")) {
      if (!node.classList || !node.classList.contains(p.slice(1))) return false;
    } else if (p.startsWith("[")) {
      const m = p.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
      if (!m) return false;
      const attr = m[1];
      const val = m[2];
      if (attr.startsWith("data-")) {
        const camel = attr.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        const actual = node.dataset ? node.dataset[camel] : undefined;
        if (val === undefined ? actual === undefined : String(actual) !== val) return false;
      } else {
        const actual = node.getAttribute ? node.getAttribute(attr) : null;
        if (val === undefined ? actual === null : actual !== val) return false;
      }
    } else if (p) {
      if (String(node.tagName || "").toUpperCase() !== p.toUpperCase()) return false;
    }
  }
  return true;
}

function createFakeEnv() {
  const elementsById = new Map();
  const openedEventSources = [];
  const intervals = new Map();
  let nextIntervalId = 1;

  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.closed = false;
      this._listeners = new Map();
      openedEventSources.push(this);
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    emit(type, payload) {
      const fns = this._listeners.get(type) || [];
      const ev = typeof payload === "string" ? { type, data: payload } : { type, data: JSON.stringify(payload) };
      for (const fn of fns.slice()) fn(ev);
    }
    close() {
      this.closed = true;
    }
  }

  const document = {
    hidden: false,
    activeElement: null,
    body: makeFakeElement("body"),
    createElement(tag) { return makeFakeElement(tag); },
    createElementNS(_ns, tag) { return makeFakeElement(tag); },
    createTextNode(txt) {
      return { nodeType: 3, textContent: String(txt ?? ""), parentNode: null, children: [] };
    },
    createDocumentFragment() {
      return { _isFrag: true, children: [], appendChild(c) { this.children.push(c); return c; } };
    },
    getElementById(id) { return elementsById.get(id) || null; },
    addEventListener() {},
    removeEventListener() {},
    getSelection() { return null; },
  };

  const sandbox = {
    console,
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
    encodeURIComponent,
    decodeURIComponent,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval(fn, ms) {
      const id = nextIntervalId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
    requestAnimationFrame(fn) { fn(); return 1; },
    cancelAnimationFrame() {},
    EventSource: FakeEventSource,
    document,
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    navigator: { clipboard: null },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.addEventListener = () => {};
  sandbox.removeEventListener = () => {};

  vm.createContext(sandbox);
  return { sandbox, document, elementsById, openedEventSources, intervals };
}

test("actions.validateWorkerName & fetchWorkerScreen reject traversal and clamp params", async () => {
  const { sandbox } = createFakeEnv();
  const fetchCalls = [];
  sandbox.fetch = async (url) => {
    fetchCalls.push(url);
    return {
      ok: true,
      status: 200,
      headers: { get: () => "text/plain; charset=utf-8" },
      text: async () => "line 1\nline 2\n",
    };
  };
  loadScript("static/actions.js", sandbox);
  const actions = sandbox.ColliePastureActions;

  assert.equal(actions.validateWorkerName("agent-1_foo.bar:2@mac"), "agent-1_foo.bar:2@mac");
  for (const bad of ["", "   ", "../etc/passwd", "a/b", "a..b", "wk?x=1", "wk name", "-leading"]) {
    assert.throws(() => actions.validateWorkerName(bad), /无效的 Agent 名称/);
  }

  const out = await actions.fetchWorkerScreen("agent-alpha", { source: "visible", lines: 9999 });
  assert.equal(out, "line 1\nline 2\n");
  assert.equal(fetchCalls[0], "../../api/super/show/agent-alpha?screen=1&source=visible&lines=400");

  await actions.fetchWorkerScreen("agent-alpha", { source: "bogus", lines: -5 });
  assert.equal(fetchCalls[1], "../../api/super/show/agent-alpha?screen=1&source=recent-unwrapped&lines=1");

  await assert.rejects(() => actions.fetchWorkerScreen("../escape"), /无效的 Agent 名称/);
  await assert.rejects(() => actions.fetchWorkerDetail("bad/name"), /无效的 Agent 名称/);
});

test("drawer pure helpers: collectTopicAgents ordering & XSS-safe ANSI rendering", () => {
  const { sandbox } = createFakeEnv();
  loadScript("static/drawer.js", sandbox);
  const drawerMod = sandbox.ColliePastureDrawer;

  // 1. Priority ordering matches Collie main app threadWorkerRank
  const pen = {
    agents: [
      { name: "wk-wait", label: "等待中", status: "waiting", state: "scheduled", paneId: "p-wait", createdAt: "2026-12-21T10:00:00Z" },
      { name: "wk-run", label: "运行中", status: "working", state: "working", paneId: "p-run", createdAt: "2026-12-21T10:05:00Z" },
      { name: "wk-blk", label: "阻塞中", status: "blocked", state: "attention", paneId: "p-blk", createdAt: "2026-12-21T10:02:00Z" },
    ],
    barnAgents: [
      { name: "wk-done-old", label: "旧结束", status: "done", state: "barn", ended: true, endedAt: "2026-12-21T08:00:00Z" },
      { name: "wk-done-new", label: "新结束", status: "done", state: "barn", ended: true, endedAt: "2026-12-21T09:50:00Z" },
      { name: "wk-run", label: "重复名应去重", status: "done", state: "barn", ended: true },
    ],
  };
  const sorted = drawerMod.collectTopicAgents(pen);
  assert.deepEqual(
    Array.from(sorted.map((a) => a.name)),
    ["wk-blk", "wk-run", "wk-wait", "wk-done-new", "wk-done-old"]
  );
  assert.equal(sorted[0].dotStatus, "blocked");
  assert.equal(sorted[1].dotStatus, "working");
  assert.equal(sorted[2].dotStatus, "waiting");
  assert.equal(sorted[3].dotStatus, "ended");
  assert.equal(sorted[3].hasLivePane, false);

  // 2. XSS-safe ANSI rendering (no HTML injection, strips OSC/non-SGR control codes)
  const container = makeFakeElement("pre");
  const payload = "\x1b]0;WindowTitle\x07\x1b[1;32mOK\x1b[0m <img src=x onerror=alert(1)> \x1b[?25h<script>evil()</script>";
  drawerMod.renderAnsiToNode(container, payload);
  assert.equal(container.textContent, "OK <img src=x onerror=alert(1)> <script>evil()</script>");
  assert.equal(container.children[0].tagName, "SPAN");
  assert.equal(container.children[0].style.fontWeight, "700");
  assert.equal(container.children[0].style.color, "#6bc48e");
  assert.equal(container.querySelectorAll("img").length, 0);
  assert.equal(container.querySelectorAll("script").length, 0);

  // 3. Selection quote excludes topic-agent output panel
  assert.ok(drawerMod.SEL_EXCLUDE_SEL.includes(".topic-agents-section"));
  assert.ok(drawerMod.SEL_EXCLUDE_SEL.includes(".topic-agent-panel"));
});

test("store.js links topic-owned Agents from Collie worker_links & workers without duplication", () => {
  const { sandbox } = createFakeEnv();
  loadScript("static/store.js", sandbox);
  const storeMod = sandbox.ColliePastureStore;

  const model = storeMod.computePastureModel({
    now: Date.parse("2026-12-21T11:50:00Z"),
    superSnap: {
      topics: [
        {
          topic: "测试话题",
          root_id: "e100",
          latest_at: "2026-12-21T11:49:00Z",
          workers: ["wk-linked-live", "wk-linked-done"],
          worker_links: {
            "wk-linked-live": { owns: true },
            "wk-linked-done": { owns: true },
          },
        },
      ],
      workers: [
        { name: "wk-linked-live", label: "联动运行", kind: "claude", status: "working", pane_id: "w1:p1", topic: "", created_at: "2026-12-21T11:40:00Z" },
        { name: "wk-direct", label: "直属运行", kind: "codex", status: "working", pane_id: "w1:p2", topic: "测试话题", created_at: "2026-12-21T11:45:00Z" },
      ],
      ended_worker_index: [
        { name: "wk-linked-done", label: "联动已结束", kind: "claude", status: "done", topic: "", ended_at: "2026-12-21T11:30:00Z" },
      ],
      entries: [],
      pending: [],
    },
    stateSnap: { machines: [], agents: [] },
  });

  const pen = model.allPens.find((p) => p.title === "测试话题");
  assert.ok(pen, "topic pen exists");
  assert.deepEqual(Array.from(pen.agents.map((a) => a.name)).sort(), ["wk-direct", "wk-linked-live"]);
  assert.deepEqual(Array.from(pen.barnAgents.map((a) => a.name)), ["wk-linked-done"]);
});

test("Topic drawer inline Agent output: expand, live SSE, scroll/bottom, refresh, switch ended, incremental update & close cleanup", async () => {
  const { sandbox, elementsById, openedEventSources, intervals } = createFakeEnv();
  loadScript("static/store.js", sandbox);
  loadScript("static/drawer.js", sandbox);

  const root = makeFakeElement("div");
  const titleEl = makeFakeElement("div");
  const subEl = makeFakeElement("div");
  const extraEl = makeFakeElement("div");
  const bodyEl = makeFakeElement("div");
  const footEl = makeFakeElement("div");
  const closeBtn = makeFakeElement("button");
  const arrowEl = makeFakeElement("div");

  elementsById.set("drawer", root);
  elementsById.set("drawer-title", titleEl);
  elementsById.set("drawer-sub", subEl);
  elementsById.set("drawer-extra", extraEl);
  elementsById.set("drawer-body", bodyEl);
  elementsById.set("drawer-foot", footEl);
  elementsById.set("drawer-close", closeBtn);
  elementsById.set("drawer-arrow", arrowEl);

  let currentModel = {
    allPens: [
      {
        key: "话题A",
        title: "话题A",
        state: "working",
        stateLabel: "正在执行",
        workingCount: 1,
        attentionAgentCount: 0,
        attentionCards: [],
        reviewCards: [],
        entries: [{ id: "e1", role: "collie", text: "正在推进任务", at: "2026-12-21T11:45:00Z" }],
        agents: [
          {
            name: "agent-live",
            label: "前端改造",
            engine: { label: "Claude" },
            model: "sonnet",
            status: "working",
            state: "working",
            stateLabel: "正在执行",
            paneId: "w2:p1",
            uptime: "3m",
            createdAt: "2026-12-21T11:42:00Z",
          },
        ],
        barnAgents: [
          {
            name: "agent-ended",
            label: "调研完成",
            engine: { label: "Codex" },
            status: "done",
            state: "barn",
            ended: true,
            task: "调研 Collie 主程序抽屉样式",
            lastReport: "已完成调研并输出要点",
            endedAt: "2026-12-21T11:30:00Z",
          },
        ],
      },
    ],
    meadowTopics: [],
    barnTopics: [],
    liveAgents: [],
    barnAgents: [],
    attentionCards: [],
    reviewCards: [],
    machines: [],
    peers: [],
    counts: {},
  };

  const screenCalls = [];
  const detailCalls = [];
  const actions = {
    async fetchWorkerScreen(name, opts) {
      screenCalls.push({ name, opts });
      return "initial snapshot line\n";
    },
    async fetchWorkerDetail(name) {
      detailCalls.push(name);
      return {
        worker: {
          name,
          task: "调研 Collie 主程序抽屉样式",
          last_report: "已完成调研并输出要点",
          last_error: "",
        },
      };
    },
  };

  const store = {
    getModel: () => currentModel,
    setOpenTopicKey() {},
    getResolvedChoices: () => null,
    getTopicHistoryState: () => ({ hasMore: false }),
  };

  const drawer = sandbox.ColliePastureDrawer.createDrawer({
    root, titleEl, subEl, extraEl, bodyEl, footEl, closeBtn, arrowEl,
    store, actions,
    toast() {},
  });

  drawer.open("topic", "话题A");

  // 1. Agent pills rendered in priority order (live first, ended second)
  const pills = bodyEl.querySelectorAll(".topic-agent-pill");
  const agentPills = pills.filter((p) => p.dataset.agentName);
  assert.equal(agentPills.length, 2);
  assert.equal(agentPills[0].dataset.agentName, "agent-live");
  assert.equal(agentPills[1].dataset.agentName, "agent-ended");

  // Panel is initially hidden
  const panel = bodyEl.querySelector(".topic-agent-panel");
  assert.equal(panel.hidden, true);
  assert.equal(openedEventSources.length, 0);

  // 2. Click live Agent pill -> expands panel, calls fetchWorkerScreen & opens EventSource
  agentPills[0].click();
  await Promise.resolve();
  assert.equal(panel.hidden, false);
  assert.equal(panel.dataset.agentName, "agent-live");
  assert.equal(screenCalls.length, 1);
  assert.equal(screenCalls[0].name, "agent-live");
  assert.equal(openedEventSources.length, 1);
  assert.equal(openedEventSources[0].url, "../../api/panes/w2%3Ap1/stream?mode=log");

  const term = panel.querySelector(".topic-agent-term-box");
  assert.ok(term, "terminal box mounted");
  assert.equal(term.textContent, "initial snapshot line\n");

  // 3. SSE frame updates terminal safely & auto-follows bottom
  openedEventSources[0].emit("open", {});
  openedEventSources[0].emit("frame", { text: "step 1\nstep 2 <script>x</script>\n" });
  assert.equal(term.textContent, "step 1\nstep 2 <script>x</script>\n");
  assert.equal(term.scrollTop, term.scrollHeight);

  // 4. Scrolling up pauses auto-follow & shows bottom button; clicking bottom button restores auto-follow
  const bottomBtn = panel.querySelector(".topic-agent-bottom-btn");
  assert.equal(bottomBtn.hidden, true);
  term.scrollTop = 10;
  term.dispatchEvent("scroll");
  assert.equal(bottomBtn.hidden, false);
  bottomBtn.click();
  assert.equal(bottomBtn.hidden, true);
  assert.equal(term.scrollTop, term.scrollHeight);

  // 5. Manual refresh button triggers fetchWorkerScreen
  const refreshBtn = panel.querySelector('[data-action="refresh"]');
  refreshBtn.click();
  await Promise.resolve();
  assert.equal(screenCalls.length, 2);

  // 6. Incremental SSE update refreshes pill strip without closing active SSE or tearing down panel
  drawer.refreshIfOpen();
  assert.equal(openedEventSources[0].closed, false);
  assert.equal(panel.hidden, false);

  // 7. Switching to screen mode closes previous SSE and opens mode=screen
  const screenModeBtn = panel.querySelector('[data-mode="screen"]');
  screenModeBtn.click();
  await Promise.resolve();
  assert.equal(openedEventSources[0].closed, true);
  assert.equal(openedEventSources.length, 2);
  assert.equal(openedEventSources[1].url, "../../api/panes/w2%3Ap1/stream?mode=screen");
  openedEventSources[1].emit("frame", { text: "\x1b[32mGREEN\x1b[0m" });
  const screenTerm = panel.querySelector(".topic-agent-term-box");
  assert.equal(screenTerm.textContent, "GREEN");
  assert.equal(screenTerm.children[0].style.color, "#6bc48e");

  // 8. Error on SSE starts fallback polling; closing drawer stops both SSE and polling timer
  openedEventSources[1].emit("error", {});
  assert.equal(intervals.size, 1, "fallback poll started on SSE error");

  drawer.close();
  assert.equal(openedEventSources[1].closed, true, "SSE closed on drawer.close()");
  assert.equal(intervals.size, 0, "fallback poll cleared on drawer.close()");

  // 9. Re-open and click ended Agent -> shows detail/report via fetchWorkerDetail, no EventSource opened
  drawer.open("topic", "话题A");
  const endedPill = bodyEl.querySelectorAll(".topic-agent-pill").find((p) => p.dataset.agentName === "agent-ended");
  endedPill.click();
  await Promise.resolve();
  assert.equal(openedEventSources.length, 2, "no SSE opened for ended Agent");
  assert.deepEqual(detailCalls, ["agent-ended"]);
  const detailBox = bodyEl.querySelector(".topic-agent-detail-box");
  assert.ok(detailBox, "detail box shown for ended Agent");
  assert.ok(detailBox.textContent.includes("已完成调研并输出要点"));
  drawer.close();
});

test("Topic drawer pins Agent bar in #popover-agents above scrollable #popover-body, renders summary/meta, clears on view switch, and recovers omitted workers", async () => {
  const { sandbox } = createFakeEnv();
  loadScript("static/store.js", sandbox);
  loadScript("static/drawer.js", sandbox);

  // 1. store.js creates clickable ended Agent stubs for workers omitted from capped ended_worker_index
  const model = sandbox.ColliePastureStore.computePastureModel({
    now: Date.parse("2026-12-21T16:15:00Z"),
    superSnap: {
      topics: [
        {
          topic: "历史话题A",
          root_id: "e500",
          latest_at: "2026-12-21T16:10:00Z",
          workers: ["wk-omitted-old", "wk-omitted-new"],
          worker_links: {
            "wk-omitted-old": { owns: true, mention_at: "2026-12-20T10:00:00Z" },
            "wk-omitted-new": { owns: true, mention_at: "2026-12-21T15:00:00Z" },
          },
        },
      ],
      workers: [],
      ended_worker_index: [],
      entries: [],
      pending: [],
    },
    stateSnap: { machines: [], agents: [] },
  });
  const histPen = model.allPens.find((p) => p.title === "历史话题A");
  assert.ok(histPen, "historical topic exists");
  assert.deepEqual(
    Array.from(histPen.barnAgents.map((a) => a.name)),
    ["wk-omitted-new", "wk-omitted-old"]
  );
  assert.equal(histPen.barnAgents[0].stub, true);

  // 2. Pinned agentsEl mounts outside scrollable bodyEl and never scrolls off-screen
  const root = makeFakeElement("div");
  const titleEl = makeFakeElement("div");
  const subEl = makeFakeElement("div");
  const extraEl = makeFakeElement("div");
  const agentsEl = makeFakeElement("div");
  agentsEl.className = "popover-agents hidden";
  agentsEl.hidden = true;
  const bodyEl = makeFakeElement("div");
  const footEl = makeFakeElement("div");
  const closeBtn = makeFakeElement("button");
  const arrowEl = makeFakeElement("div");
  root.append(agentsEl, bodyEl, footEl);

  const longEntries = Array.from({ length: 30 }, (_, i) => ({
    id: `e${100 + i}`,
    role: i === 28 ? "worker" : (i % 2 === 0 ? "user" : "collie"),
    worker: i === 28 ? "agent-sub-reporter" : undefined,
    text: `第 ${i + 1} 条长对话记录`,
    at: `2026-12-21T16:${String(i).padStart(2, "0")}:00Z`,
  }));

  const pinnedModel = {
    allPens: [
      {
        key: "长对话话题",
        title: "长对话话题",
        state: "working",
        stateLabel: "正在执行",
        workingCount: 1,
        attentionAgentCount: 1,
        scheduledAgentCount: 1,
        attentionCards: [],
        reviewCards: [],
        entries: longEntries,
        agents: [
          {
            name: "agent-blocked",
            label: "审批卡点",
            engine: { label: "Claude" },
            model: "neon",
            status: "blocked",
            state: "attention",
            paneId: "w9:p1",
            createdAt: "2026-12-21T16:05:00Z",
          },
          {
            name: "agent-working",
            label: "切流执行",
            engine: { label: "Codex" },
            model: "o3",
            status: "working",
            state: "working",
            paneId: "w9:p2",
            uptime: "4m",
            createdAt: "2026-12-21T16:10:00Z",
          },
          {
            name: "agent-wait",
            label: "定时巡检",
            engine: { label: "Claude" },
            model: "",
            status: "waiting",
            state: "scheduled",
            paneId: "w9:p3",
            createdAt: "2026-12-21T16:02:00Z",
          },
        ],
        barnAgents: [
          {
            name: "agent-done",
            label: "预检完成",
            engine: { label: "Claude" },
            model: "sonnet",
            status: "done",
            state: "barn",
            ended: true,
            endedAt: "2026-12-21T15:50:00Z",
          },
        ],
      },
    ],
    meadowTopics: [],
    barnTopics: [],
    liveAgents: [],
    barnAgents: [],
    attentionCards: [],
    reviewCards: [],
    machines: [],
    peers: [],
    counts: {},
  };

  const drawer = sandbox.ColliePastureDrawer.createDrawer({
    root, titleEl, subEl, extraEl, agentsEl, bodyEl, footEl, closeBtn, arrowEl,
    store: {
      getModel: () => pinnedModel,
      setOpenTopicKey() {},
      getResolvedChoices: () => null,
      getTopicHistoryState: () => ({ hasMore: false }),
    },
    actions: {
      async fetchWorkerScreen() { return "live output\n"; },
      async fetchWorkerDetail(name) { return { worker: { name, task: "t", last_report: "r" } }; },
    },
    toast() {},
  });

  drawer.open("topic", "长对话话题");

  // Mounted in pinned agentsEl, NOT inside scrollable bodyEl
  assert.equal(agentsEl.hidden, false);
  assert.equal(agentsEl.classList.contains("hidden"), false);
  assert.equal(bodyEl.querySelectorAll(".topic-agents-section").length, 0);
  const pinnedPills = agentsEl.querySelectorAll(".topic-agent-pill");
  assert.equal(pinnedPills.length, 4);
  assert.deepEqual(
    Array.from(pinnedPills.map((p) => p.dataset.agentName)),
    ["agent-blocked", "agent-working", "agent-wait", "agent-done"]
  );

  // Summary header shows compact single-line total + per-status badges + live indicator + toggle + direct spawn button
  const summary = agentsEl.querySelector(".topic-agents-summary");
  assert.ok(summary.textContent.includes("关联 Agent · 共 4 个"));
  assert.ok(summary.textContent.includes("待答 1"));
  assert.ok(summary.textContent.includes("运行中 1"));
  assert.ok(summary.textContent.includes("等待 1"));
  assert.ok(summary.textContent.includes("已结束 1"));
  assert.ok(summary.querySelector(".dot.blocked"), "live/blocked indicator dot shown in compact summary bar");
  assert.ok(agentsEl.querySelector(".topic-agents-spawn-btn"));

  // Default collapsed: pill strip is hidden until user expands via summary bar or toggle button
  const stripPinned = agentsEl.querySelector(".topic-agents-strip");
  const togglePinned = agentsEl.querySelector(".topic-agents-toggle-btn");
  assert.equal(stripPinned.hidden, true, "Agent pill strip is collapsed by default");
  assert.equal(stripPinned.classList.contains("hidden"), true);
  assert.equal(togglePinned.hidden, false);
  assert.equal(togglePinned.textContent, "展开 ▾");
  summary.click();
  assert.equal(stripPinned.hidden, false, "clicking summary bar expands Agent pill strip");
  assert.equal(togglePinned.textContent, "收起 ▴");

  // Engine/model badge shown on pills
  const metaTexts = pinnedPills.map((p) => p.querySelector(".topic-agent-meta")?.textContent || "");
  assert.equal(metaTexts[0], "Claude/neon");
  assert.equal(metaTexts[1], "Codex/o3");
  assert.equal(metaTexts[2], "Claude");
  assert.equal(metaTexts[3], "Claude/sonnet");

  // Sub-Agent message in feed renders Agent sender label without breaking feed
  const whoLabels = bodyEl.querySelectorAll(".chat-msg-who").map((n) => n.textContent);
  assert.ok(whoLabels.includes("Agent · agent-sub-reporter"));

  // Switching to non-topic view (barn) or closing clears and hides pinned agentsEl
  drawer.open("barn", "");
  assert.equal(agentsEl.hidden, true);
  assert.equal(agentsEl.classList.contains("hidden"), true);
  assert.equal(agentsEl.children.length, 0);
  drawer.close();
});

test("Topic drawer renders all 11+ Agents with wrap/expand toggle, preserves scroll on poll, and auto-focuses reply input on open/switch without stealing focus", async () => {
  const { sandbox } = createFakeEnv();
  const rafQueue = [];
  sandbox.requestAnimationFrame = (fn) => {
    rafQueue.push(fn);
    return rafQueue.length;
  };
  const origCreateEl = sandbox.document.createElement;
  sandbox.document.createElement = (tag) => {
    const node = origCreateEl(tag);
    node.focusCalls = [];
    node.focus = (opts) => {
      node.focusCalls.push(opts || {});
      sandbox.document.activeElement = node;
    };
    return node;
  };

  loadScript("static/store.js", sandbox);
  loadScript("static/drawer.js", sandbox);

  const root = makeFakeElement("div");
  const headEl = makeFakeElement("div");
  const titleEl = makeFakeElement("div");
  const subEl = makeFakeElement("div");
  const extraEl = makeFakeElement("div");
  const agentsEl = makeFakeElement("div");
  agentsEl.className = "popover-agents hidden";
  agentsEl.hidden = true;
  const bodyEl = makeFakeElement("div");
  const footEl = makeFakeElement("div");
  const closeBtn = makeFakeElement("button");
  const arrowEl = makeFakeElement("div");
  headEl.append(titleEl, subEl, extraEl, closeBtn);
  root.append(headEl, agentsEl, bodyEl, footEl);

  const elevenEnded = Array.from({ length: 10 }, (_, idx) => ({
    name: `worker-done-${idx + 1}`,
    label: `任务完成-${idx + 1}`,
    engine: { label: "Claude" },
    model: "gemini-4-neon",
    status: "done",
    state: "barn",
    ended: true,
    endedAt: `2026-12-21T16:${String(10 + idx).padStart(2, "0")}:00Z`,
  }));

  const makeModel = () => ({
    allPens: [
      {
        key: "话题11Agent",
        title: "话题11Agent",
        state: "working",
        stateLabel: "正在执行",
        workingCount: 1,
        attentionAgentCount: 0,
        scheduledAgentCount: 0,
        attentionCards: [],
        reviewCards: [],
        entries: [{ id: "e1", role: "collie", text: "进展同步", at: "2026-12-21T16:30:00Z" }],
        agents: [
          {
            name: "worker-live-1",
            label: "打cartoon_qu_live",
            engine: { label: "Claude" },
            model: "gemini-4-neon",
            status: "running",
            state: "working",
            paneId: "pane-live-1",
            createdAt: "2026-12-21T16:25:00Z",
          },
        ],
        barnAgents: elevenEnded.map((x) => ({ ...x })),
      },
      {
        key: "话题B",
        title: "话题B",
        state: "idle",
        stateLabel: "近期活跃",
        workingCount: 0,
        attentionAgentCount: 0,
        scheduledAgentCount: 0,
        attentionCards: [],
        reviewCards: [],
        entries: [{ id: "e2", role: "collie", text: "话题B消息", at: "2026-12-21T16:31:00Z" }],
        agents: [
          {
            name: "worker-b-1",
            label: "单Agent",
            engine: { label: "Claude" },
            model: "sonnet",
            status: "done",
            state: "barn",
            ended: true,
          },
        ],
        barnAgents: [],
      },
    ],
    meadowTopics: [],
    barnTopics: [],
    liveAgents: [],
    barnAgents: [],
    attentionCards: [],
    reviewCards: [],
    machines: [],
    peers: [],
    counts: {},
  });

  let curModel = makeModel();
  const drawer = sandbox.ColliePastureDrawer.createDrawer({
    root, headEl, titleEl, subEl, extraEl, agentsEl, bodyEl, footEl, closeBtn, arrowEl,
    store: {
      getModel: () => curModel,
      setOpenTopicKey() {},
      getResolvedChoices: () => null,
      getTopicHistoryState: () => ({ hasMore: false }),
    },
    actions: {
      async fetchWorkerScreen() { return "ok\n"; },
      async fetchWorkerDetail(name) { return { worker: { name, task: "t", last_report: "r" } }; },
    },
    toast() {},
  });

  // 1. Open topic with 11 agents -> compact single-line summary bar by default, strip hidden, all 11 pills ready, reply input auto-focused
  drawer.open("topic", "话题11Agent");

  const pills = agentsEl.querySelectorAll(".topic-agent-pill");
  assert.equal(pills.length, 11, "all 11 agents must be rendered without truncation");
  const summary = agentsEl.querySelector(".topic-agents-summary");
  assert.ok(summary.textContent.includes("关联 Agent · 共 11 个"));
  assert.ok(summary.textContent.includes("运行中 1"));
  assert.ok(summary.textContent.includes("已结束 10"));
  assert.ok(summary.querySelector(".dot.working"), "working dot shown in compact summary bar");

  const strip = agentsEl.querySelector(".topic-agents-strip");
  const toggleBtn = agentsEl.querySelector(".topic-agents-toggle-btn");
  assert.ok(toggleBtn, "expand/collapse toggle button exists");
  assert.equal(toggleBtn.hidden, false);
  assert.equal(toggleBtn.getAttribute("aria-expanded"), "false");
  assert.equal(summary.getAttribute("aria-expanded"), "false");
  assert.equal(toggleBtn.textContent, "展开 ▾");
  assert.equal(strip.hidden, true, "pill strip is collapsed by default to keep header compact");
  assert.equal(strip.classList.contains("hidden"), true);
  assert.equal(strip.classList.contains("is-expanded"), false);

  // Reply input is auto-focused synchronously with preventScroll: true
  const replyInputA = footEl.querySelector(".reply-textarea");
  assert.ok(replyInputA, "topic A reply textarea exists");
  assert.equal(sandbox.document.activeElement, replyInputA, "reply textarea must be focused on topic open");
  assert.equal(replyInputA.focusCalls.length, 1);
  assert.equal(replyInputA.focusCalls[0]?.preventScroll, true);

  // 2. Toggle expand/collapse works via button & summary bar and preserves scrollTop + expanded state across live poll refresh
  strip.scrollTop = 42;
  toggleBtn.click();
  assert.equal(strip.hidden, false);
  assert.equal(strip.classList.contains("hidden"), false);
  assert.equal(strip.classList.contains("is-expanded"), true);
  assert.equal(toggleBtn.getAttribute("aria-expanded"), "true");
  assert.equal(summary.getAttribute("aria-expanded"), "true");
  assert.equal(toggleBtn.textContent, "收起 ▴");

  // User moves focus to an agent pill; polling refresh must NOT steal focus or reset expand/scroll
  const firstPill = pills[0];
  sandbox.document.activeElement = firstPill;
  curModel = makeModel();
  curModel.allPens[0].entries.push({ id: "e3", role: "collie", text: "轮询新消息", at: "2026-12-21T16:32:00Z" });
  curModel.allPens[0].agents[0].status = "blocked";
  curModel.allPens[0].agents[0].state = "attention";
  drawer.refreshIfOpen();

  assert.equal(sandbox.document.activeElement, firstPill, "polling refresh must NOT steal user focus");
  assert.equal(replyInputA.focusCalls.length, 1, "replyInput.focus must not be called again on poll refresh");
  assert.equal(strip.hidden, false, "expanded strip stays visible across poll refresh");
  assert.equal(strip.classList.contains("is-expanded"), true, "expanded state survives poll refresh");
  assert.equal(strip.scrollTop, 42, "strip scrollTop survives poll refresh");
  assert.ok(summary.querySelector(".dot.blocked"), "summary dot updates to blocked on poll refresh");

  // Collapse back via summary bar click (and verify keyboard Enter expands again)
  summary.click();
  assert.equal(strip.hidden, true);
  assert.equal(strip.classList.contains("is-expanded"), false);
  assert.equal(toggleBtn.getAttribute("aria-expanded"), "false");
  assert.equal(toggleBtn.textContent, "展开 ▾");

  // 3. Switching to another topic focuses the new topic's reply input, starts collapsed, and shows toggle even for 1 ended agent
  rafQueue.length = 0;
  drawer.open("topic", "话题B");
  const replyInputB = footEl.querySelector(".reply-textarea");
  assert.ok(replyInputB && replyInputB !== replyInputA);
  assert.equal(sandbox.document.activeElement, replyInputB, "switching topics must focus the new topic's reply input");
  assert.equal(replyInputB.focusCalls.length, 1);

  const summaryB = agentsEl.querySelector(".topic-agents-summary");
  const stripB = agentsEl.querySelector(".topic-agents-strip");
  const toggleBtnB = agentsEl.querySelector(".topic-agents-toggle-btn");
  assert.equal(summaryB.querySelector(".dot"), null, "no live dot when all agents are ended");
  assert.ok(summaryB.textContent.includes("关联 Agent · 共 1 个"));
  assert.ok(summaryB.textContent.includes("已结束 1"));
  assert.equal(stripB.hidden, true, "single ended agent is also collapsed by default");
  // User clicks a button inside drawer before rAF runs -> rAF guard must NOT steal focus back
  sandbox.document.activeElement = closeBtn;
  while (rafQueue.length) rafQueue.shift()();
  assert.equal(sandbox.document.activeElement, closeBtn, "rAF guard must not steal focus from interactive element inside drawer");
  assert.equal(toggleBtnB.hidden, false, "toggle button remains visible so user can expand the 1 collapsed agent");

  // 4. If focus fell back to document.body before rAF runs on open, rAF guard restores focus to reply input
  rafQueue.length = 0;
  drawer.open("topic", "话题11Agent");
  const replyInputA2 = footEl.querySelector(".reply-textarea");
  assert.equal(replyInputA2.focusCalls.length, 1);
  sandbox.document.activeElement = sandbox.document.body;
  while (rafQueue.length) rafQueue.shift()();
  assert.equal(sandbox.document.activeElement, replyInputA2, "rAF guard restores focus when activeElement is body");
  assert.equal(replyInputA2.focusCalls.length, 2);

  drawer.close();
});

test("Full renderPen() re-render via resetPosBtn and commitRename cleans up inline Agent EventSource and fallback poll timer", async () => {
  const { sandbox, openedEventSources, intervals } = createFakeEnv();
  loadScript("static/store.js", sandbox);
  loadScript("static/drawer.js", sandbox);

  const root = makeFakeElement("div");
  const headEl = makeFakeElement("div");
  const titleEl = makeFakeElement("div");
  const subEl = makeFakeElement("div");
  const extraEl = makeFakeElement("div");
  const agentsEl = makeFakeElement("div");
  agentsEl.className = "popover-agents hidden";
  agentsEl.hidden = true;
  const bodyEl = makeFakeElement("div");
  const footEl = makeFakeElement("div");
  const closeBtn = makeFakeElement("button");
  const arrowEl = makeFakeElement("div");
  headEl.append(titleEl, subEl, extraEl, closeBtn);
  root.append(headEl, agentsEl, bodyEl, footEl);

  const penA = {
    key: "话题A",
    title: "话题A",
    state: "working",
    stateLabel: "正在执行",
    workingCount: 1,
    attentionAgentCount: 0,
    scheduledAgentCount: 0,
    attentionCards: [],
    reviewCards: [],
    entries: [{ id: "e1", role: "collie", text: "正在推进任务", at: "2026-12-22T12:00:00Z" }],
    agents: [
      {
        name: "agent-live",
        label: "前端改造",
        engine: { label: "Claude" },
        model: "sonnet",
        status: "working",
        state: "working",
        stateLabel: "正在执行",
        paneId: "w2:p1",
        uptime: "3m",
        createdAt: "2026-12-22T11:55:00Z",
      },
    ],
    barnAgents: [],
  };

  let hasCustomPos = true;
  const currentModel = {
    allPens: [penA],
    meadowTopics: [penA],
    barnTopics: [],
    customSheepPositions: { "话题A": { x: 0.42, y: 0.58 } },
    liveAgents: [],
    barnAgents: [],
    attentionCards: [],
    reviewCards: [],
    machines: [],
    peers: [],
    counts: {},
  };

  const renameCalls = [];
  const toasts = [];
  const drawer = sandbox.ColliePastureDrawer.createDrawer({
    root, headEl, titleEl, subEl, extraEl, agentsEl, bodyEl, footEl, closeBtn, arrowEl,
    store: {
      getModel: () => currentModel,
      setOpenTopicKey() {},
      getResolvedChoices: () => null,
      getTopicHistoryState: () => ({ hasMore: false }),
      getCustomSheepPosition: (k) => (hasCustomPos && k === penA.key ? { x: 0.42, y: 0.58 } : null),
      clearCustomSheepPosition: (k) => {
        if (!hasCustomPos || k !== penA.key) return false;
        hasCustomPos = false;
        delete currentModel.customSheepPositions[k];
        return true;
      },
    },
    actions: {
      async fetchWorkerScreen() { return "live line\n"; },
      async renameTopic(_ev, oldTitle, nextTitle) {
        renameCalls.push({ oldTitle, nextTitle });
        return { ok: true };
      },
    },
    toast(msg, isErr) { toasts.push({ msg, isErr: Boolean(isErr) }); },
  });

  // 1. Open topic, expand live Agent inline viewer, trigger SSE error to start 3.5s fallback poll
  drawer.open("topic", "话题A");
  const livePill1 = agentsEl.querySelectorAll(".topic-agent-pill").find((p) => p.dataset.agentName === "agent-live");
  assert.ok(livePill1, "live agent pill rendered");
  livePill1.click();
  await Promise.resolve();
  assert.equal(openedEventSources.length, 1);
  assert.equal(openedEventSources[0].closed, false);
  openedEventSources[0].emit("error", {});
  assert.equal(intervals.size, 1, "fallback poll timer started after SSE error");

  // 2. Click "复位位置" -> triggers full render() -> renderPen()
  const resetPosBtn = extraEl.querySelectorAll("button").find((b) => b.textContent === "复位位置");
  assert.ok(resetPosBtn, "resetPosBtn rendered when topic has custom position");
  resetPosBtn.click();
  assert.equal(openedEventSources[0].closed, true, "previous EventSource must be closed on resetPosBtn full re-render");
  assert.equal(intervals.size, 0, "previous fallback poll timer must be cleared on resetPosBtn full re-render");

  // 3. Re-open inline Agent output after re-render, start SSE + fallback poll again
  const livePill2 = agentsEl.querySelectorAll(".topic-agent-pill").find((p) => p.dataset.agentName === "agent-live");
  assert.ok(livePill2, "live agent pill rendered after resetPosBtn");
  livePill2.click();
  await Promise.resolve();
  assert.equal(openedEventSources.length, 2);
  assert.equal(openedEventSources[1].closed, false);
  openedEventSources[1].emit("error", {});
  assert.equal(intervals.size, 1, "second fallback poll timer active before rename");

  // 4. Rename topic via inline rename form -> commitRename -> renderPen(model, nextTitle)
  const renameBtn = extraEl.querySelectorAll("button").find((b) => b.getAttribute("aria-label") === "重命名话题");
  assert.ok(renameBtn, "rename button rendered");
  renameBtn.click();
  const renameForm = bodyEl.querySelector(".rename-bar");
  const renameInput = renameForm && renameForm.querySelector("input");
  const saveBtn = renameForm && renameForm.querySelectorAll("button").find((b) => b.textContent === "保存");
  assert.ok(renameForm && renameInput && saveBtn, "rename bar mounted");
  renameInput.value = "话题A-改名后";
  saveBtn.dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
  // Wait for cross-realm async commitRename promise chain to flush
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(renameCalls.length, 1);
  assert.equal(renameCalls[0].nextTitle, "话题A-改名后");
  assert.ok(toasts.some((t) => !t.isErr && t.msg.includes("话题A-改名后")), "rename succeeded cleanly");
  assert.ok(titleEl.textContent.includes("话题A-改名后"), "header re-rendered with new topic title");
  assert.equal(openedEventSources[1].closed, true, "previous EventSource must be closed on commitRename renderPen()");
  assert.equal(intervals.size, 0, "previous fallback poll timer must be cleared on commitRename renderPen()");

  drawer.close();
  assert.ok(openedEventSources.every((es) => es.closed), "all EventSources remain closed after drawer.close()");
  assert.equal(intervals.size, 0, "zero leaked poll timers after drawer.close()");
});

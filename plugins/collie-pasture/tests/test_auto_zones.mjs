import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

const Store = require(path.join(ROOT, "static/store.js"));
const Zones = Store.Zones;
const Layout = require(path.join(ROOT, "static/layout.js"));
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

function makeFakeElement(tag, ownerDoc) {
  const attrs = new Map();
  const listeners = new Map();
  const classSet = new Set();
  const el = {
    tagName: String(tag || "div").toUpperCase(),
    nodeType: 1,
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
    value: "",
    type: "",
    title: "",
    placeholder: "",
    maxLength: 999,
    disabled: false,
    hidden: false,
    selected: false,
    dataset: {},
    style: {
      setProperty(k, v) { this[k] = v; },
    },
    children: [],
    parentNode: null,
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
    dispatchEvent(ev) {
      const e = typeof ev === "string"
        ? { type: ev, target: el, isTrusted: true, preventDefault() {}, stopPropagation() {} }
        : ev;
      if (!e.target) e.target = el;
      for (const fn of (listeners.get(e.type) || []).slice()) fn(e);
    },
    click(opts) {
      this.dispatchEvent({ type: "click", target: this, isTrusted: true, preventDefault() {}, stopPropagation() {}, ...(opts || {}) });
    },
    appendChild(child) {
      if (!child) return child;
      if (child.parentNode && Array.isArray(child.parentNode.children)) {
        const idx = child.parentNode.children.indexOf(child);
        if (idx >= 0) child.parentNode.children.splice(idx, 1);
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    append(...nodes) { for (const n of nodes) this.appendChild(n); },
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
    scrollIntoView() {},
    getBoundingClientRect() { return { left: 0, top: 0, right: 320, bottom: 240, width: 320, height: 240 }; },
    querySelectorAll(sel) {
      const out = [];
      const match = (n) => {
        if (!n || n.nodeType !== 1) return false;
        if (sel.startsWith("#")) return n.id === sel.slice(1);
        if (sel.startsWith(".")) return n.classList.contains(sel.slice(1));
        const attrM = sel.match(/^\[([^=\]]+)="([^"]+)"\]$/);
        if (attrM) {
          const [, k, v] = attrM;
          if (k.startsWith("data-")) {
            const dk = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
            return String(n.dataset[dk] ?? "") === v;
          }
          return n.getAttribute(k) === v;
        }
        return n.tagName.toLowerCase() === sel.toLowerCase();
      };
      const walk = (n) => {
        for (const ch of n.children || []) {
          if (match(ch)) out.push(ch);
          walk(ch);
        }
      };
      walk(el);
      return out;
    },
    querySelector(sel) { return el.querySelectorAll(sel)[0] || null; },
  };
  return el;
}

function makeFakeDoc() {
  const doc = {
    activeElement: null,
    hidden: false,
    body: null,
    getElementById() { return null; },
    addEventListener() {},
    removeEventListener() {},
    createElement(tag) { return makeFakeElement(tag, doc); },
    createElementNS(_ns, tag) { return makeFakeElement(tag, doc); },
    createTextNode(text) { return { nodeType: 3, textContent: String(text || ""), parentNode: null }; },
  };
  doc.body = makeFakeElement("body", doc);
  return doc;
}

test("1. Auto-zoning rules: high-coverage natural matching across title, summary & worker labels with short-ASCII boundary guards", () => {
  const zones = Zones.cloneDefaultZones();
  assert.deepEqual(zones.map((z) => z.id), ["ops", "dev", "tools", "misc"]);

  const cases = [
    // dev — 研发优化
    [{ key: "t1", title: "模型优化：FP8 量化吞吐提升" }, "dev"],
    [{ key: "t2", title: "OCR 识别精度提升与后处理" }, "dev"],
    [{ key: "t3", title: "ASR 流式语音识别延迟优化" }, "dev"],
    [{ key: "t4", title: "VLM2.5 多模态推理基准评测" }, "dev"],
    // ops — 告警排查
    [{ key: "t5", title: "线上网关异常告警排查" }, "ops"],
    [{ key: "t6", title: "核心服务切流与灰度验证" }, "ops"],
    [{ key: "t7", title: "大促前接口压测与限流检查" }, "ops"],
    [{ key: "t8", title: "每日集群巡检与卡顿诊断" }, "ops"],
    // tools — 插件工具
    [{ key: "t9", title: "青青草原自动分牧区插件开发" }, "tools"],
    [{ key: "t10", title: "托管服务与自动化工作流编排" }, "tools"],
    [{ key: "t11", title: "MCP 技能工具与脚本配置" }, "tools"],
    // misc — 日常其他
    [{ key: "t12", title: "今日晨报汇总" }, "misc"],
    [{ key: "t13", title: "季度资源台账整理" }, "misc"],
    [{ key: "t14", title: "周末咖啡店推荐" }, "misc"], // unmatched -> fallback misc
  ];

  for (const [tp, expectedZone] of cases) {
    const res = Zones.classifyTopic(tp, zones);
    assert.equal(res.zoneId, expectedZone, `Topic "${tp.title}" should match "${expectedZone}", got "${res.zoneId}"`);
    assert.equal(res.isManual, false);
  }

  // Worker label signal classifies a neutrally titled topic cleanly
  const workerOnlyRes = Zones.classifyTopic({
    key: "w-neutral",
    title: "任务跟进 #42",
    agents: [{ name: "w1", label: "oncall-alert-debugger" }],
  }, zones);
  assert.equal(workerOnlyRes.zoneId, "ops");

  // Summary signal classifies a neutrally titled topic cleanly
  const summaryOnlyRes = Zones.classifyTopic({
    key: "s-neutral",
    title: "专项处理",
    latestSummary: "已完成 TensorRT 推理算子优化，吞吐提升 2.3x",
  }, zones);
  assert.equal(summaryOnlyRes.zoneId, "dev");

  // Title weight (3.0+) beats weak single summary keyword (1.0)
  const titleBeatsSummary = Zones.classifyTopic({
    key: "weight-check",
    title: "核心服务告警排查",
    latestSummary: "顺手整理了晨报",
  }, zones);
  assert.equal(titleBeatsSummary.zoneId, "ops");

  // Short ASCII word-boundary guards prevent substring false positives
  assert.equal(Zones.matchKeywordInText("print hello world", "pr"), false);
  assert.equal(Zones.matchKeywordInText("open a pr for review", "pr"), true);
  assert.equal(Zones.matchKeywordInText("special precision case", "ci"), false);
  assert.equal(Zones.matchKeywordInText("ci pipeline failed", "ci"), true);
  assert.equal(Zones.matchKeywordInText("guide suite quick", "ui"), false);
  assert.equal(Zones.matchKeywordInText("ui布局重构", "ui"), true);
  assert.equal(Zones.matchKeywordInText("zoom in room", "oom"), false);
  assert.equal(Zones.matchKeywordInText("容器发生oom被杀", "oom"), true);
  assert.equal(Zones.matchKeywordInText("vlm2.5精度", "vlm"), true);
  assert.equal(Zones.matchKeywordInText("ocr_v2识别", "ocr"), true);
});

test("2. Manual single-topic override priority, persistence, rename migration, auto restore & Drawer UI selector", () => {
  const storage = createMemoryStorage();
  const now = Date.now();
  const superSnap = {
    topics: [
      { topic: "OCR 模型优化", latest_at: new Date(now - 60_000).toISOString(), preview: "提升识别精度" },
      { topic: "线上告警排查", latest_at: new Date(now - 120_000).toISOString(), preview: "处理超时报警" },
    ],
    entries: [],
    workers: [],
    pending: [],
  };

  const live1 = Store.createLiveStore({ storage, now: () => now });
  live1.state.superSnap = superSnap;
  live1.recompute("init");

  // Auto-classified initially
  let ocr = live1.getModel().meadowTopics.find((t) => t.key === "OCR 模型优化");
  assert.equal(ocr.zoneId, "dev");
  assert.equal(ocr.zoneManual, false);

  // Manual override takes top priority over auto rule
  live1.setTopicZoneOverride("OCR 模型优化", "ops");
  ocr = live1.getModel().meadowTopics.find((t) => t.key === "OCR 模型优化");
  assert.equal(ocr.zoneId, "ops");
  assert.equal(ocr.zoneManual, true);
  assert.equal(ocr.autoZoneId, "dev");

  // Persists across reload
  const live2 = Store.createLiveStore({ storage, now: () => now });
  live2.state.superSnap = superSnap;
  live2.recompute("reload");
  let ocr2 = live2.getModel().meadowTopics.find((t) => t.key === "OCR 模型优化");
  assert.equal(ocr2.zoneId, "ops");
  assert.equal(ocr2.zoneManual, true);

  // Topic rename migrates manual override cleanly
  assert.equal(live2.renameTopicZoneOverride("OCR 模型优化", "OCR 生产优化"), true);
  assert.equal(live2.getTopicZoneOverride("OCR 模型优化"), "");
  assert.equal(live2.getTopicZoneOverride("OCR 生产优化"), "ops");

  // Clearing override ("auto" / null) restores auto classification
  live2.setTopicZoneOverride("OCR 生产优化", null);
  assert.equal(live2.getTopicZoneOverride("OCR 生产优化"), "");

  // Drawer header renders one-click zone selector and calls onSetTopicZone
  const doc = makeFakeDoc();
  const sandbox = {
    window: null,
    document: doc,
    localStorage: storage,
    innerWidth: 1440,
    innerHeight: 900,
    addEventListener() {},
    removeEventListener() {},
    getSelection: () => null,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => fn(),
    cancelAnimationFrame() {},
    HTMLElement: Object,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    console,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const rel of ["static/store.js", "static/markdown.js", "static/settings.js", "static/drawer.js"]) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), "utf8"), sandbox, { filename: rel });
  }
  const drawerLive = sandbox.ColliePastureStore.createLiveStore({ storage: createMemoryStorage(), now: () => now });
  drawerLive.state.superSnap = superSnap;
  drawerLive.recompute("init");
  const root = doc.createElement("div");
  const titleEl = doc.createElement("h2");
  const subEl = doc.createElement("div");
  const extraEl = doc.createElement("span");
  const agentsEl = doc.createElement("div");
  const bodyEl = doc.createElement("div");
  const footEl = doc.createElement("div");
  const closeBtn = doc.createElement("button");
  const arrowEl = doc.createElement("div");
  root.append(titleEl, subEl, extraEl, agentsEl, bodyEl, footEl, closeBtn, arrowEl);

  const zoneChanges = [];
  const drawer = sandbox.ColliePastureDrawer.createDrawer({
    root, titleEl, subEl, extraEl, agentsEl, bodyEl, footEl, closeBtn, arrowEl,
    store: drawerLive,
    actions: { fetchTopicView: async () => null, markTopicRead: async () => {} },
    toast() {},
    onSetTopicZone(key, zid) {
      zoneChanges.push({ key, zid });
      drawerLive.setTopicZoneOverride(key, zid);
    },
  });
  drawer.open("topic", "OCR 模型优化");
  const sel = extraEl.querySelector(".topic-zone-select");
  assert.ok(sel, "Topic drawer header must render .topic-zone-select");
  assert.equal(sel.value, "__auto__");
  sel.value = "tools";
  sel.dispatchEvent("change");
  assert.deepEqual(zoneChanges, [{ key: "OCR 模型优化", zid: "tools" }]);
  assert.equal(drawerLive.getTopicZoneOverride("OCR 模型优化"), "tools");
});

test("3. Cross-zone unread, working & pending-attention counts prevent missing alerts in other zones", () => {
  const now = Date.now();
  const superSnap = {
    topics: [
      { topic: "线上告警排查", latest_at: new Date(now - 10_000).toISOString(), preview: "故障告警待拍板" },
      { topic: "模型优化 VLM", latest_at: new Date(now - 20_000).toISOString(), preview: "训练加速进行中" },
      { topic: "插件工作流", latest_at: new Date(now - 30_000).toISOString(), preview: "自动化脚本完工" },
      { topic: "每日晨报", latest_at: new Date(now - 40_000).toISOString(), preview: "晨报已生成" },
    ],
    workers: [
      { name: "w-dev", label: "vlm-opt", topic: "模型优化 VLM", kind: "claude", status: "working", created_at: new Date(now - 60_000).toISOString() },
    ],
    pending: [
      { id: "p1", entry_id: "e10", topic: "线上告警排查", kind: "opt", summary: "是否执行切流止血？", options: ["立即切流", "继续观察"] },
    ],
    entries: [
      { id: "e10", role: "collie", topic: "线上告警排查", text: "是否执行切流止血？", at: new Date(now - 9_000).toISOString() },
      { id: "e11", role: "collie", topic: "插件工作流", text: "工作流已更新完毕", at: new Date(now - 5_000).toISOString() },
    ],
  };

  const model = Store.computePastureModel({
    superSnap,
    activeZoneId: "dev",
    lastReadAt: { "每日晨报": now },
    lastReadEntryId: { "每日晨报": 100 },
    initialBaselineMs: now - 100_000,
    nowMs: now,
  });

  const zs = model.zoneSummary;
  assert.equal(zs.activeZoneId, "dev");
  assert.equal(zs.all.count, 4);
  assert.equal(zs.all.attentionCount, 1);
  assert.equal(zs.all.workingCount, 1);

  const opsItem = zs.zones.find((z) => z.id === "ops");
  const devItem = zs.zones.find((z) => z.id === "dev");
  const toolsItem = zs.zones.find((z) => z.id === "tools");
  const miscItem = zs.zones.find((z) => z.id === "misc");

  assert.equal(opsItem.count, 1);
  assert.equal(opsItem.attentionCount, 1);
  assert.equal(opsItem.unreadCount, 1);

  assert.equal(devItem.count, 1);
  assert.equal(devItem.workingCount, 1);
  assert.equal(devItem.active, true);

  assert.equal(toolsItem.count, 1);
  assert.equal(toolsItem.unreadCount, 1);

  assert.equal(miscItem.count, 1);

  // While focused in "dev", otherZonesAlert MUST surface ops attention + tools/ops unread!
  assert.equal(zs.otherZonesAlert.attentionCount, 1);
  assert.deepEqual(zs.otherZonesAlert.attentionZoneIds, ["ops"]);
  assert.equal(zs.otherZonesAlert.unreadTopicCount, 2);
  assert.equal(zs.visibleTopics.length, 1);
  assert.equal(zs.visibleTopics[0].key, "模型优化 VLM");

  // Switching back to "all" shows all 4 topics and zeroes otherZonesAlert
  const modelAll = Store.computePastureModel({ superSnap, activeZoneId: "all", nowMs: now });
  assert.equal(modelAll.zoneSummary.visibleTopics.length, 4);
  assert.equal(modelAll.zoneSummary.otherZonesAlert.attentionCount, 0);
});

test("4. Cross-zone search auto-jump resolution & 0-9 keyboard shortcut guards", () => {
  const zones = Zones.cloneDefaultZones();

  // In "all" mode -> no switch needed
  assert.deepEqual(
    Zones.resolveTargetZoneForTopicJump({ key: "t1", zoneId: "ops" }, "all", zones),
    { needsSwitch: false, targetZoneId: "all" }
  );

  // Same zone -> no switch needed
  assert.deepEqual(
    Zones.resolveTargetZoneForTopicJump({ key: "t1", zoneId: "dev" }, "dev", zones),
    { needsSwitch: false, targetZoneId: "dev" }
  );

  // Different zone -> switches directly to target topic's zone so flyToTopic finds the sheep!
  assert.deepEqual(
    Zones.resolveTargetZoneForTopicJump({ key: "t1", zoneId: "ops" }, "dev", zones),
    { needsSwitch: true, targetZoneId: "ops" }
  );

  // Unknown/missing zoneId on topic -> safely falls back to "all"
  assert.deepEqual(
    Zones.resolveTargetZoneForTopicJump({ key: "t2", zoneId: "deleted_zone" }, "dev", zones),
    { needsSwitch: true, targetZoneId: "all" }
  );

  // Keyboard shortcuts: 0 -> all (index 0), 1..9 -> zones[0..8] (both bare digits and Cmd+0..9)
  const okCanvas = { target: { nodeType: 1, tagName: "CANVAS" }, key: "0" };
  const okButton = { target: { nodeType: 1, tagName: "BUTTON" } };
  assert.deepEqual(Zones.shouldTriggerZoneShortcut(okCanvas, {}), { zoneIndex: 0 });
  assert.deepEqual(Zones.shouldTriggerZoneShortcut({ ...okCanvas, key: "2" }, {}), { zoneIndex: 2 });
  assert.deepEqual(Zones.shouldTriggerZoneShortcut({ ...okCanvas, key: "9" }, {}), { zoneIndex: 9 });
  assert.deepEqual(Zones.shouldTriggerZoneShortcut({ ...okCanvas, key: "0", metaKey: true }, {}), { zoneIndex: 0 });
  assert.deepEqual(Zones.shouldTriggerZoneShortcut({ ...okCanvas, key: "1", metaKey: true }, {}), { zoneIndex: 1 });
  assert.deepEqual(Zones.shouldTriggerZoneShortcut({ ...okCanvas, key: "9", metaKey: true }, {}), { zoneIndex: 9 });
  assert.deepEqual(Zones.shouldTriggerZoneShortcut({ ...okCanvas, key: "", code: "Digit0", metaKey: true }, {}), { zoneIndex: 0 });
  assert.deepEqual(Zones.shouldTriggerZoneShortcut({ ...okCanvas, key: "Unidentified", code: "Digit3", metaKey: true }, {}), { zoneIndex: 3 });
  assert.deepEqual(Zones.shouldTriggerZoneShortcut({ ...okButton, key: "2", metaKey: true }, { activeElement: okButton.target }), { zoneIndex: 2 });
  assert.equal(Zones.shouldTriggerZoneShortcut({ ...okCanvas, key: "a" }, {}), null);
  assert.equal(Zones.shouldTriggerZoneShortcut({ ...okCanvas, key: "k", code: "KeyK", metaKey: true }, {}), null);

  // Strictly blocked in inputs, textarea, select, contentEditable, IME, non-Cmd modifiers, modals & game mode
  assert.equal(Zones.shouldTriggerZoneShortcut({ key: "1", target: { nodeType: 1, tagName: "INPUT", type: "text" } }, {}), null);
  assert.equal(Zones.shouldTriggerZoneShortcut({ key: "1", metaKey: true, target: { nodeType: 1, tagName: "INPUT", type: "text" } }, {}), null);
  assert.equal(Zones.shouldTriggerZoneShortcut({ key: "1", target: { nodeType: 1, tagName: "TEXTAREA" } }, {}), null);
  assert.equal(Zones.shouldTriggerZoneShortcut({ key: "1", metaKey: true, target: { nodeType: 1, tagName: "TEXTAREA" } }, {}), null);
  assert.equal(Zones.shouldTriggerZoneShortcut({ key: "1", target: { nodeType: 1, tagName: "SELECT" } }, {}), null);
  assert.equal(Zones.shouldTriggerZoneShortcut({ key: "1", target: { nodeType: 1, tagName: "DIV", isContentEditable: true } }, {}), null);
  assert.equal(Zones.shouldTriggerZoneShortcut({ ...okCanvas, key: "1", isComposing: true }, {}), null);
  assert.equal(Zones.shouldTriggerZoneShortcut({ ...okCanvas, key: "1", keyCode: 229 }, {}), null);
  assert.equal(Zones.shouldTriggerZoneShortcut({ ...okCanvas, key: "1", ctrlKey: true }, {}), null);
  assert.equal(Zones.shouldTriggerZoneShortcut({ ...okCanvas, key: "1", altKey: true }, {}), null);
  assert.equal(Zones.shouldTriggerZoneShortcut({ ...okCanvas, key: "1", shiftKey: true }, {}), null);
  assert.equal(Zones.shouldTriggerZoneShortcut({ ...okCanvas, key: "!", code: "Digit1", shiftKey: true }, {}), null);
  assert.equal(Zones.shouldTriggerZoneShortcut({ ...okCanvas, key: "1", metaKey: true, shiftKey: true }, {}), null);
  assert.equal(Zones.shouldTriggerZoneShortcut({ ...okCanvas, key: "1", metaKey: true, ctrlKey: true }, {}), null);
  assert.equal(Zones.shouldTriggerZoneShortcut({ ...okCanvas, key: "1", metaKey: true, altKey: true }, {}), null);
  assert.equal(Zones.shouldTriggerZoneShortcut({ ...okCanvas, key: "1", metaKey: true }, { gameModeActive: true }), null);
  assert.equal(Zones.shouldTriggerZoneShortcut({ ...okCanvas, key: "1", metaKey: true }, { settingsModalOpen: true }), null);
  assert.equal(Zones.shouldTriggerZoneShortcut({ ...okCanvas, key: "1", metaKey: true }, { searchModalOpen: true }), null);
  assert.equal(Zones.shouldTriggerZoneShortcut({ ...okCanvas, key: "1", metaKey: true }, { lightboxOpen: true }), null);

  // End-to-end dispatch simulation: Cmd+0..9 switches zone & calls preventDefault(); Shift+1..4 highlights states; Cmd+K opens search
  const SearchMod = require(path.join(ROOT, "static/search.js"));
  const live = Store.createLiveStore({ storage: createMemoryStorage() });
  const liveZones = live.getZoneRules();
  const filtersApplied = [];
  let searchOpened = 0;

  function dispatchPastureKey(evProps) {
    let prevented = false;
    const ev = {
      target: okCanvas.target,
      defaultPrevented: false,
      isComposing: false,
      keyCode: 0,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      key: "",
      code: "",
      preventDefault() { prevented = true; this.defaultPrevented = true; },
      ...evProps,
    };
    const ctx = { gameModeActive: false, settingsModalOpen: false, lightboxOpen: false, searchModalOpen: false, activeElement: ev.target };
    if (SearchMod.shouldTriggerCmdKShortcut(ev, ctx)) {
      ev.preventDefault();
      searchOpened += 1;
      return { prevented, kind: "search" };
    }
    const zHit = Zones.shouldTriggerZoneShortcut(ev, ctx);
    if (zHit) {
      ev.preventDefault();
      if (zHit.zoneIndex === 0) {
        live.setActiveZoneId("all");
      } else {
        const targetZone = liveZones[zHit.zoneIndex - 1];
        if (targetZone) live.setActiveZoneId(targetZone.id);
      }
      return { prevented, kind: "zone", activeZoneId: live.getActiveZoneId() };
    }
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return { prevented, kind: "ignored" };
    if (ev.shiftKey) {
      if (ev.code === "Digit1") { ev.preventDefault(); filtersApplied.push("working"); return { prevented, kind: "filter" }; }
      if (ev.code === "Digit2") { ev.preventDefault(); filtersApplied.push("scheduled"); return { prevented, kind: "filter" }; }
      if (ev.code === "Digit3") { ev.preventDefault(); filtersApplied.push("attention"); return { prevented, kind: "filter" }; }
      if (ev.code === "Digit4") { ev.preventDefault(); filtersApplied.push("idle"); return { prevented, kind: "filter" }; }
    }
    return { prevented, kind: "none" };
  }

  // Cmd+1 switches to first concrete zone and calls preventDefault()
  const rCmd1 = dispatchPastureKey({ key: "1", code: "Digit1", metaKey: true });
  assert.equal(rCmd1.prevented, true);
  assert.equal(rCmd1.kind, "zone");
  assert.equal(live.getActiveZoneId(), liveZones[0].id);

  // Cmd+2 via e.code fallback switches to second concrete zone and calls preventDefault()
  const rCmd2 = dispatchPastureKey({ key: "", code: "Digit2", metaKey: true });
  assert.equal(rCmd2.prevented, true);
  assert.equal(rCmd2.kind, "zone");
  assert.equal(live.getActiveZoneId(), liveZones[1].id);

  // Shift+1..4 still triggers 4-state highlight without changing active zone
  for (const [code, sym, expected] of [
    ["Digit1", "!", "working"],
    ["Digit2", "@", "scheduled"],
    ["Digit3", "#", "attention"],
    ["Digit4", "$", "idle"],
  ]) {
    const rShift = dispatchPastureKey({ key: sym, code, shiftKey: true });
    assert.equal(rShift.prevented, true);
    assert.equal(rShift.kind, "filter");
    assert.equal(filtersApplied[filtersApplied.length - 1], expected);
    assert.equal(live.getActiveZoneId(), liveZones[1].id);
  }

  // Cmd+K still opens search without changing active zone
  const rCmdK = dispatchPastureKey({ key: "k", code: "KeyK", metaKey: true });
  assert.equal(rCmdK.prevented, true);
  assert.equal(rCmdK.kind, "search");
  assert.equal(searchOpened, 1);
  assert.equal(live.getActiveZoneId(), liveZones[1].id);

  // Cmd+0 switches back to "all" and calls preventDefault()
  const rCmd0 = dispatchPastureKey({ key: "0", code: "Digit0", metaKey: true });
  assert.equal(rCmd0.prevented, true);
  assert.equal(rCmd0.kind, "zone");
  assert.equal(live.getActiveZoneId(), "all");
});

test("5. Layout engine integration: organic front-to-back zone layout in BOTH Normal mode & Zen mode", () => {
  const now = Date.now();
  const topics = [
    { topic: "VLM 推理加速", latest_at: new Date(now - 60_000).toISOString(), preview: "模型优化" },
    { topic: "OCR 精度评测", latest_at: new Date(now - 600_000).toISOString(), preview: "模型优化" },
    { topic: "ASR 算子优化", latest_at: new Date(now - 1_800_000).toISOString(), preview: "模型优化" },
    { topic: "线上压测告警", latest_at: new Date(now - 30_000).toISOString(), preview: "告警排查" },
    { topic: "集群每日巡检", latest_at: new Date(now - 900_000).toISOString(), preview: "巡检日志" },
    { topic: "青青草原插件", latest_at: new Date(now - 120_000).toISOString(), preview: "工作流工具" },
  ];
  const superSnap = { topics, workers: [], pending: [], entries: [] };

  // Normal mode: "all" shows all 6 topics; "dev" shows only 3 dev topics cleanly laid out front-to-back!
  const modelAll = Store.computePastureModel({ superSnap, activeZoneId: "all", nowMs: now });
  const sticky = Layout.createStickySpots();
  const layAll = Layout.computeLayout(modelAll, "topic", { stickySpots: sticky, activeZoneId: "all" });
  assert.equal(layAll.sheepNodes.length, 6);
  assert.equal(layAll.activeZoneId, "all");

  const modelDev = Store.computePastureModel({ superSnap, activeZoneId: "dev", nowMs: now });
  const layDev = Layout.computeLayout(modelDev, "topic", { stickySpots: sticky, activeZoneId: "dev" });
  assert.equal(layDev.activeZoneId, "dev");
  assert.equal(layDev.sheepNodes.length, 3);
  assert.ok(layDev.sheepNodes.every((n) => n.topic.zoneId === "dev"));

  // Newer dev topic ("VLM 推理加速") sits closer to foreground (larger Y) than older ("ASR 算子优化")
  const newestNode = layDev.sheepNodes.find((n) => n.key === "VLM 推理加速");
  const oldestNode = layDev.sheepNodes.find((n) => n.key === "ASR 算子优化");
  assert.ok(newestNode.y > oldestNode.y, `Expected newer (${newestNode.y}) > older (${oldestNode.y})`);

  // All zone nodes strictly inside walkable ground polygon
  for (const n of layDev.sheepNodes) {
    assert.equal(Layout.isPointInGroundPolygon(n.x, n.y, 0), true, `Zone node ${n.key} must stay inside walkable polygon`);
  }

  // syncLayoutData invalidates when activeZoneId changes, succeeds when unchanged
  assert.equal(Layout.syncLayoutData(layDev, modelAll, { activeZoneId: "all" }), null);
  assert.ok(Layout.syncLayoutData(layDev, modelDev, { activeZoneId: "dev" }));

  // Zen mode + Zone filter: intersection of Zen watchlist & selected zone with Zen organic foreground layout
  const zenKeys = ["VLM 推理加速", "OCR 精度评测", "线上压测告警"];
  const modelZenDev = Store.computePastureModel({
    superSnap,
    zenMode: true,
    zenTopicKeys: zenKeys,
    activeZoneId: "dev",
    nowMs: now,
  });
  assert.equal(modelZenDev.zenZoneSummary.all.count, 3);
  assert.equal(modelZenDev.zenZoneSummary.zones.find((z) => z.id === "dev").count, 2);
  assert.equal(modelZenDev.zenZoneSummary.zones.find((z) => z.id === "ops").count, 1);

  const layZenDev = Layout.computeLayout(modelZenDev, "topic", {
    zenMode: true,
    zenTopicKeys: zenKeys,
    activeZoneId: "dev",
  });
  assert.equal(layZenDev.zenMode, true);
  assert.equal(layZenDev.activeZoneId, "dev");
  assert.equal(layZenDev.sheepNodes.length, 2);
  assert.deepEqual(
    layZenDev.sheepNodes.map((n) => n.key).sort(),
    ["OCR 精度评测", "VLM 推理加速"]
  );
  for (const n of layZenDev.sheepNodes) {
    assert.ok(n.x >= Layout.ZEN_COMFORT_ZONE.minX && n.x <= Layout.ZEN_COMFORT_ZONE.maxX);
    assert.ok(n.y >= Layout.ZEN_COMFORT_ZONE.minY && n.y <= Layout.ZEN_COMFORT_ZONE.maxY);
  }
});

test("6. Custom zone rules CRUD, JSON import/export, Settings modal editor & one-click restore defaults", () => {
  // Export & import roundtrip + invalid payload guard
  const customInput = [
    { id: "research", name: "论文调研", color: "#0ea5a4", keywords: ["论文", "arxiv", "实验"] },
    { id: "misc", name: "日常其他", color: "#7c6ee6", isFallback: true, keywords: ["日常"] },
  ];
  const env = Zones.exportZoneRulesEnvelope(customInput);
  const imported = Zones.importZoneRulesEnvelope(JSON.stringify(env));
  assert.equal(imported.ok, true);
  assert.equal(imported.zones.length, 2);
  assert.equal(imported.zones[0].id, "research");
  assert.equal(imported.zones[1].isFallback, true);
  assert.equal(Zones.classifyTopic({ key: "p1", title: "最新 arXiv 论文精读" }, imported.zones).zoneId, "research");

  assert.equal(Zones.importZoneRulesEnvelope("{bad json").ok, false);
  assert.equal(Zones.importZoneRulesEnvelope(JSON.stringify({ zones: [] })).ok, false);

  // Settings manager + modal UI: add/edit/delete custom zones + one-click restore default
  const storage = createMemoryStorage();
  const manager = Settings.createSettingsManager({ storage });
  assert.equal(manager.isDefault(), true);
  assert.equal(manager.get("zoneRules").length, 4);

  const doc = makeFakeDoc();
  const root = doc.createElement("div");
  const modal = Settings.createSettingsModal({ root, manager });
  modal.open();

  const editor = root.querySelector('[data-setting-control="zoneRules"]');
  assert.ok(editor, "Settings modal must render zoneRules editor");
  const addBtn = editor.querySelector(".settings-zones-add");
  const resetZonesBtn = editor.querySelector(".settings-zones-reset");
  assert.equal(resetZonesBtn.disabled, true);

  // Click "+ 新增牧区" -> inserts a new zone before fallback
  addBtn.click();
  assert.equal(manager.get("zoneRules").length, 5);
  assert.equal(manager.isDefault(), false);
  assert.equal(resetZonesBtn.disabled, false);

  // Edit newly added zone's name & keywords
  const items = editor.querySelectorAll(".settings-zone-item");
  assert.equal(items.length, 5);
  const newItem = items[3]; // inserted before fallback misc
  const nameInp = newItem.querySelector(".settings-zone-name");
  const kwInp = newItem.querySelector(".settings-zone-keywords");
  nameInp.value = "数据管道";
  nameInp.dispatchEvent("change");
  kwInp.value = "etl, 离线数仓, spark";
  kwInp.dispatchEvent("change");

  const updated = manager.get("zoneRules");
  assert.equal(updated[3].name, "数据管道");
  assert.deepEqual(updated[3].keywords, ["etl", "离线数仓", "spark"]);
  assert.equal(Zones.classifyTopic({ key: "d1", title: "Spark ETL 作业调优" }, updated).zoneId, updated[3].id);

  // Reload from storage verifies persistence
  const managerReload = Settings.createSettingsManager({ storage });
  assert.equal(managerReload.get("zoneRules").length, 5);
  assert.equal(managerReload.get("zoneRules")[3].name, "数据管道");

  // Deleting a custom zone safely falls back activeZoneId & invalidates deleted overrides in Store
  const live = Store.createLiveStore({ storage: createMemoryStorage() });
  live.setZoneRules(updated);
  const customId = updated[3].id;
  live.setActiveZoneId(customId);
  live.setTopicZoneOverride("T-custom", customId);
  assert.equal(live.getActiveZoneId(), customId);
  live.resetZoneRules();
  assert.equal(live.getActiveZoneId(), "all");
  assert.equal(live.getTopicZoneOverride("T-custom"), "");

  // One-click restore defaults button in modal
  resetZonesBtn.click();
  assert.equal(manager.isDefault(), true);
  assert.equal(manager.get("zoneRules").length, 4);
  assert.equal(resetZonesBtn.disabled, true);
});

test("7. Centered single-capsule segmented zone bar, 5px corner micro-dot priority & static/security guards", () => {
  // Corner micro-dot helper: only OTHER unselected concrete zones show a 5px dot (attn > working)
  assert.equal(Zones.getZoneCornerBadge(null), "");
  assert.equal(Zones.getZoneCornerBadge({ id: "all", isAll: true, active: false, attentionCount: 2, workingCount: 3 }), "");
  assert.equal(Zones.getZoneCornerBadge({ id: "ops", isAll: false, active: true, attentionCount: 2, workingCount: 1 }), "");
  assert.equal(Zones.getZoneCornerBadge({ id: "ops", isAll: false, active: false, attentionCount: 1, workingCount: 2 }), "attn");
  assert.equal(Zones.getZoneCornerBadge({ id: "dev", isAll: false, active: false, attentionCount: 0, workingCount: 1 }), "working");
  assert.equal(Zones.getZoneCornerBadge({ id: "tools", isAll: false, active: false, attentionCount: 0, workingCount: 0, unreadCount: 5 }), "");

  const html = fs.readFileSync(path.join(ROOT, "static/index.html"), "utf8");
  const css = fs.readFileSync(path.join(ROOT, "static/style.css"), "utf8");
  const appJs = fs.readFileSync(path.join(ROOT, "static/app.js"), "utf8");
  const rendererJs = fs.readFileSync(path.join(ROOT, "static/renderer.js"), "utf8");

  assert.ok(html.includes("./store.js"), "index.html must load store.js (which exports ColliePastureZones with zero new server routes)");
  assert.ok(!html.includes("./zones.js"), "index.html must not reference an unregistered /zones.js asset route");
  assert.ok(html.includes('id="zone-bar"'), "index.html must include #zone-bar");
  assert.ok(html.includes('class="zone-bar-capsule"'), "index.html must wrap zone tabs + divider + config button inside single .zone-bar-capsule");
  assert.ok(html.includes('id="zone-bar-scroll"'), "index.html must include #zone-bar-scroll");
  assert.ok(html.includes('class="zone-bar-sep"'), "index.html must separate tabs and config button with hairline .zone-bar-sep");
  assert.ok(html.includes('id="btn-zone-config"'), "index.html must include #btn-zone-config inside the single capsule");
  assert.ok(html.includes('id="zone-empty-hint"'), "index.html must include #zone-empty-hint");

  // Centered single capsule + segmented control language + denoised styling
  const zoneBarBlock = css.slice(css.indexOf(".zone-bar {"), css.indexOf(".zone-bar.hidden"));
  assert.ok(zoneBarBlock.includes("justify-content: center"), ".zone-bar must be centered at top");
  assert.ok(css.includes(".zone-bar-capsule") && css.includes("backdrop-filter: blur("), ".zone-bar-capsule must use translucent frosted glass");
  assert.ok(css.includes(".stage-wrap.game-mode-active .zone-bar"), "style.css must hide .zone-bar in game mode");
  assert.ok(css.includes(".zone-bar-scroll") && css.includes("overflow-x: auto"), "style.css must support horizontal touch scroll on narrow screens");
  assert.ok(css.includes(".zone-corner-dot") && css.includes("width: 5px;") && css.includes("height: 5px;"), "style.css must define 5px corner micro-dot");
  assert.ok(css.includes(".zone-corner-dot.is-attn") && css.includes(".zone-corner-dot.is-working"), "style.css must style attn (orange) & working (green) micro-dots");
  assert.ok(!css.includes(".zone-pill.has-attn"), "style.css must remove harsh orange border on .zone-pill");
  assert.ok(!css.includes(".zone-swatch") && !css.includes(".zone-badge-attn") && !css.includes(".zone-dot-working"), "style.css must remove noisy swatch/exclamation/inline-dot styles");

  // renderZoneBar: zero inline style, zero noisy badges/swatches, uses getZoneCornerBadge
  const renderZoneBarStart = appJs.indexOf("function renderZoneBar(model)");
  const renderZoneBarEnd = appJs.indexOf("function setActiveZone(", renderZoneBarStart);
  const renderZoneBarSrc = appJs.slice(renderZoneBarStart, renderZoneBarEnd);
  assert.ok(renderZoneBarSrc.includes("getZoneCornerBadge"), "renderZoneBar must use Zones.getZoneCornerBadge");
  assert.ok(renderZoneBarSrc.includes("zone-corner-dot"), "renderZoneBar must render .zone-corner-dot");
  assert.ok(!renderZoneBarSrc.includes("zone-swatch"), "renderZoneBar must not render colored category swatch dots");
  assert.ok(!renderZoneBarSrc.includes("zone-badge-attn") && !renderZoneBarSrc.includes("zone-dot-working") && !renderZoneBarSrc.includes("zone-badge-unread"), "renderZoneBar must not render noisy internal badges");
  assert.ok(!renderZoneBarSrc.includes(".style."), "renderZoneBar must not set inline styles");
  assert.ok(!renderZoneBarSrc.includes("innerHTML"), "renderZoneBar must not use innerHTML");

  assert.ok(appJs.includes("ensureTopicVisibleInActiveZone"), "app.js must auto-switch zone on cross-zone topic jump");
  assert.ok(appJs.includes("shouldTriggerZoneShortcut"), "app.js must wire 0-9 / Cmd+0-9 zone keyboard shortcuts");
  const idxZoneShortcut = appJs.indexOf("shouldTriggerZoneShortcut");
  const idxModifierGuard = appJs.indexOf("if (e.ctrlKey || e.metaKey || e.altKey) return;", appJs.indexOf("shouldTriggerZenShortcut"));
  assert.ok(idxZoneShortcut > 0 && idxModifierGuard > idxZoneShortcut, "app.js must check shouldTriggerZoneShortcut before blocking metaKey so Cmd+0..9 works");
  assert.ok(appJs.includes("⌘+${it.shortcut}"), "app.js zone pill tooltip must mention Cmd+digit shortcut");
  assert.ok(html.includes("⌘0-9"), "index.html footer shortcut legend must mention ⌘0-9");
  assert.ok(appJs.includes("renderZoneBar"), "app.js must render zone bar");
  assert.ok(rendererJs.includes("layout.activeZoneId"), "renderer.js minimap signature must include activeZoneId");
});

test("8. Full app.js boot & SSE renderZoneBar regression guard", async () => {
  const staticDir = path.join(ROOT, "static");
  const html = fs.readFileSync(path.join(staticDir, "index.html"), "utf8");
  const appJs = fs.readFileSync(path.join(staticDir, "app.js"), "utf8");

  // Static guard: app.js binds ColliePastureZones as ZonesMod, never undeclared `Zones`
  assert.ok(
    !/\bZones\s*&&|\bZones\.getZoneCornerBadge\b/.test(appJs),
    "app.js must reference ZonesMod, not undeclared Zones"
  );

  const idMatches = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  const scriptMatches = [...html.matchAll(/<script\s+src="\.\/([^"]+)"/g)].map((m) => m[1]);
  assert.ok(scriptMatches.includes("app.js"), "index.html must load app.js");

  class FakeClassList {
    constructor() { this.set = new Set(); }
    add(...xs) { xs.forEach((x) => this.set.add(x)); }
    remove(...xs) { xs.forEach((x) => this.set.delete(x)); }
    toggle(x, f) {
      if (f === undefined) {
        if (this.set.has(x)) { this.set.delete(x); return false; }
        this.set.add(x); return true;
      }
      if (f) this.set.add(x); else this.set.delete(x);
      return Boolean(f);
    }
    contains(x) { return this.set.has(x); }
  }

  function makeEl(tag, id, noParent) {
    return {
      tagName: (tag || "DIV").toUpperCase(),
      id: id || "",
      className: "",
      classList: new FakeClassList(),
      dataset: {},
      style: { setProperty() {}, removeProperty() {}, getPropertyValue() { return ""; } },
      attributes: {},
      children: [],
      textContent: "",
      innerHTML: "",
      value: "",
      checked: false,
      hidden: false,
      disabled: false,
      width: 1200,
      height: 800,
      clientWidth: 1200,
      clientHeight: 800,
      scrollWidth: 1200,
      scrollHeight: 800,
      scrollTop: 0,
      scrollLeft: 0,
      offsetWidth: 100,
      offsetHeight: 30,
      parentElement: noParent ? null : makeEl("div", "", true),
      addEventListener() {},
      removeEventListener() {},
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k] ?? null; },
      removeAttribute(k) { delete this.attributes[k]; },
      hasAttribute(k) { return k in this.attributes; },
      appendChild(c) { this.children.push(c); return c; },
      append(...cs) { this.children.push(...cs); },
      prepend(...cs) { this.children.unshift(...cs); },
      removeChild(c) { return c; },
      remove() {},
      replaceChildren(...cs) { this.children = cs; },
      insertBefore(c) { this.children.push(c); return c; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      closest() { return null; },
      focus() {},
      blur() {},
      scrollIntoView() {},
      getBoundingClientRect() { return { left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, x: 0, y: 0 }; },
      getContext() {
        return new Proxy({}, {
          get(_t, p) {
            if (p === "measureText") return () => ({ width: 20 });
            if (p === "createLinearGradient" || p === "createRadialGradient") return () => ({ addColorStop() {} });
            return () => {};
          },
        });
      },
      toDataURL() { return "data:image/png;base64,"; },
      setPointerCapture() {},
      releasePointerCapture() {},
    };
  }

  const elMap = new Map();
  for (const id of idMatches) elMap.set(id, makeEl("div", id));
  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
    clear: () => mem.clear(),
  };

  let lastEs = null;
  class FakeEventSource {
    constructor(url) { this.url = url; this.listeners = {}; lastEs = this; }
    addEventListener(k, fn) { (this.listeners[k] ||= []).push(fn); }
    emit(k, ev) { for (const fn of (this.listeners[k] || [])) fn(ev); }
    close() {}
  }

  const consoleErrors = [];
  const timers = [];
  const sandbox = {
    console: {
      log() {},
      warn() {},
      info() {},
      debug() {},
      error: (...args) => consoleErrors.push(args.map((a) => (a && a.stack) ? a.stack : String(a)).join(" ")),
    },
    setTimeout: (fn, ms) => { const id = setTimeout(fn, Math.min(Number(ms) || 0, 50)); timers.push(id); return id; },
    clearTimeout: (id) => clearTimeout(id),
    setInterval: () => 1,
    clearInterval() {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    performance: { now: () => Date.now() },
    Date, Math, JSON, Object, Array, Map, Set, RegExp, Error, TypeError, ReferenceError,
    Number, String, Boolean, Promise, URL, URLSearchParams, Intl,
    Event: class { constructor(t) { this.type = t; } },
    CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
    AbortController: globalThis.AbortController,
    navigator: { userAgent: "Mozilla/5.0", language: "zh-CN", clipboard: { writeText: async () => {} } },
    location: { href: "http://127.0.0.1:7788/plugins/collie-pasture/", pathname: "/plugins/collie-pasture/", origin: "http://127.0.0.1:7788", search: "", hash: "" },
    localStorage: fakeStorage,
    sessionStorage: fakeStorage,
    devicePixelRatio: 1,
    innerWidth: 1440,
    innerHeight: 900,
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    ResizeObserver: class { observe() {} disconnect() {} },
    IntersectionObserver: class { observe() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    EventSource: FakeEventSource,
    Image: class { set src(_v) {} },
    Audio: class { play() { return Promise.resolve(); } pause() {} },
    fetch: async (url) => {
      if (String(url).includes("api/config")) {
        return { ok: true, status: 200, json: async () => ({ default_view: "topic" }) };
      }
      if (String(url).includes("api/skins")) {
        return { ok: true, status: 200, json: async () => ({ skins: [] }) };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
    },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    document: {
      readyState: "complete",
      hidden: false,
      documentElement: makeEl("html", "", true),
      head: makeEl("head", "", true),
      body: makeEl("body", "", true),
      getElementById: (id) => elMap.get(id) || null,
      createElement: (tag) => makeEl(tag),
      createElementNS: (_ns, tag) => makeEl(tag),
      createTextNode: (t) => ({ nodeType: 3, textContent: t }),
      createDocumentFragment: () => makeEl("frag"),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {},
      fonts: { ready: Promise.resolve() },
    },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  try {
    for (const scriptName of scriptMatches) {
      const code = fs.readFileSync(path.join(staticDir, scriptName), "utf8");
      vm.runInContext(code, sandbox, { filename: scriptName });
    }
    await new Promise((r) => setTimeout(r, 80));

    assert.ok(lastEs, "store.start() must create an EventSource connection");
    assert.equal(lastEs.url, "../../api/events", "EventSource must connect to Hub ../../api/events");

    const nowMs = Date.now();
    lastEs.emit("open", {});
    lastEs.emit("super", {
      data: JSON.stringify({
        chat_revision: 1,
        router: { alive: true, status: "done" },
        entries: [],
        topics: [
          { topic: "生产告警排查", latest_at: new Date(nowMs - 30_000).toISOString(), preview: "正在排查 Pod OOM" },
          { topic: "API 性能优化", latest_at: new Date(nowMs - 60_000).toISOString(), preview: "等待拍板上线方案" },
        ],
        workers: [
          { name: "w-ops", topic: "生产告警排查", status: "working", alive: true },
        ],
        pending: [
          { id: "c-dev-1", topic: "API 性能优化", kind: "confirm", summary: "确认发布" },
        ],
      }),
    });
    lastEs.emit("state", { data: JSON.stringify({ workers: [], tasks: [] }) });
    await new Promise((r) => setTimeout(r, 80));

    assert.deepEqual(consoleErrors, [], `Full app boot + SSE must produce zero console errors, got: ${consoleErrors.join(" | ")}`);
    const model = sandbox.__colliePasture.store.getModel();
    assert.ok(model && Array.isArray(model.meadowTopics) && model.meadowTopics.length >= 2, "model must populate meadowTopics after SSE super");
    const sseDot = elMap.get("foot-sse-dot");
    if (sseDot) {
      assert.ok(String(sseDot.className || "").includes("live"), `SSE dot must be live after open/super, got "${sseDot.className}"`);
    }

    const zoneScroll = elMap.get("zone-bar-scroll");
    assert.ok(zoneScroll.children.length >= 3, `zone-bar must render pills after SSE super, got ${zoneScroll.children.length}`);
    const devPill = zoneScroll.children.find((el) => el.dataset?.zoneId === "dev");
    assert.ok(devPill, "dev zone pill must be rendered");
    const devCornerDot = devPill.children.find((el) => String(el.className || "").includes("zone-corner-dot"));
    assert.ok(devCornerDot && devCornerDot.className.includes("is-attn"), "unselected dev zone with pending card must render .zone-corner-dot.is-attn");
  } finally {
    for (const id of timers) clearTimeout(id);
  }
});

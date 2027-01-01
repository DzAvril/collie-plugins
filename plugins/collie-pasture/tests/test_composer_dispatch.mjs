import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const Drawer = require(path.join(ROOT, "static/drawer.js"));
const Actions = require(path.join(ROOT, "static/actions.js"));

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
    selected: false,
    dataset: {},
    style: {},
    children: [],
    parentNode: null,
    get parentElement() { return this.parentNode; },
    offsetWidth: 780,
    offsetHeight: 96,
    scrollHeight: 44,
    clientHeight: 360,
    scrollTop: 0,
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

function makeDrawerHarness(model, actions) {
  const doc = {
    activeElement: null,
    createElement: (tag) => makeMockNode(tag, doc),
    createElementNS: (_ns, tag) => makeMockNode(tag, doc),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t ?? ""), children: [], parentNode: null }),
    getElementById: () => null,
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
  };
  const stage = makeMockNode("div", doc);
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
    actions,
    toast: () => {},
  });
  return { doc, root, bodyEl, footEl, drw };
}

test("1. Actions Hub catalog fetchers call real /api/settings, /api/models & /api/agent-plugins with normalization and caching", async () => {
  const prevFetch = globalThis.fetch;
  const calls = [];
  Actions.resetDispatchCatalogCache();
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes("/settings")) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        json: async () => ({ settings: { worker_machine: "", worker_kind: "claude", worker_model: "", worker_effort: "high" } }),
      };
    }
    if (String(url).includes("/models")) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        json: async () => ({
          default: "claude-opus-4-6",
          default_effort: "high",
          models: [
            { id: "claude-opus-4-6", label: "Claude Opus 4.6", efforts: ["low", "medium", "high", "max"] },
            { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", efforts: ["low", "medium", "high"] },
          ],
          efforts: ["low", "medium", "high", "max"],
        }),
      };
    }
    if (String(url).includes("/agent-plugins")) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        json: async () => ({ plugins: [{ id: "acp-demo", label: "ACP Demo", installed: true, protocol: "acp" }] }),
      };
    }
    throw new Error("unexpected url " + url);
  };
  try {
    const s = await Actions.fetchHubSettings();
    assert.equal(s.settings.worker_kind, "claude");
    const m1 = await Actions.fetchModelsCatalog("antigravity", "gpu-node");
    assert.equal(m1.models.length, 2);
    assert.ok(calls.some((u) => u.includes("/models?kind=agy&machine=gpu-node")), "antigravity normalizes to agy");
    // Second call hits cache
    const prevCount = calls.length;
    await Actions.fetchModelsCatalog("agy", "gpu-node");
    assert.equal(calls.length, prevCount, "cached model catalog avoids redundant Hub fetch");
    const plugs = await Actions.fetchAgentPlugins("gpu-node");
    assert.equal(plugs.plugins.length, 1);
    assert.ok(calls.some((u) => u.includes("/agent-plugins?machine=gpu-node")));
  } finally {
    globalThis.fetch = prevFetch;
    Actions.resetDispatchCatalogCache();
  }
});

test("2. Pure effortsFor & resolveDispatchPayload match Collie native override semantics", () => {
  const agyInfo = {
    default: "gemini-4-neon",
    models: [
      { id: "gemini-4-neon", efforts: ["low", "medium", "high"] },
      { id: "gemini-4-neon-high" },
      { id: "Orchestrator (Neon)" },
    ],
    efforts: [],
  };
  assert.deepEqual(Drawer.effortsFor(agyInfo, "agy", "gemini-4-neon"), ["low", "medium", "high"]);
  assert.deepEqual(Drawer.effortsFor(agyInfo, "agy", "gemini-4-neon-high"), [], "agy model with baked-in effort suffix hides effort chip");
  assert.deepEqual(Drawer.effortsFor(agyInfo, "agy", "Orchestrator (Neon)"), [], "agy orchestrator hides effort chip");
  assert.deepEqual(Drawer.effortsFor({ efforts: ["low", "high"] }, "cursor", "gpt-5[effort=high]"), [], "cursor inline effort hides effort chip");

  // Default (no override) -> sends empty machine/kind/model/effort
  const defRes = Drawer.resolveDispatchPayload({
    target: null,
    targetDefault: { machine: "", kind: "claude", model: "", effort: "" },
    modelInfo: { models: [{ id: "claude-opus-4-6" }], efforts: ["low", "high"] },
  });
  assert.equal(defRes.anyOverride, false);
  assert.equal(defRes.machine, "");
  assert.equal(defRes.kind, "");
  assert.equal(defRes.model, "");
  assert.equal(defRes.effort, "");

  // Override machine back to local when default is remote -> sends "local" (Collie contract)
  const localBack = Drawer.resolveDispatchPayload({
    target: { machine: "" },
    targetDefault: { machine: "remote-1", kind: "claude", model: "", effort: "" },
    modelInfo: { models: [], efforts: ["high"] },
  });
  assert.equal(localBack.anyOverride, true);
  assert.equal(localBack.machine, "local");
  assert.equal(localBack.kind, "");

  // Override kind + model + effort -> sends all overridden fields
  const fullOv = Drawer.resolveDispatchPayload({
    target: { machine: "gpu-1", kind: "codex", model: "gpt-5.4", effort: "xhigh" },
    targetDefault: { machine: "", kind: "claude", model: "", effort: "" },
    modelInfo: { models: [{ id: "gpt-5.4", efforts: ["low", "medium", "high", "xhigh"] }], efforts: ["low", "high"] },
  });
  assert.equal(fullOv.anyOverride, true);
  assert.equal(fullOv.machine, "gpu-1");
  assert.equal(fullOv.kind, "codex");
  assert.equal(fullOv.model, "gpt-5.4");
  assert.equal(fullOv.effort, "xhigh");
});

test("3. Whistle composer & Topic Detail Drawer both render 1:1 Collie dispatch bar with dynamic machines/models and submit overrides", async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const sentCalls = [];
  const modelCalls = [];
  const spawnCalls = [];

  const model = {
    router: { alive: true, status: "idle", kind: "agy", model: "gemini-4-neon", contextPct: 12, rotateAt: 75 },
    identity: { displayName: "Bingo" },
    machines: [
      { id: "", rawId: "local", name: "本机 Hub", alias: "", local: true, hub: false, online: true, agents: ["claude", "codex", "agy"] },
      { id: "gpu-box", rawId: "gpu-box", name: "GPU 开发机", alias: "GPU 开发机", local: false, hub: false, online: true, agents: ["claude", "codex"] },
      { id: "hub-only", rawId: "hub-only", name: "Relay Hub", local: false, hub: true, online: true, agents: [] },
    ],
    allPens: [{ key: "t1", title: "测试话题", state: "idle", entries: [], agents: [], attentionCards: [], reviewCards: [] }],
    meadowTopics: [{ key: "t1", title: "测试话题", state: "idle" }],
    barnTopics: [],
    liveAgents: [],
    counts: {},
  };

  const actions = {
    fetchHubSettings: async () => ({ settings: { worker_machine: "", worker_kind: "claude", worker_model: "", worker_effort: "" } }),
    fetchModelsCatalog: async (kind, machine) => {
      modelCalls.push({ kind, machine });
      if (kind === "codex") {
        return {
          default: "gpt-5.4",
          default_effort: "high",
          models: [
            { id: "gpt-5.4", label: "GPT-5.4", efforts: ["low", "medium", "high", "xhigh"] },
            { id: "gpt-5.3-codex", label: "GPT-5.3 Codex", efforts: ["medium", "high"] },
          ],
          efforts: ["low", "medium", "high", "xhigh"],
        };
      }
      return {
        default: "claude-opus-4-6",
        default_effort: "high",
        models: [
          { id: "claude-opus-4-6", label: "Claude Opus 4.6", efforts: ["low", "medium", "high", "max"] },
          { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", efforts: ["low", "medium", "high"] },
        ],
        efforts: ["low", "medium", "high", "max"],
      };
    },
    fetchAgentPlugins: async () => ({ plugins: [{ id: "custom-acp", label: "Custom ACP", installed: true, protocol: "acp" }] }),
    whistleSay: async (_ev, payload) => { sentCalls.push(payload); return { ok: true, id: "e99" }; },
    directSpawn: async (_ev, payload) => { spawnCalls.push(payload); return { ok: true }; },
  };

  const doc = {
    activeElement: null,
    createElement: (tag) => makeMockNode(tag, doc),
    createElementNS: (_ns, tag) => makeMockNode(tag, doc),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t ?? ""), children: [], parentNode: null }),
    getElementById: () => null,
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
  };
  try {
    globalThis.document = doc;
    globalThis.window = { innerWidth: 1280, innerHeight: 720, addEventListener() {}, removeEventListener() {} };
    const stage = makeMockNode("div", doc);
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
      actions,
      toast: () => {},
    });

    // A. Whistle bottom-center composer
    drw.open("whistle", "", { tab: "say" });
    await new Promise((r) => setTimeout(r, 15));

    const wPill = bodyEl.querySelector(".dispatch-pill");
    const wControls = bodyEl.querySelector(".dispatch-controls");
    const wReset = bodyEl.querySelector(".dispatch-reset");
    const wMach = bodyEl.querySelector(".dispatch-machine");
    const wKind = bodyEl.querySelector(".dispatch-kind");
    const wMod = bodyEl.querySelector(".dispatch-model");
    const wEff = bodyEl.querySelector(".dispatch-effort");
    assert.ok(wPill && wControls && wReset && wMach && wKind && wMod && wEff);
    assert.equal(wControls.hidden, true, "starts collapsed");
    assert.equal(wPill.querySelector(".dp-lbl").textContent, "派活 · 默认");
    // Hub-only machine filtered out: only local + gpu-box
    assert.deepEqual(wMach.children.map((o) => o.value), ["", "gpu-box"]);
    // ACP plugin dynamically appended to kind select
    assert.ok(wKind.children.some((o) => o.value === "custom-acp"), "dynamic ACP plugin appended");
    // Dynamic model catalog loaded (zero hardcoded)
    assert.ok(wMod.children.some((o) => o.value === "claude-opus-4-6"));

    // Expand -> select remote machine + codex + gpt-5.4 + xhigh
    wPill.click();
    assert.equal(wControls.hidden, false);
    assert.equal(wPill.getAttribute("aria-expanded"), "true");

    wMach.value = "gpu-box";
    wMach.dispatchEvent({ type: "change" });
    wKind.value = "codex";
    wKind.dispatchEvent({ type: "change" });
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(wMod.children.some((o) => o.value === "gpt-5.4"), "switching engine dynamically fetches codex models");

    wMod.value = "gpt-5.4";
    wMod.dispatchEvent({ type: "change" });
    wEff.value = "xhigh";
    wEff.dispatchEvent({ type: "change" });
    assert.equal(wReset.hidden, false, "恢复默认 visible once overridden");

    // Escape collapses dispatch bar first instead of closing whistle popover
    const wTa = bodyEl.querySelector(".whistle-textarea");
    wTa.dispatchEvent({ type: "keydown", key: "Escape", isTrusted: true });
    assert.equal(drw.isOpen(), true, "First Escape collapses dispatch bar without closing whistle");
    assert.equal(wControls.hidden, true);
    assert.ok(wPill.querySelector(".dp-lbl").textContent.includes("GPU 开发机"));
    assert.ok(wPill.querySelector(".dp-lbl").textContent.includes("Codex"));
    assert.ok(wPill.querySelector(".dp-lbl").textContent.includes("GPT-5.4"));

    // Submit message carries exact { machine, kind, model, effort }
    wTa.value = "在 GPU 开发机上跑基准测试";
    wTa.dispatchEvent({ type: "input" });
    bodyEl.querySelector(".whistle-send-btn").click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(sentCalls.length, 1);
    assert.equal(sentCalls[0].machine, "gpu-box");
    assert.equal(sentCalls[0].kind, "codex");
    assert.equal(sentCalls[0].model, "gpt-5.4");
    assert.equal(sentCalls[0].effort, "xhigh");

    // Reset button restores defaults
    wReset.click();
    assert.equal(wReset.hidden, true);
    assert.equal(wPill.querySelector(".dp-lbl").textContent, "派活 · 默认");

    // B. Topic Detail Drawer composer (.reply-composer.reply-cbox)
    drw.open("topic", "t1", { anchor: { x: 500, y: 300 } });
    await new Promise((r) => setTimeout(r, 15));

    const rForm = footEl.querySelector(".reply-composer");
    assert.ok(rForm && rForm.classList.contains("reply-cbox"), "Topic detail composer uses 1:1 Collie .reply-cbox");
    assert.ok(rForm.querySelector(".reply-cbar"), "Topic detail composer renders .reply-cbar toolbar");
    assert.equal(rForm.querySelector(".reply-attach-btn").querySelector("svg").getAttribute("width"), "18");
    assert.equal(rForm.querySelector(".reply-send-btn").querySelector("svg").getAttribute("width"), "17");

    const rPill = rForm.querySelector(".dispatch-pill");
    const rMach = rForm.querySelector(".dispatch-machine");
    const rKind = rForm.querySelector(".dispatch-kind");
    const rMod = rForm.querySelector(".dispatch-model");
    assert.ok(rPill && rMach && rKind && rMod);
    rPill.click();
    rMach.value = "gpu-box";
    rMach.dispatchEvent({ type: "change" });
    rKind.value = "codex";
    rKind.dispatchEvent({ type: "change" });
    await new Promise((r) => setTimeout(r, 15));
    rMod.value = "gpt-5.3-codex";
    rMod.dispatchEvent({ type: "change" });

    const rTa = rForm.querySelector(".reply-textarea");
    rTa.value = "用 GPT-5.3 Codex 跟进这个话题";
    rForm.querySelector(".reply-send-btn").click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(sentCalls.length, 2);
    assert.equal(sentCalls[1].topic, "测试话题");
    assert.equal(sentCalls[1].machine, "gpu-box");
    assert.equal(sentCalls[1].kind, "codex");
    assert.equal(sentCalls[1].model, "gpt-5.3-codex");

    // C. Direct Spawn form dynamically populates model/effort and forwards them
    drw.open("whistle", "", { tab: "spawn" });
    await new Promise((r) => setTimeout(r, 15));
    const spawnSels = bodyEl.querySelectorAll("select");
    assert.equal(spawnSels.length, 4, "Direct spawn form has machine, kind, model, effort selects");
    const [, spKind, spMod, spEff] = spawnSels;
    spKind.value = "codex";
    spKind.dispatchEvent({ type: "change" });
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(spMod.children.some((o) => o.value === "gpt-5.4"));
    spMod.value = "gpt-5.4";
    spMod.dispatchEvent({ type: "change" });
    spEff.value = "high";
    const spTa = bodyEl.querySelector(".reply-textarea");
    spTa.value = "直派执行全量回归";
    bodyEl.querySelector(".reply-send-btn").click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].kind, "codex");
    assert.equal(spawnCalls[0].model, "gpt-5.4");
    assert.equal(spawnCalls[0].effort, "high");
    assert.ok(modelCalls.length >= 3);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test("4. CSS contract aligns both whistle and topic detail drawer composers with Collie #super-composer", () => {
  const css = fs.readFileSync(path.join(ROOT, "static/style.css"), "utf8");
  assert.ok(css.includes(".reply-composer.reply-cbox"), "Topic detail composer styled as Collie .cbox");
  assert.ok(css.includes(".reply-cbar"), "Topic detail composer has Collie .cbar");
  assert.ok(css.includes(".popover-foot:has(.reply-cbox)"), "Topic drawer footer removes heavy grey box around .reply-cbox");
  assert.ok(css.includes(".dispatch-pill") && css.includes(".dispatch-controls") && css.includes(".dispatch-chip-select") && css.includes(".dispatch-reset"));
  assert.ok(
    /\.reply-cbar\s*>\s*\.reply-send-btn\s*\{[^}]*width:\s*32px;[^}]*height:\s*32px;[^}]*border-radius:\s*50%;/s.test(css),
    "Topic detail drawer send button matches Collie 32px circular .send button"
  );
});

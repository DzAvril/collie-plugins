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
    _focused: false,
    _scrolledIntoView: false,
    scrollTop: 0,
    clientHeight: 240,
    scrollHeight: 600,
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
      const payload = typeof ev === "string" ? { type, target: this, preventDefault() {}, stopPropagation() {} } : ev;
      for (const fn of list.slice()) fn(payload);
    },
    click() {
      this.dispatchEvent({ type: "click", isTrusted: true, target: this, preventDefault() {}, stopPropagation() {} });
    },
    focus() {
      this._focused = true;
    },
    scrollIntoView() {
      this._scrolledIntoView = true;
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
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    getBoundingClientRect() {
      return { left: 100, top: 100, right: 500, bottom: 520, width: 400, height: 420 };
    },
    querySelectorAll(sel) {
      const out = [];
      const parts = String(sel || "").split(",").map((s) => s.trim()).filter(Boolean);
      const matchesOne = (node, s) => {
        const attrMatches = [];
        let rest = s.replace(/\[([^\]]+)\]/g, (_, expr) => {
          const [k, v] = expr.split("=");
          attrMatches.push([k.trim(), v ? v.replace(/^["']|["']$/g, "") : null]);
          return "";
        });
        const tokens = rest.split(/\s+/).filter(Boolean);
        const last = tokens[tokens.length - 1] || "";
        const classTokens = last.split(".").filter(Boolean);
        const tagToken = last && !last.startsWith(".") ? classTokens.shift() : "";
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
  return el;
}

function createSandbox() {
  const docListeners = new Map();
  const fakeDoc = {
    hidden: false,
    documentElement: { clientWidth: 1280, clientHeight: 800 },
    createElement(tag) { return makeFakeElement(tag); },
    createElementNS(_ns, tag) { return makeFakeElement(tag); },
    createTextNode(t) { return { nodeType: 3, textContent: String(t ?? "") }; },
    createDocumentFragment() {
      return { _isFrag: true, children: [], appendChild(c) { this.children.push(c); return c; } };
    },
    getElementById() { return null; },
    addEventListener(ev, fn) {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
    removeEventListener() {},
  };
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb) => { cb(); return 1; },
    cancelAnimationFrame: () => {},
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
    URL: { createObjectURL: () => "blob:test", revokeObjectURL: () => {} },
    Event: class Event { constructor(type, opts) { this.type = type; Object.assign(this, opts); } },
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false }),
    innerWidth: 1280,
    innerHeight: 800,
    document: fakeDoc,
    window: null,
    localStorage: {
      _m: new Map(),
      getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
      setItem(k, v) { this._m.set(k, String(v)); },
      removeItem(k) { this._m.delete(k); },
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  loadScript("static/store.js", sandbox);
  loadScript("static/actions.js", sandbox);
  loadScript("static/drawer.js", sandbox);
  return sandbox;
}

test("drawer quote helpers: canQuoteMessageEntry, plainLine & formatWholeReplyQuoteText match Collie native", () => {
  const sb = createSandbox();
  const drawerApi = sb.ColliePastureDrawer;

  // 1. Only persisted main Agent replies (role === "collie" with non-empty id) show whole-message quote button
  assert.equal(drawerApi.canQuoteMessageEntry({ id: "e101", role: "collie", text: "ok" }), true);
  assert.equal(drawerApi.canQuoteMessageEntry({ id: "e102", role: "user", text: "hi" }), false);
  assert.equal(drawerApi.canQuoteMessageEntry({ id: "e103", role: "event", text: "started" }), false);
  assert.equal(drawerApi.canQuoteMessageEntry({ id: "   ", role: "collie", text: "unpersisted" }), false);
  assert.equal(drawerApi.canQuoteMessageEntry({ role: "collie", text: "missing id" }), false);
  assert.equal(drawerApi.canQuoteMessageEntry(null), false);

  // 2. plainLine strips Markdown syntax identically to Collie web/js/20-input-menus-boot.js
  const mdSample = [
    "## 部署结论",
    "> [!NOTE] 灰度已完成",
    "- **主 Agent** 已验证 [报告链接](https://example.com) 和 `config.yaml`",
    "- [x] 按 <kbd>Enter</kbd> 发送<br/>==重点标注==",
  ].join("\n");
  assert.equal(
    drawerApi.plainLine(mdSample),
    "部署结论 灰度已完成 主 Agent 已验证 报告链接 和 config.yaml 按 Enter 发送 重点标注"
  );

  // 3. formatWholeReplyQuoteText handles text, attachments, and empty fallback
  assert.equal(
    drawerApi.formatWholeReplyQuoteText({ text: "**方案 A** 已就绪\n- 预计耗时 5m" }),
    "方案 A 已就绪 预计耗时 5m"
  );
  assert.equal(
    drawerApi.formatWholeReplyQuoteText({ text: "", files: ["/tmp/shot.png"] }),
    "图片"
  );
  assert.equal(
    drawerApi.formatWholeReplyQuoteText({ text: "", files: ["/tmp/a.png", "/tmp/b.jpg"] }),
    "2 张图片"
  );
  assert.equal(
    drawerApi.formatWholeReplyQuoteText({ text: "", files: ["/tmp/report.pdf"] }),
    "附件"
  );
  assert.equal(
    drawerApi.formatWholeReplyQuoteText({ text: "   ", files: [] }),
    "主 Agent 回复"
  );
});

test("actions.buildSayPayload: whole-message quote sends re without quote_text & supports replyTo/reply_to alias", () => {
  const sb = createSandbox();
  const actions = sb.ColliePastureActions;

  const wholeQuote = actions.buildSayPayload({
    text: "就按方案 A 执行",
    topic: "Agent可视化办公室",
    re: "e501",
    clientMsgId: "cid-whole",
  });
  assert.deepEqual({ ...wholeQuote }, {
    text: "就按方案 A 执行",
    client_msg_id: "cid-whole",
    re: "e501",
    topic: "Agent可视化办公室",
  });
  assert.equal("quote_text" in wholeQuote, false, "Whole-message quote must NOT send quote_text");

  const viaReplyTo = actions.buildSayPayload({
    text: "同意",
    replyTo: "e502",
    clientMsgId: "cid-rt",
  });
  assert.equal(viaReplyTo.re, "e502");
  assert.equal("quote_text" in viaReplyTo, false);

  const viaSnake = actions.buildSayPayload({
    text: "同意",
    reply_to: "e503",
    clientMsgId: "cid-snake",
  });
  assert.equal(viaSnake.re, "e503");
});

test("Topic drawer E2E: quote main Agent reply, preview strip, cancel, topic switch, submit & re-badge render", async () => {
  const sb = createSandbox();
  const actionsApi = sb.ColliePastureActions;
  const drawerApi = sb.ColliePastureDrawer;

  const root = makeFakeElement("aside");
  const titleEl = makeFakeElement("div");
  const subEl = makeFakeElement("div");
  const headExtraEl = makeFakeElement("div");
  const bodyEl = makeFakeElement("div");
  const footEl = makeFakeElement("div");
  const closeBtn = makeFakeElement("button");
  const stageEl = makeFakeElement("div");

  const now = Date.now();
  const topicA = {
    key: "Agent可视化办公室",
    title: "Agent可视化办公室",
    isFreePasture: false,
    state: "active",
    stateLabel: "活跃",
    latestAt: now,
    entries: [
      { id: "e200", role: "user", text: "帮我查一下抽屉样式", at: now - 120000, topic: "Agent可视化办公室" },
      { id: "e201", role: "collie", text: "**已排查**：主 Agent 抽屉支持引用回复。", at: now - 60000, topic: "Agent可视化办公室" },
      { id: "e202", role: "event", text: "worker spawned", at: now - 30000, topic: "Agent可视化办公室" },
      { id: "", role: "collie", text: "无 ID 的临时消息", at: now - 20000, topic: "Agent可视化办公室" },
      {
        id: "e203",
        role: "user",
        text: "收到，按这个来",
        at: now - 10000,
        topic: "Agent可视化办公室",
        re: { entry: "e201", who: "Collie", text: "**已排查**：主 Agent 抽屉支持引用回复。" },
      },
      { id: "e204", role: "collie", text: "第二条主 Agent 回复，准备验证。", at: now - 5000, topic: "Agent可视化办公室" },
    ],
    attentionCards: [],
    reviewCards: [],
    agents: [],
  };
  const topicB = {
    key: "另一个话题",
    title: "另一个话题",
    isFreePasture: false,
    state: "active",
    stateLabel: "活跃",
    latestAt: now,
    entries: [
      { id: "e301", role: "collie", text: "话题 B 的回复", at: now - 1000, topic: "另一个话题" },
    ],
    attentionCards: [],
    reviewCards: [],
    agents: [],
  };

  const model = {
    identity: { name: "Collie" },
    allPens: [topicA, topicB],
    pens: [topicA, topicB],
    liveAgents: [],
    machines: [],
    attention: [],
    review: [],
    timers: [],
  };

  const store = {
    getModel: () => model,
    formatDuration: () => "1m",
    isTopicHydrated: () => true,
    getTopicHistoryMeta: () => ({ hasMore: false, loading: false }),
    setOpenTopicKey: () => {},
  };

  const sayCalls = [];
  let failNextSay = false;
  const actions = {
    whistleSay: async (_ev, params) => {
      if (failNextSay) {
        failNextSay = false;
        throw new Error("network boom");
      }
      const payload = actionsApi.buildSayPayload(params);
      sayCalls.push({ params, payload });
      return { ok: true };
    },
  };

  const drawer = drawerApi.createDrawer({
    root,
    titleEl,
    subEl,
    extraEl: headExtraEl,
    bodyEl,
    footEl,
    closeBtn,
    stageEl,
    store,
    actions,
    toast: () => {},
  });

  drawer.open("topic", topicA.key);

  const msgs = bodyEl.querySelectorAll(".chat-msg");
  assert.equal(msgs.length, 6, "All 6 entries rendered");

  // 1. Only persisted role==="collie" entries (e201, e204) have .re-btn[data-re]
  assert.equal(msgs[0].querySelector(".re-btn"), null, "User message must not render .re-btn");
  const reBtn1 = msgs[1].querySelector(".re-btn[data-re]");
  assert.ok(reBtn1, "Main Agent reply e201 must render .re-btn");
  assert.equal(reBtn1.dataset.re, "e201");
  assert.equal(msgs[2].querySelector(".re-btn"), null, "Event message must not render .re-btn");
  assert.equal(msgs[3].querySelector(".re-btn"), null, "Collie message without entry id must not render .re-btn");
  assert.equal(msgs[4].querySelector(".re-btn"), null, "User reply e203 must not render .re-btn");
  const reBtn2 = msgs[5].querySelector(".re-btn[data-re]");
  assert.ok(reBtn2, "Main Agent reply e204 must render .re-btn");
  assert.equal(reBtn2.dataset.re, "e204");

  // 2. Sent whole-message quote (e203 quoting e201) renders .chat-msg-re without .is-excerpt and jumps on click
  const wholeReBadge = msgs[4].querySelector(".chat-msg-re");
  assert.ok(wholeReBadge, "Whole-message quote e.re must render .chat-msg-re");
  assert.equal(wholeReBadge.classList.contains("is-excerpt"), false, "Non-excerpt quote must not have .is-excerpt");
  assert.equal(wholeReBadge.querySelector(".re-who").textContent, "Collie");
  assert.equal(wholeReBadge.querySelector(".re-snip").textContent, "已排查：主 Agent 抽屉支持引用回复。");
  wholeReBadge.click();
  assert.equal(msgs[1]._scrolledIntoView, true, "Clicking .chat-msg-re scrolls referenced entry into view");

  // 3. Clicking .re-btn on e201 displays .re-draft preview strip, highlights message & focuses input
  const reDraftEl = footEl.querySelector(".re-draft");
  const reDraftWhoEl = reDraftEl.querySelector(".re-who");
  const reDraftTextEl = reDraftEl.querySelector(".re-t");
  const reDraftCancelBtn = reDraftEl.querySelector(".re-cancel");
  const replyInput = footEl.querySelector(".reply-textarea");
  const replyForm = footEl.querySelector(".reply-composer");

  assert.equal(reDraftEl.hidden, true, ".re-draft starts hidden");
  reBtn1.click();
  assert.equal(reDraftEl.hidden, false, ".re-draft visible after clicking .re-btn");
  assert.equal(reDraftEl.classList.contains("is-excerpt"), false, "Whole-message quote preview does not use .is-excerpt");
  assert.equal(reDraftWhoEl.textContent, "Collie");
  assert.equal(reDraftTextEl.textContent, "已排查：主 Agent 抽屉支持引用回复。");
  assert.equal(msgs[1].classList.contains("is-quoting"), true);
  assert.equal(reBtn1.getAttribute("aria-pressed"), "true");
  assert.equal(replyInput._focused, true);

  // 4. Clicking .re-btn on e204 switches target cleanly
  reBtn2.click();
  assert.equal(drawer.getReplyQuote().entry, "e204");
  assert.equal(drawer.getReplyQuote().excerpt, false);
  assert.equal(msgs[1].classList.contains("is-quoting"), false);
  assert.equal(reBtn1.getAttribute("aria-pressed"), "false");
  assert.equal(msgs[5].classList.contains("is-quoting"), true);
  assert.equal(reBtn2.getAttribute("aria-pressed"), "true");
  assert.equal(reDraftTextEl.textContent, "第二条主 Agent 回复，准备验证。");

  // 5. Clicking cancel (×) clears quote & highlight
  reDraftCancelBtn.click();
  assert.equal(drawer.getReplyQuote(), null);
  assert.equal(reDraftEl.hidden, true);
  assert.equal(msgs[5].classList.contains("is-quoting"), false);
  assert.equal(reBtn2.getAttribute("aria-pressed"), "false");

  // 6. Pressing Escape in replyInput cancels quote
  reBtn1.click();
  assert.equal(drawer.getReplyQuote().entry, "e201");
  replyInput.dispatchEvent({ type: "keydown", key: "Escape", isComposing: false, keyCode: 27, preventDefault() {}, stopPropagation() {} });
  assert.equal(drawer.getReplyQuote(), null);
  assert.equal(reDraftEl.hidden, true);

  // 7. Failed submit preserves quote; successful submit sends exact Collie payload (re without quote_text) & clears quote
  reBtn1.click();
  replyInput.value = "确认按这个方案修改";
  failNextSay = true;
  replyForm.dispatchEvent({ type: "submit", isTrusted: true, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(drawer.getReplyQuote()?.entry, "e201", "Failed send must preserve active quote");
  assert.equal(reDraftEl.hidden, false);

  replyForm.dispatchEvent({ type: "submit", isTrusted: true, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sayCalls.length, 1);
  assert.equal(sayCalls[0].payload.re, "e201");
  assert.equal("quote_text" in sayCalls[0].payload, false, "Whole-message quote submit must NOT send quote_text");
  assert.equal(sayCalls[0].payload.topic, "Agent可视化办公室");
  assert.equal(sayCalls[0].payload.text, "确认按这个方案修改");
  assert.equal(drawer.getReplyQuote(), null, "Successful submit clears active quote");
  assert.equal(reDraftEl.hidden, true);

  // 8. Switching topic automatically clears active quote
  reBtn2.click();
  assert.equal(drawer.getReplyQuote()?.entry, "e204");
  drawer.open("topic", topicB.key);
  assert.equal(drawer.getReplyQuote(), null, "Switching topic must clear active quote");
  assert.equal(footEl.querySelector(".re-draft").hidden, true);

  // 9. Closing drawer clears active quote
  bodyEl.querySelector(".re-btn[data-re]").click();
  assert.equal(drawer.getReplyQuote()?.entry, "e301");
  drawer.close();
  assert.equal(drawer.getReplyQuote(), null, "Closing drawer must clear active quote");
});

test("style.css uses theme CSS variables for quote actions and preview strip", () => {
  const css = fs.readFileSync(path.join(ROOT, "static/style.css"), "utf8");
  assert.ok(css.includes(".chat-msg-acts"), "style.css defines .chat-msg-acts");
  assert.ok(css.includes(".chat-msg-act"), "style.css defines .chat-msg-act");
  assert.ok(css.includes(".chat-msg.is-quoting"), "style.css defines .chat-msg.is-quoting");
  assert.ok(css.includes(".chat-msg-re.is-excerpt"), "style.css defines .chat-msg-re.is-excerpt");
  assert.ok(css.includes(".re-draft"), "style.css defines .re-draft");
});

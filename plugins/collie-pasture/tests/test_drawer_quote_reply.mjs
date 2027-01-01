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
        if (!node || !node.tagName || !node.classList) return false;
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

  // Structural credential-heuristic elimination (Neon R2): the JS-only composer
  // is a <div role="group"> with a type=button send control — never a real
  // <form> + submit button that the iCloud Passwords extension classifies as login.
  assert.equal(replyForm.tagName, "DIV", "reply composer must not be a <form>");
  assert.equal(replyForm.getAttribute("role"), "group", "composer exposes group role");
  const composerButtons = replyForm.querySelectorAll("button");
  assert.ok(composerButtons.length > 0, "composer renders action buttons");
  assert.ok(!composerButtons.some((b) => b.type === "submit"),
    "no button keeps the submit type (form heuristic removed)");
  const replySendBtn = replyForm.querySelector(".reply-send-btn");
  assert.ok(replySendBtn, "reply send button rendered");
  assert.equal(replySendBtn.type, "button", "send button is type=button");
  for (const [attr, value] of [
    ["name", "reply"],
    ["autocomplete", "off"],
    ["data-1p-ignore", "true"],
    ["data-lpignore", "true"],
    ["data-bwignore", "true"],
    ["data-form-type", "other"],
  ]) {
    assert.equal(replyInput.getAttribute(attr), value, `reply textarea ${attr}=${value}`);
  }
  // Static placeholder must not embed the dynamic topic title (Code/Token/Key triggers).
  assert.equal(replyInput.placeholder, "输入回复…（可贴图）");
  assert.ok(!replyInput.placeholder.includes("SeedCode"),
    "placeholder must not contain the dynamic topic name");
  const composerInputs = replyForm.querySelectorAll("input");
  assert.ok(!composerInputs.some((node) => node.type === "password"),
    "reply composer must not contain any password-type input");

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
  replyForm.querySelector(".reply-send-btn").dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(drawer.getReplyQuote()?.entry, "e201", "Failed send must preserve active quote");
  assert.equal(reDraftEl.hidden, false);

  replyForm.querySelector(".reply-send-btn").dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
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

test("style.css and index.html align selection-quote UI tokens, capsule, touch bar, selection wash & re-tail with Collie native", () => {
  const html = fs.readFileSync(path.join(ROOT, "static/index.html"), "utf8");
  const css = fs.readFileSync(path.join(ROOT, "static/style.css"), "utf8");
  assert.ok(html.includes('id="sel-quote-pop" class="sel-quote-pop" role="toolbar"'), "index.html #sel-quote-pop uses role=toolbar");
  assert.ok(css.includes(".chat-msg-acts"), "style.css defines .chat-msg-acts");
  assert.ok(css.includes(".chat-msg-act"), "style.css defines .chat-msg-act");
  assert.ok(css.includes(".chat-msg.is-quoting"), "style.css defines .chat-msg.is-quoting");
  assert.ok(css.includes(".chat-msg-re.is-excerpt"), "style.css defines .chat-msg-re.is-excerpt");
  assert.ok(css.includes(".chat-msg-re .re-tail"), "style.css defines clickable .chat-msg-re .re-tail chevron");
  assert.ok(css.includes(".chat-msg-body ::selection"), "style.css defines restrained ::selection wash");
  assert.ok(css.includes(".re-draft"), "style.css defines .re-draft");
  assert.ok(css.includes(".re-draft .re-topic"), "style.css defines .re-draft .re-topic chip");
  assert.ok(css.includes(":root[data-theme=\"dark\"] .sel-quote-pop"), "style.css styles dark-mode .sel-quote-pop ink capsule");
  assert.ok(css.includes(".sel-quote-bar .sqb-lbl-short"), "style.css supports narrow touch .sqb-lbl-short label");
  assert.ok(css.includes("min-block-size: 46px"), "style.css enforces 46px touch bar hit height");
});

function makeClosestAwareElement(tag, className = "") {
  const el = makeFakeElement(tag);
  el.nodeType = 1;
  Object.defineProperty(el, "parentElement", { get() { return this.parentNode; }, configurable: true });
  Object.defineProperty(el, "childNodes", { get() { return this.children; }, configurable: true });
  Object.defineProperty(el, "lastChild", { get() { return this.children[this.children.length - 1] || null; }, configurable: true });
  if (className) el.className = className;
  el.closest = function closest(selector) {
    const parts = String(selector || "").split(",").map((s) => s.trim()).filter(Boolean);
    const matchesSimple = (node, simple) => {
      if (!node || !node.tagName) return false;
      const attrMatches = [];
      const rest = simple.replace(/\[([^\]]+)\]/g, (_, expr) => {
        const [k, v] = expr.split("=");
        attrMatches.push([k.trim(), v ? v.replace(/^["']|["']$/g, "") : null]);
        return "";
      });
      const classTokens = rest.split(".").filter(Boolean);
      const tagToken = rest && !rest.startsWith(".") ? classTokens.shift() : "";
      if (tagToken && node.tagName.toLowerCase() !== tagToken.toLowerCase()) return false;
      for (const c of classTokens) {
        if (!node.classList?.contains?.(c)) return false;
      }
      for (const [ak, av] of attrMatches) {
        let actual = node.getAttribute?.(ak) ?? null;
        if (actual === null && ak.startsWith("data-")) {
          const camel = ak.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          if (node.dataset && camel in node.dataset) actual = String(node.dataset[camel]);
        }
        if (actual === null) return false;
        if (av !== null && actual !== av) return false;
      }
      return true;
    };
    const matchesComplex = (node, sel) => {
      const chain = sel.split(/\s+/).filter(Boolean);
      if (!chain.length) return false;
      if (!matchesSimple(node, chain[chain.length - 1])) return false;
      let ancestor = node.parentNode;
      for (let i = chain.length - 2; i >= 0; i--) {
        while (ancestor && !matchesSimple(ancestor, chain[i])) {
          ancestor = ancestor.parentNode;
        }
        if (!ancestor) return false;
        ancestor = ancestor.parentNode;
      }
      return true;
    };
    let cur = this;
    while (cur) {
      if (parts.some((p) => matchesComplex(cur, p))) return cur;
      cur = cur.parentNode;
    }
    return null;
  };
  el.remove = function remove() {
    if (this.parentNode && Array.isArray(this.parentNode.children)) {
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
    }
    this.parentNode = null;
  };
  return el;
}

function createInteractiveSandbox({ coarsePointer = false } = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const idMap = new Map();
  const selQuotePop = makeClosestAwareElement("div", "sel-quote-pop");
  selQuotePop.id = "sel-quote-pop";
  selQuotePop.offsetWidth = 104;
  selQuotePop.offsetHeight = 36;
  const selQuoteBtn = makeClosestAwareElement("button", "sel-quote-btn");
  selQuoteBtn.id = "sel-quote-btn";
  selQuotePop.appendChild(selQuoteBtn);
  idMap.set("sel-quote-pop", selQuotePop);
  idMap.set("sel-quote-btn", selQuoteBtn);

  const searchModal = makeClosestAwareElement("div", "pasture-search hidden");
  searchModal.id = "search-modal";
  idMap.set("search-modal", searchModal);
  const settingsModal = makeClosestAwareElement("div", "settings-backdrop hidden");
  settingsModal.id = "settings-modal";
  idMap.set("settings-modal", settingsModal);

  let currentSelection = null;
  const fakeDoc = {
    hidden: false,
    activeElement: null,
    body: makeClosestAwareElement("body"),
    documentElement: { clientWidth: 1280, clientHeight: 800 },
    createElement(tag) { return makeClosestAwareElement(tag); },
    createElementNS(_ns, tag) { return makeClosestAwareElement(tag); },
    createTextNode(t) {
      return {
        nodeType: 3,
        textContent: String(t ?? ""),
        parentNode: null,
        get parentElement() { return this.parentNode; },
      };
    },
    createDocumentFragment() {
      return { _isFrag: true, children: [], appendChild(c) { this.children.push(c); return c; } };
    },
    getElementById(id) { return idMap.get(id) || null; },
    querySelector() { return null; },
    addEventListener(ev, fn) {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
    removeEventListener(ev, fn) {
      const list = docListeners.get(ev);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatch(ev) {
      const type = typeof ev === "string" ? ev : ev.type;
      const payload = typeof ev === "string"
        ? { type, target: null, preventDefault() {}, stopPropagation() {} }
        : { preventDefault() {}, stopPropagation() {}, ...ev };
      for (const fn of (docListeners.get(type) || []).slice()) fn(payload);
    },
  };

  let nowMs = 1000;
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    performance: { now: () => nowMs },
    advanceTime: (ms) => { nowMs += ms; },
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
    addEventListener(ev, fn) {
      if (!winListeners.has(ev)) winListeners.set(ev, []);
      winListeners.get(ev).push(fn);
    },
    removeEventListener(ev, fn) {
      const list = winListeners.get(ev);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    getSelection: () => currentSelection,
    setSelection: (sel) => { currentSelection = sel; },
    matchMedia: (q) => ({ matches: Boolean(coarsePointer && (q.includes("pointer: coarse") || q.includes("hover: none"))) }),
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
    _selQuotePop: selQuotePop,
    _selQuoteBtn: selQuoteBtn,
    _searchModal: searchModal,
    _settingsModal: settingsModal,
    _docListeners: docListeners,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  loadScript("static/store.js", sandbox);
  loadScript("static/actions.js", sandbox);
  loadScript("static/drawer.js", sandbox);
  return sandbox;
}

function makeFakeSelection({ text, startNode, endNode, rect, collapsed = false }) {
  const box = rect || { left: 260, top: 240, right: 420, bottom: 260, width: 160, height: 20 };
  let removed = false;
  const range = {
    startContainer: startNode,
    endContainer: endNode || startNode,
    startOffset: 0,
    endOffset: 1,
    commonAncestorContainer: startNode,
    getBoundingClientRect: () => box,
    getClientRects: () => [box],
    cloneRange() { return { ...this }; },
  };
  return {
    get isCollapsed() { return Boolean(collapsed || removed); },
    get rangeCount() { return (collapsed || removed) ? 0 : 1; },
    anchorNode: startNode,
    toString: () => (removed ? "" : String(text || "")),
    getRangeAt: () => range,
    removeAllRanges() { removed = true; },
    wasCleared: () => removed,
  };
}

test("selection-quote pure rules: exclusions (code/table/mermaid/src-badge/workers/suggest), rune bounds, cloning & anti-overflow positioning", () => {
  const sb = createInteractiveSandbox();
  const drawerApi = sb.ColliePastureDrawer;

  // 1. cleanSelectionQuoteText caps at 300 Unicode code points & collapses whitespace/control chars
  assert.equal(drawerApi.cleanSelectionQuoteText("  hello\r\n\t\x07world  "), "hello world");
  const longText = "中".repeat(320);
  const cleaned = drawerApi.cleanSelectionQuoteText(longText);
  assert.equal(Array.from(cleaned).length, 300);
  assert.ok(cleaned.endsWith("…"));

  // 2. computeSelectionPopPosition flips bottom near top edge & clamps left/right & hides when scrolled out
  const topFit = drawerApi.computeSelectionPopPosition({
    rect: { left: 300, top: 220, right: 420, bottom: 240, width: 120, height: 20 },
    scrollRect: { top: 80, bottom: 600 },
    popW: 104,
    popH: 36,
    viewW: 1280,
    viewH: 800,
  });
  assert.equal(topFit.placement, "top");
  assert.equal(topFit.top, 220 - 36 - 8);

  const flipBottom = drawerApi.computeSelectionPopPosition({
    rect: { left: 10, top: 90, right: 60, bottom: 110, width: 50, height: 20 },
    scrollRect: { top: 80, bottom: 600 },
    popW: 104,
    popH: 36,
    viewW: 1280,
    viewH: 800,
  });
  assert.equal(flipBottom.placement, "bottom");
  assert.equal(flipBottom.top, 110 + 8);
  assert.equal(flipBottom.left, 12, "clamps to left viewport pad");

  const rightClamp = drawerApi.computeSelectionPopPosition({
    rect: { left: 1240, top: 220, right: 1270, bottom: 240, width: 30, height: 20 },
    scrollRect: { top: 80, bottom: 600 },
    popW: 104,
    popH: 36,
    viewW: 1280,
    viewH: 800,
  });
  assert.equal(rightClamp.left, 1280 - 104 - 12, "clamps to right viewport pad");

  const scrolledOut = drawerApi.computeSelectionPopPosition({
    rect: { left: 200, top: 20, right: 320, bottom: 40, width: 120, height: 20 },
    scrollRect: { top: 80, bottom: 600 },
    popW: 104,
    popH: 36,
    viewW: 1280,
    viewH: 800,
  });
  assert.equal(scrolledOut, null, "returns null when selection rect is outside scrollRect");

  // 3. resolveSelectionQuoteTarget rejects excluded markdown/message chrome, single-rune, cross-msg, media-only & open modals
  const feed = makeClosestAwareElement("div", "chat-feed");
  const msgA = makeClosestAwareElement("div", "chat-msg");
  msgA.dataset.entryId = "e1";
  const bodyA = makeClosestAwareElement("div", "chat-msg-body");
  const paraA = makeClosestAwareElement("p");
  const codeHead = makeClosestAwareElement("div", "md-code-head");
  const codeLang = makeClosestAwareElement("div", "md-code-lang");
  codeHead.appendChild(codeLang);
  const srcBadge = makeClosestAwareElement("span", "src-badge");
  bodyA.append(paraA, codeHead, srcBadge);
  msgA.appendChild(bodyA);

  const msgB = makeClosestAwareElement("div", "chat-msg user");
  msgB.dataset.entryId = "e2";
  const bodyB = makeClosestAwareElement("div", "chat-msg-body");
  const paraB = makeClosestAwareElement("p");
  bodyB.appendChild(paraB);
  msgB.appendChild(bodyB);

  const msgMedia = makeClosestAwareElement("div", "chat-msg is-media-only");
  msgMedia.dataset.entryId = "e3";
  const bodyMedia = makeClosestAwareElement("div", "chat-msg-body");
  msgMedia.appendChild(bodyMedia);

  feed.append(msgA, msgB, msgMedia);
  const entries = [
    { id: "e1", role: "collie", text: "缓存阈值设为 256MB", topic: "缓存优化" },
    { id: "e2", role: "user", text: "确认这个阈值", topic: "缓存优化" },
    { id: "e3", role: "collie", text: "", topic: "缓存优化" },
  ];

  // Valid collie excerpt
  const okCollie = drawerApi.resolveSelectionQuoteTarget({
    selection: makeFakeSelection({ text: "256MB", startNode: paraA }),
    feedEl: feed,
    entries,
    petName: "边牧",
    topicTitle: "缓存优化",
    isOpen: true,
  });
  assert.equal(okCollie?.entryId, "e1");
  assert.equal(okCollie?.who, "边牧");
  assert.equal(okCollie?.excerpt, "256MB");

  // Valid user excerpt
  const okUser = drawerApi.resolveSelectionQuoteTarget({
    selection: makeFakeSelection({ text: "确认这个", startNode: paraB }),
    feedEl: feed,
    entries,
    petName: "边牧",
    topicTitle: "缓存优化",
    isOpen: true,
  });
  assert.equal(okUser?.entryId, "e2");
  assert.equal(okUser?.who, "你");

  // Rejects < 2 runes, code header chrome, src-badge, cross-message, media-only, modal open
  assert.equal(drawerApi.resolveSelectionQuoteTarget({
    selection: makeFakeSelection({ text: "好", startNode: paraA }),
    feedEl: feed, entries, isOpen: true,
  }), null, "rejects 1-rune selection");
  assert.equal(drawerApi.resolveSelectionQuoteTarget({
    selection: makeFakeSelection({ text: "python", startNode: codeLang }),
    feedEl: feed, entries, isOpen: true,
  }), null, "rejects .md-code-head/.md-code-lang selection");
  assert.equal(drawerApi.resolveSelectionQuoteTarget({
    selection: makeFakeSelection({ text: "Swarm", startNode: srcBadge }),
    feedEl: feed, entries, isOpen: true,
  }), null, "rejects .src-badge selection");
  assert.equal(drawerApi.resolveSelectionQuoteTarget({
    selection: makeFakeSelection({ text: "跨消息文本", startNode: paraA, endNode: paraB }),
    feedEl: feed, entries, isOpen: true,
  }), null, "rejects cross-message selection");
  assert.equal(drawerApi.resolveSelectionQuoteTarget({
    selection: makeFakeSelection({ text: "图片描述", startNode: bodyMedia }),
    feedEl: feed, entries, isOpen: true,
  }), null, "rejects .is-media-only message");
  assert.equal(drawerApi.resolveSelectionQuoteTarget({
    selection: makeFakeSelection({ text: "256MB", startNode: paraA }),
    feedEl: feed, entries, isOpen: true, isModalOpen: true,
  }), null, "rejects selection while blocking modal is open");
});

test("Selection-quote E2E: desktop capsule, Escape dismiss, free-pasture topic chip/inheritance, SSE preserve & pinned drawer isolation", async () => {
  const sb = createInteractiveSandbox({ coarsePointer: false });
  const actionsApi = sb.ColliePastureActions;
  const drawerApi = sb.ColliePastureDrawer;

  const stageEl = makeClosestAwareElement("div", "stage-wrap");
  const root = makeClosestAwareElement("div", "popover");
  stageEl.appendChild(root);
  const titleEl = makeClosestAwareElement("div");
  const subEl = makeClosestAwareElement("div");
  const extraEl = makeClosestAwareElement("div");
  const bodyEl = makeClosestAwareElement("div", "popover-body");
  const footEl = makeClosestAwareElement("div", "popover-foot");
  const closeBtn = makeClosestAwareElement("button");
  const pinBtn = makeClosestAwareElement("button", "popover-pin");
  root.append(titleEl, subEl, extraEl, bodyEl, footEl, closeBtn, pinBtn);

  const now = Date.now();
  const topicA = {
    key: "性能调优",
    title: "性能调优",
    isFreePasture: false,
    state: "active",
    stateLabel: "活跃",
    latestAt: now,
    entries: [
      {
        id: "e901",
        role: "collie",
        text: "建议把 KV Cache 比例调到 0.85 并观察显存水位。",
        at: now - 50000,
        topic: "性能调优",
      },
      {
        id: "e902",
        role: "user",
        text: "收到，先灰度验证",
        at: now - 20000,
        topic: "性能调优",
        re: { entry: "e901", who: "Collie", text: "KV Cache 比例调到 0.85", excerpt: true },
      },
    ],
    attentionCards: [],
    reviewCards: [],
    agents: [],
  };
  const freePen = {
    key: "__free__",
    title: "自由放牧",
    isFreePasture: true,
    state: "active",
    stateLabel: "自由放牧",
    latestAt: now,
    entries: [
      { id: "e950", role: "collie", text: "这条来自告警排查的结论已同步。", at: now - 10000, topic: "告警排查" },
    ],
    attentionCards: [],
    reviewCards: [],
    agents: [],
  };

  let petName = "Collie";
  const model = {
    identity: { get name() { return petName; }, get displayName() { return petName; } },
    allPens: [topicA, freePen],
    pens: [topicA, freePen],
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
  const actions = {
    whistleSay: async (_ev, params) => {
      const payload = actionsApi.buildSayPayload(params);
      sayCalls.push(payload);
      return { ok: true };
    },
  };

  const drawer = drawerApi.createDrawer({
    root, titleEl, subEl, extraEl, bodyEl, footEl, closeBtn, pinBtn, stageEl, store, actions, toast: () => {},
  });

  // 1. Open topicA & verify rendered excerpt quote has .is-excerpt + .re-tail chevron
  drawer.open("topic", topicA.key);
  const msgs = bodyEl.querySelectorAll(".chat-msg");
  const excerptBadge = msgs[1].querySelector(".chat-msg-re.is-excerpt");
  assert.ok(excerptBadge, "sent excerpt quote renders .chat-msg-re.is-excerpt");
  assert.equal(excerptBadge.querySelector(".re-snip").textContent, "“KV Cache 比例调到 0.85”");
  assert.ok(excerptBadge.querySelector(".re-tail svg"), "clickable excerpt quote renders trailing .re-tail chevron");

  // 2. Highlight text in e901 -> floating desktop #sel-quote-pop opens & positions cleanly
  const bodyNode1 = msgs[0].querySelector(".chat-msg-body");
  const sel1 = makeFakeSelection({ text: "KV Cache 比例调到 0.85", startNode: bodyNode1 });
  sb.setSelection(sel1);
  sb.document.dispatch({ type: "mouseup", target: bodyNode1 });
  assert.equal(sb._selQuotePop.classList.contains("is-open"), true, "desktop #sel-quote-pop opens on selection");
  assert.equal(sb._selQuotePop.getAttribute("aria-hidden"), "false");
  assert.equal(sb._selQuoteBtn.getAttribute("tabindex"), "0");

  // 3. Escape dismisses floating capsule without re-opening for same selection
  sb.document.dispatch({ type: "keydown", key: "Escape", isComposing: false, keyCode: 27 });
  assert.equal(sb._selQuotePop.classList.contains("is-open"), false, "Escape dismisses #sel-quote-pop");
  sb.document.dispatch({ type: "selectionchange" });
  assert.equal(sb._selQuotePop.classList.contains("is-open"), false, "dismissedKey suppresses immediate reopen");

  // 4. New selection re-opens capsule; click quotes into .re-draft.is-excerpt & clears browser selection
  const sel2 = makeFakeSelection({ text: "观察显存水位", startNode: bodyNode1 });
  sb.setSelection(sel2);
  sb.document.dispatch({ type: "mouseup", target: bodyNode1 });
  assert.equal(sb._selQuotePop.classList.contains("is-open"), true);
  sb._selQuoteBtn.dispatchEvent({ type: "pointerdown", target: sb._selQuoteBtn, preventDefault() {}, stopPropagation() {} });
  sb._selQuoteBtn.click();
  assert.equal(sel2.wasCleared(), true, "clicking quote clears window selection");
  assert.equal(sb._selQuotePop.classList.contains("is-open"), false);
  assert.deepEqual({ ...drawer.getReplyQuote() }, {
    entry: "e901",
    role: "collie",
    who: "Collie",
    text: "观察显存水位",
    excerpt: true,
    topic: "性能调优",
    mode: "quote",
  });
  const reDraftEl = footEl.querySelector(".re-draft");
  assert.equal(reDraftEl.hidden, false);
  assert.equal(reDraftEl.classList.contains("is-excerpt"), true);
  assert.equal(reDraftEl.querySelector(".re-t").textContent, "“观察显存水位”");
  assert.equal(reDraftEl.querySelector(".re-topic").hidden, true, "same-topic drawer hides redundant .re-topic chip");

  // 5. Live SSE refresh preserves active excerpt quote AND updates pet name when skin changes
  petName = "马里奥";
  topicA.entries.push({ id: "e903", role: "collie", text: "补充日志已归档", at: now - 5000, topic: "性能调优" });
  drawer.refreshIfOpen();
  assert.equal(drawer.getReplyQuote()?.text, "观察显存水位", "SSE refresh preserves excerpt quote");
  assert.equal(reDraftEl.querySelector(".re-who").textContent, "马里奥", "SSE refresh syncs pet name in .re-draft");

  // 6. Submitting excerpt quote sends both re & quote_text
  const replyInput = footEl.querySelector(".reply-textarea");
  const replyForm = footEl.querySelector(".reply-composer");
  replyInput.value = "好的我来盯显存";
  replyForm.querySelector(".reply-send-btn").dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sayCalls.length, 1);
  assert.equal(sayCalls[0].re, "e901");
  assert.equal(sayCalls[0].quote_text, "观察显存水位");
  assert.equal(sayCalls[0].topic, "性能调优");

  // 7. Pin topicA, open freePen in primary drawer, select inside PINNED drawer -> primary does NOT steal/hide #sel-quote-pop!
  assert.equal(drawer.pinTopic(topicA.key), true);
  drawer.open("topic", freePen.key);
  const pinnedRoot = stageEl.children.find((ch) => ch !== root && ch.dataset?.pinnedTopic === topicA.key);
  assert.ok(pinnedRoot, "pinned drawer root mounted");
  const pinnedMsg = pinnedRoot.querySelector('.chat-msg[data-entry-id="e901"]');
  const pinnedBodyNode = pinnedMsg && pinnedMsg.querySelector(".chat-msg-body");
  assert.ok(pinnedBodyNode, "pinned drawer rendered e901");
  const selPinned = makeFakeSelection({ text: "把 KV Cache 比例", startNode: pinnedBodyNode });
  sb.setSelection(selPinned);
  sb.document.dispatch({ type: "mouseup", target: pinnedBodyNode });
  assert.equal(sb._selQuotePop.classList.contains("is-open"), true, "pinned drawer selection opens #sel-quote-pop without primary drawer hiding it");
  sb._selQuoteBtn.dispatchEvent({ type: "pointerdown", target: sb._selQuoteBtn, preventDefault() {}, stopPropagation() {} });
  sb._selQuoteBtn.click();
  assert.equal(drawer.getReplyQuote(), null, "primary drawer did NOT receive pinned drawer quote");
  const pinnedReDraft = pinnedRoot.querySelector(".re-draft");
  assert.equal(pinnedReDraft.hidden, false, "pinned drawer received excerpt quote");
  assert.equal(pinnedReDraft.querySelector(".re-t").textContent, "“把 KV Cache 比例”");

  // Destroying pinned drawer cleans up its document listeners cleanly
  const listenersBeforeClose = (sb._docListeners.get("selectionchange") || []).length;
  drawer.closePinnedTopic(topicA.key);
  const listenersAfterClose = (sb._docListeners.get("selectionchange") || []).length;
  assert.ok(listenersAfterClose < listenersBeforeClose, "closing pinned drawer removes its document selectionchange listener");

  // 8. Free pasture quoting an entry from "告警排查" displays .re-topic chip & inherits topic on submit
  const freeMsg = bodyEl.querySelector('.chat-msg[data-entry-id="e950"]');
  const freeBodyNode = freeMsg && freeMsg.querySelector(".chat-msg-body");
  const selFree = makeFakeSelection({ text: "告警排查的结论", startNode: freeBodyNode });
  sb.setSelection(selFree);
  sb.document.dispatch({ type: "mouseup", target: freeBodyNode });
  sb._selQuoteBtn.dispatchEvent({ type: "pointerdown", target: sb._selQuoteBtn, preventDefault() {}, stopPropagation() {} });
  sb._selQuoteBtn.click();
  const freeReDraft = footEl.querySelector(".re-draft");
  assert.equal(freeReDraft.querySelector(".re-topic").hidden, false, "free pasture shows .re-topic chip");
  assert.equal(freeReDraft.querySelector(".re-topic").textContent, "告警排查");
  footEl.querySelector(".reply-textarea").value = "继续跟进";
  footEl.querySelector(".reply-composer .reply-send-btn").dispatchEvent({ type: "click", isTrusted: true, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sayCalls.length, 2);
  assert.equal(sayCalls[1].re, "e950");
  assert.equal(sayCalls[1].quote_text, "告警排查的结论");
  assert.equal(sayCalls[1].topic, "告警排查", "free pasture inherits quoted entry topic on submit");

  // 9. Enter key still submits after the composer becomes a non-form div (no native form submit).
  const enterInput = footEl.querySelector(".reply-textarea");
  enterInput.value = "回车也要能发送";
  const enterEvt = {
    type: "keydown", key: "Enter", isTrusted: true, isComposing: false, keyCode: 13,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() {},
  };
  enterInput.dispatchEvent(enterEvt);
  assert.equal(enterEvt.defaultPrevented, true, "Enter prevents default native behavior");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sayCalls.length, 3, "Enter key submits the reply exactly once");
  assert.equal(sayCalls[2].text, "回车也要能发送");

  // 10. Re-entrancy guard: while the request is in flight, a second Enter (lock)
  // and OS key-repeat (ev.repeat guard) must not start another request; once the
  // request settles the composer is submit-able again.
  let gateResolve = null;
  let gatedCalls = 0;
  actions.whistleSay = async () => {
    gatedCalls += 1;
    await new Promise((resolve) => { gateResolve = resolve; });
    return { ok: true };
  };
  const concInput = footEl.querySelector(".reply-textarea");
  const pressEnter = (repeat) => concInput.dispatchEvent({
    type: "keydown", key: "Enter", isTrusted: true, isComposing: false, keyCode: 13,
    repeat: Boolean(repeat), defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; }, stopPropagation() {},
  });

  concInput.value = "在途请求测试";
  pressEnter(false); // first Enter acquires the lock and awaits the gate
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(gatedCalls, 1, "first Enter starts exactly one request");
  pressEnter(false); // second Enter while in flight: blocked by the lock
  pressEnter(true);  // held-key repeat: blocked by the ev.repeat guard
  assert.equal(gatedCalls, 1, "concurrent Enter/repeat must not duplicate the request");

  gateResolve(); // settle the in-flight request
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(gatedCalls, 1, "settling does not retroactively fire another request");

  concInput.value = "请求完成后再次提交";
  pressEnter(false); // lock released -> allowed again
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(gatedCalls, 2, "composer accepts a new submit after completion");
  gateResolve();
  await new Promise((r) => setTimeout(r, 10));
});

test("Touch-mode selection-quote (.sel-quote-bar): 800ms pendingTarget survives iOS/Android selection collapse & deduplicates touchend+click", async () => {
  const sb = createInteractiveSandbox({ coarsePointer: true });
  const drawerApi = sb.ColliePastureDrawer;

  const root = makeClosestAwareElement("div", "popover");
  const titleEl = makeClosestAwareElement("div");
  const subEl = makeClosestAwareElement("div");
  const extraEl = makeClosestAwareElement("div");
  const bodyEl = makeClosestAwareElement("div", "popover-body");
  const footEl = makeClosestAwareElement("div", "popover-foot");
  const closeBtn = makeClosestAwareElement("button");
  const stageEl = makeClosestAwareElement("div");
  stageEl.appendChild(root);

  const topic = {
    key: "移动端测试",
    title: "移动端测试",
    isFreePasture: false,
    state: "active",
    stateLabel: "活跃",
    latestAt: Date.now(),
    entries: [
      { id: "e701", role: "collie", text: "移动端触控划词引用需要在选区折叠后依然命中。", at: Date.now() - 1000, topic: "移动端测试" },
    ],
    attentionCards: [],
    reviewCards: [],
    agents: [],
  };
  const model = { identity: { name: "Collie" }, allPens: [topic], pens: [topic], liveAgents: [], machines: [], attention: [], review: [], timers: [] };
  const store = { getModel: () => model, formatDuration: () => "1m", isTopicHydrated: () => true, getTopicHistoryMeta: () => ({ hasMore: false, loading: false }), setOpenTopicKey: () => {} };

  const drawer = drawerApi.createDrawer({
    root, titleEl, subEl, extraEl, bodyEl, footEl, closeBtn, stageEl, store, actions: {}, toast: () => {},
  });
  drawer.open("topic", topic.key);

  const touchMsg = bodyEl.querySelector('.chat-msg[data-entry-id="e701"]');
  const msgBody = touchMsg && touchMsg.querySelector(".chat-msg-body");
  assert.ok(msgBody, "touch drawer rendered e701 body");
  const touchBar = footEl.querySelector(".sel-quote-bar");
  const touchBtn = touchBar.querySelector(".sqb-act");
  assert.equal(touchBar.querySelector(".sqb-lbl").textContent, "已选：", "touch bar label matches Collie native");
  assert.equal(touchBar.querySelector(".sqb-lbl-short").textContent, "引用", "touch bar provides narrow short label");

  const sel = makeFakeSelection({ text: "选区折叠后依然命中", startNode: msgBody });
  sb.setSelection(sel);
  sb.document.dispatch({ type: "selectionchange" });
  await new Promise((r) => setTimeout(r, 130));
  assert.equal(touchBar.classList.contains("is-open"), true, "touch .sel-quote-bar opens after 110ms debounce");
  assert.equal(sb._selQuotePop.classList.contains("is-open"), false, "desktop capsule stays closed on touch");
  assert.equal(touchBar.querySelector(".sqb-text").textContent, "“选区折叠后依然命中”");

  // Simulate iOS Safari collapsing selection right after touchstart before touchend/click
  touchBtn.dispatchEvent({ type: "touchstart", target: touchBtn, touches: [{ clientX: 100, clientY: 100 }], preventDefault() {}, stopPropagation() {} });
  sb.setSelection(makeFakeSelection({ text: "", startNode: msgBody, collapsed: true }));
  sb.document.dispatch({ type: "selectionchange" });
  touchBtn.dispatchEvent({ type: "touchend", target: touchBtn, changedTouches: [{ clientX: 102, clientY: 101 }], preventDefault() {}, stopPropagation() {} });
  // Synthetic trailing click within 450ms should be deduped cleanly
  touchBtn.click();

  assert.equal(drawer.getReplyQuote()?.entry, "e701");
  assert.equal(drawer.getReplyQuote()?.text, "选区折叠后依然命中");
  assert.equal(drawer.getReplyQuote()?.excerpt, true);
  assert.equal(touchBar.classList.contains("is-open"), false, "touch bar closes after applying quote");
});

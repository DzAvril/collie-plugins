import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const actions = require(path.join(ROOT, "static/actions.js"));
const markdown = require(path.join(ROOT, "static/markdown.js"));
const drawer = require(path.join(ROOT, "static/drawer.js"));

function makeFakeElement(tag, id = "") {
  const attrs = new Map();
  const listeners = new Map();
  const classes = new Set();
  if (id) attrs.set("id", id);

  const el = {
    tagName: String(tag || "div").toUpperCase(),
    id,
    type: "",
    title: "",
    href: "",
    src: "",
    alt: "",
    value: "",
    disabled: false,
    hidden: false,
    scrollTop: 0,
    dataset: {},
    children: [],
    parentNode: null,
    _text: "",
    _html: "",
    get className() { return Array.from(classes).join(" "); },
    set className(v) {
      classes.clear();
      for (const c of String(v || "").trim().split(/\s+/).filter(Boolean)) classes.add(c);
    },
    get textContent() {
      if (this._text) return this._text;
      if (this.children.length) return this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
      return "";
    },
    set textContent(v) {
      this._text = String(v ?? "");
      this._html = "";
      this.children = [];
    },
    get innerHTML() { return this._html; },
    set innerHTML(v) {
      this._html = String(v ?? "");
      this._text = "";
    },
    classList: {
      add(...cs) { for (const c of cs) if (c) classes.add(c); },
      remove(...cs) { for (const c of cs) classes.delete(c); },
      contains(c) { return classes.has(c); },
      toggle(c, force) {
        if (force === undefined) {
          if (classes.has(c)) { classes.delete(c); return false; }
          classes.add(c); return true;
        }
        if (force) classes.add(c);
        else classes.delete(c);
        return Boolean(force);
      },
    },
    setAttribute(k, v) {
      const sv = String(v);
      attrs.set(k, sv);
      if (k === "href") this.href = sv;
      if (k === "src") this.src = sv;
      if (k.startsWith("data-")) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = sv;
      }
    },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    removeAttribute(k) {
      attrs.delete(k);
      if (k === "src") this.src = "";
      if (k === "href") this.href = "";
    },
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    listenerCount(ev) {
      return (listeners.get(ev) || []).length;
    },
    async dispatch(ev, payload) {
      const list = (listeners.get(ev) || []).slice();
      const evt = payload || { preventDefault() {}, stopPropagation() {}, target: el };
      for (const fn of list) {
        await fn(evt);
      }
    },
    appendChild(node) {
      if (node && typeof node === "object") node.parentNode = el;
      this.children.push(node);
      return node;
    },
    append(...nodes) {
      for (const n of nodes) this.appendChild(n);
    },
    replaceChildren(...nodes) {
      this.children = [];
      this._text = "";
      this._html = "";
      for (const n of nodes) this.appendChild(n);
    },
    remove() {
      if (this.parentNode && Array.isArray(this.parentNode.children)) {
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
      }
      this.parentNode = null;
    },
    querySelectorAll(sel) {
      const out = [];
      const visit = (node) => {
        if (!node || typeof node !== "object") return;
        for (const ch of node.children || []) {
          if (typeof ch !== "object" || !ch) continue;
          if (
            (sel === ".md-file-chip" && ch.classList?.contains("md-file-chip")) ||
            (sel === "button.md-file-chip" && ch.tagName === "BUTTON" && ch.classList?.contains("md-file-chip")) ||
            (sel === ".lightbox-doc-pre" && ch.classList?.contains("lightbox-doc-pre")) ||
            (sel === ".lightbox-doc-md" && ch.classList?.contains("lightbox-doc-md")) ||
            (sel === ".lightbox-retry-btn" && ch.classList?.contains("lightbox-retry-btn")) ||
            (sel === ".lightbox-doc-note" && ch.classList?.contains("lightbox-doc-note")) ||
            (sel === ".lightbox-doc-status" && ch.classList?.contains("lightbox-doc-status"))
          ) {
            out.push(ch);
          }
          visit(ch);
        }
      };
      visit(this);
      return out;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
  };
  return el;
}

function makeFakeHeaders(map) {
  const low = new Map();
  for (const [k, v] of Object.entries(map || {})) low.set(k.toLowerCase(), String(v));
  return { get: (k) => low.get(String(k || "").toLowerCase()) ?? null };
}

test("actions.js file URL builders, machine try ordering, fetchFileContent, and fetchFullFileText", async () => {
  const samplePath = "/home/demo/.collie/router/scratch/workflow-runner-human-swarm-review.md";
  assert.equal(
    actions.buildFileApiUrl(samplePath),
    `../../api/file?path=${encodeURIComponent(samplePath)}`
  );
  assert.equal(
    actions.buildFileDownloadUrl(samplePath, "dev-2"),
    `../../api/file?path=${encodeURIComponent(samplePath)}&machine=dev-2&download=1`
  );
  assert.equal(
    actions.buildCollieWideFileUrl(samplePath),
    `../../#/file?path=${encodeURIComponent(samplePath)}`
  );
  assert.equal(actions.buildFileApiUrl("bad\x00path"), "");

  // Machine try order prioritizes longest home-prefix match, then local Hub "", then remaining online machines
  const tries = actions.buildFileMachineTries("/home/alice/work/doc.md", [
    { id: "hub", local: true, online: true, home: "/home/demo" },
    { id: "m-alice", local: false, online: true, home: "/home/alice" },
    { id: "m-offline", local: false, online: false, home: "/home/alice/work" },
    { id: "m-bob", local: false, online: true, home: "/home/bob" },
  ]);
  assert.deepEqual(tries, ["m-alice", "", "m-bob"]);

  const prevFetch = globalThis.fetch;
  const calls = [];
  try {
    // 1. Multi-machine fallback (404 on first -> 200 text truncated on local)
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init });
      if (url.includes("machine=m-alice")) {
        return {
          ok: false,
          status: 404,
          headers: makeFakeHeaders({}),
          json: async () => ({ error: "找不到这个文件" }),
        };
      }
      if (url.includes("download=1")) {
        return {
          ok: true,
          status: 200,
          headers: makeFakeHeaders({ "X-File-Size": "120" }),
          text: async () => "# Full Title\nfull-body-content",
        };
      }
      return {
        ok: true,
        status: 200,
        headers: makeFakeHeaders({
          "X-File-Kind": "text",
          "X-File-Size": "2048000",
          "X-File-Path": encodeURIComponent("~/.collie/router/scratch/workflow-runner-human-swarm-review.md"),
        }),
        blob: async () => ({
          size: 1048576,
          text: async () => "# Preview Slice\nhello",
        }),
      };
    };

    const res = await actions.fetchFileContent(samplePath, {
      machines: [
        { id: "m-alice", local: false, online: true, home: "/home/demo/.collie" },
        { id: "hub", local: true, online: true, home: "/home/demo" },
      ],
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].init.credentials, "same-origin");
    assert.equal(calls[0].init.mode, "same-origin");
    assert.equal(res.kind, "text");
    assert.equal(res.path, "~/.collie/router/scratch/workflow-runner-human-swarm-review.md");
    assert.equal(res.size, 2048000);
    assert.equal(res.truncated, true);
    assert.equal(res.downloadable, true);
    assert.equal(res.text, "# Preview Slice\nhello");

    const fullText = await actions.fetchFullFileText(res.reqPath, { machine: res.machine });
    assert.equal(fullText, "# Full Title\nfull-body-content");

    // 2. Binary file > 100 MB sets downloadable=false
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: makeFakeHeaders({
        "X-File-Kind": "binary",
        "X-File-Size": String(120 * 1024 * 1024),
        "X-File-Path": encodeURIComponent("~/archive.tar.gz"),
      }),
    });
    const bin = await actions.fetchFileContent("/home/demo/archive.tar.gz");
    assert.equal(bin.kind, "binary");
    assert.equal(bin.text, "");
    assert.equal(bin.downloadable, false);

    // 3. Ambiguous subdir 404 surfaces candidates immediately
    globalThis.fetch = async () => ({
      ok: false,
      status: 404,
      headers: makeFakeHeaders({}),
      json: async () => ({ error: "ambiguous", candidates: ["~/a/doc.md", "~/b/doc.md"] }),
    });
    await assert.rejects(
      () => actions.fetchFileContent("doc.md"),
      (err) => err.status === 404 && Array.isArray(err.candidates) && err.candidates.length === 2
    );
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("markdown.js renders clickable output-document buttons and local file:// links with strict CSP/XSS safety", async () => {
  const docPath = "/home/demo/.collie/router/scratch/workflow-runner-human-swarm-review.md";

  // Local link parser supports file:/// + ~/ + OS paths, rejects traversal, and preserves web routes
  assert.deepEqual(
    markdown.parseLocalFileLink(`file://${docPath}#L10-L20`),
    { path: docPath, line: "10-L20" }
  );
  assert.deepEqual(
    markdown.parseLocalFileLink("~/notes/report.md"),
    { path: "~/notes/report.md", line: "" }
  );
  assert.equal(markdown.parseLocalFileLink("file:///home/demo/../etc/passwd"), null);
  assert.equal(markdown.parseLocalFileLink("/plugins/collie-pasture/"), null);
  assert.equal(markdown.isSafeUrl("file:///etc/passwd"), false, "isSafeUrl must keep blocking file://");
  assert.equal(markdown.isSafeUrl("/plugins/collie-pasture/"), true, "isSafeUrl must keep allowing web relative paths");

  const html = markdown.renderMarkdownToHtml(
    `详情见 [战略报告](file://${docPath}) 与 [青青草原](/plugins/collie-pasture/)`
  );
  assert.ok(html.includes(`class="md-file-link" href="#" data-open-file="${docPath}"`), "Local file link must use safe href=# + data-open-file");
  assert.ok(!html.includes('href="file://'), "Must never emit file:// in href");
  assert.ok(html.includes('class="md-link" href="/plugins/collie-pasture/"'), "Web relative route stays normal link");
  assert.ok(!/\son[a-z]+\s*=/i.test(html) && !/\sstyle="/i.test(html), "Must emit zero inline handlers/styles");

  // renderMarkdownInto renders non-image attachment as clickable <button class="md-file-chip is-clickable">
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement(tag) { return makeFakeElement(tag); },
  };
  const opened = [];
  try {
    const container = makeFakeElement("div");
    markdown.renderMarkdownInto(container, "完整报告见附件。", {
      files: [docPath],
      onOpenFile: (fp, opts) => opened.push({ fp, opts }),
    });
    const chip = container.querySelector("button.md-file-chip");
    assert.ok(chip, "Output document attachment must render as interactive <button class='md-file-chip'>");
    assert.ok(chip.classList.contains("is-clickable"));
    assert.equal(chip.getAttribute("data-file-path"), docPath);
    assert.ok(chip.innerHTML.includes("workflow-runner-human-swarm-review.md"));
    assert.ok(!/\sonclick=/i.test(chip.innerHTML) && !/\sstyle=/i.test(chip.innerHTML));

    await chip.dispatch("click");
    assert.equal(opened.length, 1);
    assert.equal(opened[0].fp, docPath);
    assert.equal(opened[0].opts.name, "workflow-runner-human-swarm-review.md");
  } finally {
    globalThis.document = prevDoc;
  }
});

test("drawer.js openFilePreview renders Markdown/Raw toggle, Copy, Download, binary & error retry, and pinned delegation", async () => {
  assert.equal(drawer.detectFilePreviewMeta("/tmp/workflow-runner-human-swarm-review.md").label, "Markdown");
  assert.equal(drawer.detectFilePreviewMeta("/tmp/workflow-runner-human-swarm-review.md").isMarkdown, true);
  assert.equal(drawer.detectFilePreviewMeta("/tmp/config.yaml").label, "YAML");
  assert.equal(drawer.formatFileBytes(57511), "56.2 KB");
  assert.equal(drawer.formatFileBytes(2 * 1024 * 1024), "2.0 MB");

  const domById = new Map();
  const reg = (tag, id) => {
    const node = makeFakeElement(tag, id);
    domById.set(id, node);
    return node;
  };

  const lightboxEl = reg("div", "lightbox");
  const lightboxCard = reg("div", "lightbox-card");
  const lightboxBody = reg("div", "lightbox-body");
  const lightboxImg = reg("img", "lightbox-img");
  const lightboxSvg = reg("div", "lightbox-svg");
  const lightboxDoc = reg("div", "lightbox-doc");
  const lightboxTitle = reg("span", "lightbox-title");
  const lightboxBadge = reg("span", "lightbox-badge");
  const lightboxMeta = reg("div", "lightbox-meta");
  const lightboxModeSeg = reg("div", "lightbox-mode-seg");
  const lightboxModeRender = reg("button", "lightbox-mode-render");
  const lightboxModeRaw = reg("button", "lightbox-mode-raw");
  const lightboxCopy = reg("button", "lightbox-copy");
  const lightboxDownload = reg("a", "lightbox-download");
  const lightboxOpenNative = reg("a", "lightbox-open-native");
  const lightboxClose = reg("button", "lightbox-close");
  lightboxEl.append(lightboxCard);
  lightboxCard.append(lightboxBody);
  lightboxBody.append(lightboxImg, lightboxSvg, lightboxDoc);

  const root = makeFakeElement("div", "popover");
  const headEl = makeFakeElement("div");
  const titleEl = makeFakeElement("span");
  const subEl = makeFakeElement("span");
  const extraEl = makeFakeElement("div");
  const agentsEl = makeFakeElement("div");
  const bodyEl = makeFakeElement("div");
  const footEl = makeFakeElement("div");
  const closeBtn = makeFakeElement("button");

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevNav = globalThis.navigator;
  const prevMd = globalThis.ColliePastureMarkdown;

  const copiedTexts = [];
  const toasts = [];
  let fetchMode = "md";
  let fetchCalls = 0;

  globalThis.document = {
    body: makeFakeElement("body"),
    getElementById: (id) => domById.get(id) || null,
    createElement: (tag) => makeFakeElement(tag),
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.window = {
    innerWidth: 1440,
    innerHeight: 900,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false }),
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      clipboard: {
        writeText: async (t) => { copiedTexts.push(t); },
      },
    },
  });
  globalThis.ColliePastureMarkdown = markdown;

  const fakeActions = {
    FILE_COPY_MAX: 20 * 1024 * 1024,
    buildFileApiUrl: actions.buildFileApiUrl,
    buildFileDownloadUrl: actions.buildFileDownloadUrl,
    buildCollieWideFileUrl: actions.buildCollieWideFileUrl,
    fetchImageBlobUrl: async () => "blob:mock-img",
    fetchFullFileText: async () => "# Full Copy Content",
    fetchFileContent: async (p) => {
      fetchCalls++;
      if (fetchMode === "md") {
        return {
          ok: true,
          kind: "text",
          path: "~/.collie/router/scratch/workflow-runner-human-swarm-review.md",
          reqPath: p,
          machine: "",
          size: 57511,
          text: "# 战略评审报告\n\n- 关键发现 1\n- 关键发现 2",
          truncated: false,
          downloadable: true,
        };
      }
      if (fetchMode === "binary") {
        return {
          ok: true,
          kind: "binary",
          path: "~/deliverables/report.pdf",
          reqPath: p,
          machine: "",
          size: 420000,
          text: "",
          truncated: false,
          downloadable: true,
        };
      }
      if (fetchMode === "error") {
        throw Object.assign(new Error("找不到这个文件"), { status: 404 });
      }
      return {
        ok: true,
        kind: "text",
        path: "~/notes.txt",
        reqPath: p,
        machine: "",
        size: 1500000,
        text: "first 1MB slice",
        truncated: true,
        downloadable: true,
      };
    },
  };

  try {
    const inst = drawer.createDrawer({
      root, headEl, titleEl, subEl, extraEl, agentsEl, bodyEl, footEl, closeBtn,
      store: { getModel: () => ({ machines: [{ id: "hub", local: true, online: true, name: "local-hub" }] }) },
      actions: fakeActions,
      toast: (msg) => toasts.push(msg),
    });

    // 1. Markdown document preview (default rendered -> switch to raw -> copy -> download URL)
    const docPath = "/home/demo/.collie/router/scratch/workflow-runner-human-swarm-review.md";
    await inst.openFilePreview(docPath);
    assert.equal(inst.isLightboxOpen(), true);
    assert.ok(lightboxCard.classList.contains("is-doc"));
    assert.equal(lightboxDoc.hidden, false);
    assert.equal(lightboxImg.hidden, true);
    assert.equal(lightboxTitle.textContent, "workflow-runner-human-swarm-review.md");
    assert.equal(lightboxBadge.textContent, "Markdown");
    assert.ok(lightboxMeta.textContent.includes("56.2 KB"));
    assert.equal(lightboxModeSeg.hidden, false);
    assert.equal(lightboxCopy.hidden, false);
    assert.equal(lightboxDownload.hidden, false);
    assert.equal(lightboxDownload.getAttribute("href"), actions.buildFileDownloadUrl(docPath));
    assert.equal(lightboxDownload.getAttribute("download"), "workflow-runner-human-swarm-review.md");
    assert.equal(lightboxOpenNative.hidden, false);
    assert.equal(lightboxOpenNative.getAttribute("href"), actions.buildCollieWideFileUrl(docPath));
    assert.ok(lightboxDoc.querySelector(".lightbox-doc-md"), "Markdown doc should render formatted article by default");

    // Toggle to raw source view
    await lightboxModeRaw.dispatch("click");
    const rawPre = lightboxDoc.querySelector(".lightbox-doc-pre");
    assert.ok(rawPre, "Switching to 源码 mode must render <pre class='lightbox-doc-pre'>");
    assert.ok(rawPre.textContent.includes("# 战略评审报告"));

    // Toggle back to rendered view
    await lightboxModeRender.dispatch("click");
    assert.ok(lightboxDoc.querySelector(".lightbox-doc-md"));

    // Copy button writes Markdown source to clipboard
    await lightboxCopy.dispatch("click");
    assert.equal(copiedTexts.length, 1);
    assert.ok(copiedTexts[0].includes("# 战略评审报告"));
    assert.equal(lightboxCopy.textContent, "已复制");

    // 2. Truncated plain text file hides Markdown mode toggle, shows truncation notice, and fetches full text on copy
    fetchMode = "truncated-txt";
    await inst.openFilePreview("/home/demo/notes.txt");
    assert.equal(lightboxModeSeg.hidden, true);
    assert.ok(lightboxDoc.querySelector(".lightbox-doc-pre"));
    assert.ok(lightboxDoc.querySelector(".lightbox-doc-note"), "Truncated >1MB file must show truncation note");
    await lightboxCopy.dispatch("click");
    assert.equal(copiedTexts[copiedTexts.length - 1], "# Full Copy Content");

    // 3. Binary file hides Copy & Mode toggle, keeps Download visible, shows non-text guidance
    fetchMode = "binary";
    await inst.openFilePreview("/home/demo/deliverables/report.pdf");
    assert.equal(lightboxCopy.hidden, true);
    assert.equal(lightboxModeSeg.hidden, true);
    assert.equal(lightboxDownload.hidden, false);
    assert.ok(lightboxDoc.querySelector(".lightbox-doc-status").textContent.includes("非文本文件"));

    // 4. Error state renders Retry button which re-triggers openFilePreview
    fetchMode = "error";
    const beforeCalls = fetchCalls;
    await inst.openFilePreview("/home/demo/missing.md");
    assert.equal(lightboxDownload.hidden, true);
    const retryBtn = lightboxDoc.querySelector(".lightbox-retry-btn");
    assert.ok(retryBtn, "Error state must provide a Retry button");
    fetchMode = "md";
    await retryBtn.dispatch("click");
    assert.equal(fetchCalls, beforeCalls + 2);
    assert.ok(lightboxDoc.querySelector(".lightbox-doc-md"), "Retry must recover and render Markdown");

    // 5. Pinned drawer instance delegates to primary without attaching duplicate listeners to #lightbox
    const closeListenersBefore = lightboxClose.listenerCount("click");
    const copyListenersBefore = lightboxCopy.listenerCount("click");
    const delegated = [];
    const pinnedInst = drawer.createDrawer({
      root: makeFakeElement("div"),
      headEl: makeFakeElement("div"),
      titleEl: makeFakeElement("span"),
      subEl: makeFakeElement("span"),
      extraEl: makeFakeElement("div"),
      agentsEl: makeFakeElement("div"),
      bodyEl: makeFakeElement("div"),
      footEl: makeFakeElement("div"),
      closeBtn: makeFakeElement("button"),
      store: { getModel: () => ({ machines: [] }) },
      actions: fakeActions,
      _isPinnedInstance: true,
      _onOpenFilePreview: (fp, o) => delegated.push({ fp, o }),
    });
    assert.equal(lightboxClose.listenerCount("click"), closeListenersBefore, "Pinned drawer must not duplicate #lightbox-close listeners");
    assert.equal(lightboxCopy.listenerCount("click"), copyListenersBefore, "Pinned drawer must not duplicate #lightbox-copy listeners");
    await pinnedInst.openFilePreview(docPath, { name: "workflow-runner-human-swarm-review.md" });
    assert.equal(delegated.length, 1);
    assert.equal(delegated[0].fp, docPath);

    // 6. closeLightbox resets .is-doc state cleanly
    inst.closeLightbox();
    assert.equal(inst.isLightboxOpen(), false);
    assert.equal(lightboxCard.classList.contains("is-doc"), false);
    assert.equal(lightboxDoc.hidden, true);
    assert.equal(lightboxCopy.hidden, true);
    assert.equal(lightboxDownload.hidden, true);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: prevNav });
    globalThis.ColliePastureMarkdown = prevMd;
  }
});

test("Static HTML & CSS wire document preview modal with strict CSP compliance (zero inline handlers/styles)", () => {
  const html = fs.readFileSync(path.join(ROOT, "static/index.html"), "utf-8");
  const css = fs.readFileSync(path.join(ROOT, "static/style.css"), "utf-8");

  for (const id of [
    "lightbox-card", "lightbox-body", "lightbox-doc",
    "lightbox-badge", "lightbox-meta", "lightbox-mode-seg",
    "lightbox-mode-render", "lightbox-mode-raw",
    "lightbox-copy", "lightbox-download", "lightbox-open-native",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html must define #${id}`);
  }
  assert.ok(!/\son[a-z]+\s*=/i.test(html), "index.html must stay free of inline event handlers");
  assert.ok(!/\sstyle\s*=/i.test(html), "index.html must stay free of inline style attributes");

  for (const sel of [
    "button.md-file-chip.is-clickable",
    ".md-file-link",
    ".lightbox-card.is-doc",
    ".lightbox-body.is-doc",
    ".lightbox-doc-pre",
    ".lightbox-act-btn",
  ]) {
    assert.ok(css.includes(sel), `style.css must style ${sel}`);
  }
});

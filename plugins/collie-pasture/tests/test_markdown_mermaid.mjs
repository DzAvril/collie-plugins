import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const markdown = require(path.join(ROOT, "static/markdown.js"));

const SCREENSHOT_FLOWCHART = [
  "flowchart LR",
  '  Side["Sidebar Split / Topbar Toggle"] --> Aux["#plugin-aux-pane (Desktop >= 1281px)"]',
  '  Topic["Topic Action (aux_path)"] --> Check{"Desktop viewport?"}',
  '  Worker["#worker-drawer (scope: worker, view=probe)"] --> Gate{"available: true?"}',
  '  Gate -- "No" --> Hidden["Zero noise (hidden)"]',
  '  Gate -- "Yes" --> Pill[".wd-plugin-btn (plugin icon_svg)"] --> Check',
  '  Check -- "First open" --> Aux',
  '  Check -- "Ready (collie-aux-ready)" --> PM["postMessage(collie-aux-context)"]',
  '  Check -- "Mobile / narrow" --> Fallback["Native .ma-panel (view=detail)"]',
].join("\n");

function makeMockEl(tag = "div") {
  const listeners = new Map();
  const attrs = new Map();
  const classes = new Set();
  const el = {
    tagName: String(tag).toUpperCase(),
    className: "",
    textContent: "",
    _innerHTML: "",
    hidden: false,
    isConnected: true,
    dataset: {},
    children: [],
    classList: {
      add(...cs) { for (const c of cs) if (c) classes.add(c); },
      remove(...cs) { for (const c of cs) classes.delete(c); },
      toggle(cls, force) {
        if (force === undefined) {
          if (classes.has(cls)) { classes.delete(cls); return false; }
          classes.add(cls);
          return true;
        }
        if (force) { classes.add(cls); return true; }
        classes.delete(cls);
        return false;
      },
      contains: (cls) => classes.has(cls),
    },
    get innerHTML() { return this._innerHTML; },
    set innerHTML(v) { this._innerHTML = String(v ?? ""); },
    setAttribute(k, v) {
      const val = String(v);
      attrs.set(k, val);
      if (k.startsWith("data-")) {
        const dk = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[dk] = val;
      }
    },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    dispatch(ev, payload) {
      for (const fn of listeners.get(ev) || []) fn(payload || {});
    },
    replaceChildren(...nodes) { this.children = nodes; },
    appendChild(n) { this.children.push(n); return n; },
    remove() { this.isConnected = false; },
  };
  return el;
}

function buildMermaidCardHarness(codeText, hash = "testhash01") {
  let renderedSvgEl = null;
  const stage = makeMockEl("div");
  const origInnerDesc = Object.getOwnPropertyDescriptor(stage, "innerHTML");
  Object.defineProperty(stage, "innerHTML", {
    get() { return origInnerDesc.get.call(this); },
    set(val) {
      origInnerDesc.set.call(this, val);
      if (String(val).includes("<svg")) {
        const titleMatch = String(val).match(/<title>([^<]+)<\/title>/i);
        renderedSvgEl = {
          tagName: "SVG",
          outerHTML: String(val),
          querySelector: (sel) => (sel === "title" && titleMatch ? { textContent: titleMatch[1] } : null),
          cloneNode: () => ({ tagName: "SVG", cloned: true }),
        };
      } else {
        renderedSvgEl = null;
      }
    },
  });
  stage.querySelector = (sel) => (sel === "svg" ? renderedSvgEl : null);

  const codeEl = makeMockEl("code");
  codeEl.textContent = codeText;
  const sourceEl = makeMockEl("pre");
  sourceEl.hidden = true;
  sourceEl.querySelector = (sel) => (sel === "code" ? codeEl : null);

  const errEl = makeMockEl("div");
  errEl.hidden = true;
  const srcBtn = makeMockEl("button");
  const zoomBtn = makeMockEl("button");
  zoomBtn.hidden = true;
  const copyBtn = makeMockEl("button");

  const card = makeMockEl("div");
  card.classList.add("md-mermaid-wrap", "is-pending");
  card.setAttribute("data-md-mermaid", "1");
  card.setAttribute("data-mermaid-hash", hash);
  card.setAttribute("data-mermaid-mode", "diagram");
  card.querySelector = (sel) => {
    if (sel === ".md-mermaid-stage") return stage;
    if (sel === ".md-mermaid-source") return sourceEl;
    if (sel === ".md-mermaid-source code") return codeEl;
    if (sel === ".md-mermaid-error") return errEl;
    if (sel === '[data-mermaid-action="source"]') return srcBtn;
    if (sel === '[data-mermaid-action="zoom"]') return zoomBtn;
    if (sel === '[data-mermaid-action="copy"]') return copyBtn;
    return null;
  };
  return { card, stage, sourceEl, codeEl, errEl, srcBtn, zoomBtn, copyBtn, getSvg: () => renderedSvgEl };
}

test("Fenced ```mermaid, language-mermaid, and ~~~mermaid blocks render interactive CSP-clean cards; empty blocks fall back", () => {
  const md = [
    "这是前端渲染架构图：",
    "",
    "```mermaid",
    SCREENSHOT_FLOWCHART,
    "```",
  ].join("\n");

  const html = markdown.renderMarkdownToHtml(md);
  assert.ok(html.includes('class="md-mermaid-wrap is-pending" data-md-mermaid="1"'), "Should emit mermaid card wrapper");
  assert.ok(html.includes('data-mermaid-hash="'), "Should emit deterministic mermaid content hash");
  assert.ok(html.includes('data-mermaid-action="source"'), "Should include view/source toggle button");
  assert.ok(html.includes('data-mermaid-action="zoom"'), "Should include zoom button");
  assert.ok(html.includes('data-mermaid-action="copy"'), "Should include copy button");
  assert.ok(html.includes('class="md-mermaid-stage"'), "Should include mermaid diagram stage");
  assert.ok(html.includes('class="md-mermaid-error" role="status" hidden'), "Should include hidden error banner");
  assert.ok(html.includes('class="md-pre md-mermaid-source" hidden'), "Should include hidden HTML-escaped source");
  assert.ok(html.includes("&gt;= 1281px"), "Source inside <pre><code> must be HTML-escaped");
  assert.ok(!/\sstyle="/i.test(html), "Must not emit inline style attributes (strict CSP style-src 'self')");
  assert.ok(!/\son[a-z]+\s*=/i.test(html), "Must not emit inline event handlers");

  // language-mermaid and tilde fences work identically
  const langHtml = markdown.renderMarkdownToHtml("```language-mermaid\ngraph TD\n  A --> B\n```");
  assert.ok(langHtml.includes('data-md-mermaid="1"'));
  const tildeHtml = markdown.renderMarkdownToHtml("~~~MERMAID\nsequenceDiagram\n  A->>B: hi\n~~~");
  assert.ok(tildeHtml.includes('data-md-mermaid="1"'));

  // Empty mermaid block falls back to regular code block
  const emptyHtml = markdown.renderMarkdownToHtml("```mermaid\n   \n```");
  assert.ok(!emptyHtml.includes('data-md-mermaid="1"'));
  assert.ok(emptyHtml.includes('class="md-pre-wrap"'));
});

test("sanitizeMermaidSvgMarkup promotes Mermaid <style> & inline style to CSP-clean SVG presentation attributes with scoped IDs", () => {
  const sampleMermaidSvg = [
    '<svg id="pasture-mmd-1" width="100%" xmlns="http://www.w3.org/2000/svg" class="flowchart" style="max-width: 960px;" viewBox="0 0 960 280" role="graphics-document document" aria-roledescription="flowchart-v2">',
    "  <title>Aux Pane 路由架构</title>",
    "  <style>",
    "    #pasture-mmd-1 { font-family: Inter, sans-serif; font-size: 14px; fill: #eef1ef; }",
    "    #pasture-mmd-1 .node rect, #pasture-mmd-1 .node polygon { fill: #1d222b; stroke: #38404e; stroke-width: 1px; }",
    "    #pasture-mmd-1 .flowchart-link { stroke: #7c8594; fill: none; stroke-width: 1.25px; }",
    "    #pasture-mmd-1 .marker { fill: #a2abb8; stroke: #a2abb8; }",
    "    #pasture-mmd-1 .highlight rect { fill: #2c4a35 !important; stroke: #54ba83; }",
    "    #pasture-mmd-1 .cluster rect { fill: #171b22; stroke: #2d3440; stroke-dasharray: 4 3; }",
    "    #pasture-mmd-1 .edgeLabel rect { fill: #13161b; opacity: 1; rx: 4px; ry: 4px; }",
    "  </style>",
    "  <defs>",
    '    <marker id="pasture-mmd-1_flowchart-v2-pointEnd" class="marker flowchart-v2" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="8" markerHeight="8" orient="auto">',
    '      <path d="M 0 0 L 10 5 L 0 10 z" class="arrowMarkerPath" style="stroke-width: 1; stroke-dasharray: 1, 0;"></path>',
    "    </marker>",
    "  </defs>",
    '  <g class="cluster"><rect x="10" y="10" width="240" height="120"></rect></g>',
    '  <g class="edgePaths">',
    '    <path d="M 100 40 L 220 40" class="flowchart-link" marker-end="url(#pasture-mmd-1_flowchart-v2-pointEnd)"></path>',
    "  </g>",
    '  <g class="edgeLabel"><rect x="140" y="28" width="36" height="18"></rect><text>Yes&nbsp;OK</text></g>',
    '  <g class="nodes">',
    '    <g class="node default" id="flowchart-Side-0">',
    '      <rect class="basic label-container" x="20" y="20" width="160" height="44"></rect>',
    '      <text><tspan>Sidebar Split</tspan></text>',
    "    </g>",
    '    <g class="node highlight" id="flowchart-Aux-1">',
    '      <rect class="basic label-container" style="stroke: #dce5dc;" x="240" y="20" width="160" height="44"></rect>',
    '      <text><tspan>#plugin-aux-pane</tspan></text>',
    "    </g>",
    "  </g>",
    "</svg>",
  ].join("\n");

  const out = markdown.sanitizeMermaidSvgMarkup(sampleMermaidSvg);
  assert.ok(out, "Should sanitize Mermaid SVG cleanly");
  assert.ok(!/<style\b/i.test(out), "Must strip <style> element for strict CSP style-src 'self'");
  assert.ok(!/\sstyle="/i.test(out), "Must emit zero inline style attributes");
  assert.ok(out.includes('class="flowchart md-mermaid-svg is-xwide"'), "Wide 960px viewBox should tag md-mermaid-svg + is-xwide");
  assert.ok(out.includes('viewBox="0 0 960 280"'), "Should preserve viewBox");
  assert.ok(out.includes('aria-roledescription="flowchart-v2"'), "Should preserve aria-roledescription");
  assert.ok(out.includes('fill="none"') && out.includes('stroke="#7c8594"'), "Should promote .flowchart-link fill:none and stroke from <style>");
  assert.ok(out.includes('fill="#1d222b"') && out.includes('stroke="#38404e"'), "Should promote .node rect fill and stroke from <style>");
  assert.ok(out.includes('fill="#2c4a35"') && out.includes('stroke="#dce5dc"'), "Should respect !important and inline style override on .highlight rect");
  assert.ok(out.includes('rx="8" ry="8"'), "Should round node rects to rx=8 ry=8");
  assert.ok(out.includes('rx="10" ry="10"'), "Should round cluster rects to rx=10 ry=10");
  assert.ok(out.includes('rx="4" ry="4"'), "Should promote px-stripped rx/ry on .edgeLabel rect");
  assert.ok(out.includes("Yes\u00a0OK"), "Should decode &nbsp; cleanly");

  const scopeMatch = out.match(/data-svg-scope="(psvg_[a-z0-9]+)"/);
  assert.ok(scopeMatch, "Should assign deterministic data-svg-scope");
  const scopeId = scopeMatch[1];
  assert.ok(out.includes(`id="${scopeId}_pasture-mmd-1_flowchart-v2-pointEnd"`), "Should scope marker id");
  assert.ok(out.includes(`marker-end="url(#${scopeId}_pasture-mmd-1_flowchart-v2-pointEnd)"`), "Should rewrite marker-end url(#...) to scoped id");
});

test("sanitizeMermaidSvgMarkup strictly blocks XSS payloads, foreignObject, unsafe CSS URLs, and DTD/ENTITY", () => {
  const malicious = [
    '<svg id="m1" viewBox="0 0 300 120" onload="alert(1)">',
    '  <style>@import url("https://evil.example/a.css"); #m1 .node rect { fill: url(https://evil.example/x.svg#p); stroke: #333; }</style>',
    "  <script>alert('xss')</script>",
    '  <foreignObject width="120" height="40"><div xmlns="http://www.w3.org/1999/xhtml"><br><img src=x onerror=alert(1)></div></foreignObject>',
    '  <g class="node"><rect x="10" y="10" width="100" height="40" onclick="evil()"></rect>',
    '  <a href="javascript:alert(2)"><text x="20" y="34">Bad Link</text></a>',
    '  <a href="https://example.com/ok"><text x="20" y="54">Safe Link</text></a></g>',
    "</svg>",
  ].join("\n");

  const out = markdown.sanitizeMermaidSvgMarkup(malicious);
  assert.ok(out, "Should sanitize remaining safe SVG nodes after stripping foreignObject & script");
  assert.ok(!/<script\b/i.test(out), "Must strip <script>");
  assert.ok(!/<style\b/i.test(out), "Must strip <style>");
  assert.ok(!/<foreignObject\b/i.test(out), "Must strip <foreignObject>");
  assert.ok(!/\son[a-z]+\s*=/i.test(out), "Must strip on* handlers");
  assert.ok(!/javascript:/i.test(out), "Must strip javascript: hrefs");
  assert.ok(!/evil\.example/i.test(out), "Must strip external URLs in CSS and attributes");
  assert.ok(!/\sstyle="/i.test(out), "Must emit zero inline style attributes");
  assert.ok(out.includes('stroke="#333"'), "Should keep safe CSS stroke declaration");
  assert.ok(out.includes('href="https://example.com/ok"') && out.includes('rel="noopener noreferrer"'), "Should preserve safe https link");

  // DTD/ENTITY rejected completely
  assert.equal(markdown.sanitizeMermaidSvgMarkup('<!DOCTYPE svg [<!ENTITY xxe "1">]><svg/>'), null);
});

test("renderMarkdownInto renders Mermaid asynchronously with cache, view/source toggle, copy, lightbox zoom, and theme refresh", async () => {
  markdown.clearMermaidCache();
  let renderCalls = [];
  let initConfigs = [];
  const fakeMermaid = {
    initialize(cfg) { initConfigs.push(cfg); },
    async parse(code) { return Boolean(code && code.trim()); },
    async render(id, code) {
      const dark = Boolean(initConfigs[initConfigs.length - 1]?.themeVariables?.darkMode);
      renderCalls.push({ id, code, dark });
      const bg = dark ? "#1d222b" : "#ffffff";
      return {
        svg: `<svg id="${id}" viewBox="0 0 640 220" xmlns="http://www.w3.org/2000/svg"><title>牧场 Mermaid 架构图</title><style>#${id} .node rect { fill: ${bg}; stroke: #555; }</style><g class="node"><rect x="10" y="10" width="120" height="40"></rect><text>Node</text></g></svg>`,
      };
    },
  };

  const harness = buildMermaidCardHarness(SCREENSHOT_FLOWCHART, "h_flow_1");
  const mdWrap = makeMockEl("div");
  mdWrap.querySelectorAll = (sel) => (sel === '[data-md-mermaid="1"]' ? [harness.card] : []);

  const prevDoc = globalThis.document;
  const prevNav = globalThis.navigator;
  const copied = [];
  globalThis.document = {
    createElement: (tag) => (tag === "div" && !mdWrap._used ? ((mdWrap._used = true), mdWrap) : makeMockEl(tag)),
    body: makeMockEl("body"),
    getElementById: () => null,
    querySelectorAll: (sel) => (sel === '[data-md-mermaid="1"]' ? [harness.card] : []),
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { writeText: async (t) => { copied.push(t); } } },
  });

  const zoomed = [];
  let mediaLoadedCount = 0;
  try {
    const container = makeMockEl("div");
    markdown.renderMarkdownInto(container, "```mermaid\n" + SCREENSHOT_FLOWCHART + "\n```", {
      mermaid: fakeMermaid,
      themeKey: "dark",
      onOpenSvg: (el, title) => zoomed.push({ el, title }),
      onMediaLoaded: () => { mediaLoadedCount++; },
    });

    // Wait for async queue
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(renderCalls.length, 1, "Should render once via mermaid engine");
    assert.equal(renderCalls[0].dark, true, "Should initialize mermaid with dark theme");
    assert.equal(harness.card.classList.contains("is-ready"), true, "Card should transition to is-ready");
    assert.equal(harness.card.classList.contains("is-pending"), false);
    assert.equal(harness.zoomBtn.hidden, false, "Zoom button should become visible once SVG is rendered");
    assert.ok(harness.stage.innerHTML.includes('fill="#1d222b"'), "Dark node fill should be promoted");
    assert.ok(!/\sstyle="/i.test(harness.stage.innerHTML), "Rendered stage SVG must have zero inline style attributes");
    assert.equal(mediaLoadedCount, 1, "Should invoke onMediaLoaded after rendering");

    // Stage click & zoom button & Enter open lightbox
    harness.stage.dispatch("click", { target: { closest: () => null } });
    assert.equal(zoomed.length, 1);
    assert.equal(zoomed[0].title, "牧场 Mermaid 架构图");

    // Clicking <a> inside SVG does not trigger zoom
    harness.stage.dispatch("click", { target: { closest: (sel) => (sel === "a" ? {} : null) } });
    assert.equal(zoomed.length, 1);

    harness.zoomBtn.dispatch("click", { stopPropagation() {} });
    assert.equal(zoomed.length, 2);

    let prevented = false;
    harness.stage.dispatch("keydown", { key: "Enter", preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(zoomed.length, 3);

    // Toggle source <-> view
    assert.equal(harness.sourceEl.hidden, true);
    assert.equal(harness.stage.hidden, false);
    harness.srcBtn.dispatch("click", { stopPropagation() {} });
    assert.equal(harness.sourceEl.hidden, false);
    assert.equal(harness.stage.hidden, true);
    assert.equal(harness.srcBtn.getAttribute("aria-pressed"), "true");
    assert.equal(harness.srcBtn.textContent, "视图");

    harness.srcBtn.dispatch("click", { stopPropagation() {} });
    assert.equal(harness.sourceEl.hidden, true);
    assert.equal(harness.stage.hidden, false);
    assert.equal(harness.srcBtn.getAttribute("aria-pressed"), "false");
    assert.equal(harness.srcBtn.textContent, "源码");

    // Copy source button
    harness.copyBtn.dispatch("click", { stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(copied.length, 1);
    assert.equal(copied[0], SCREENSHOT_FLOWCHART);

    // Theme switch to light re-renders diagram with light palette
    await markdown.refreshMermaidDiagrams(globalThis.document, { mermaid: fakeMermaid, themeKey: "light" });
    assert.equal(renderCalls.length, 2, "Theme switch should render light version");
    assert.equal(renderCalls[1].dark, false);
    assert.ok(harness.stage.innerHTML.includes('fill="#ffffff"'), "Light node fill should be promoted");

    // Switching back to dark hits LRU cache (no extra mermaid.render call)
    await markdown.refreshMermaidDiagrams(globalThis.document, { mermaid: fakeMermaid, themeKey: "dark" });
    assert.equal(renderCalls.length, 2, "Switching back to cached dark theme must hit cache without re-rendering");
    assert.ok(harness.stage.innerHTML.includes('fill="#1d222b"'));
  } finally {
    globalThis.document = prevDoc;
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: prevNav });
  }
});

test("Invalid Mermaid syntax or engine failure gracefully falls back to source with readable XSS-safe error hint", async () => {
  markdown.clearMermaidCache();
  const brokenMermaid = {
    initialize() {},
    async parse() {
      throw new Error("Syntax error in text <img src=x onerror=alert(1)> near line 2");
    },
    async render() {
      throw new Error("should not reach render");
    },
  };

  const harness = buildMermaidCardHarness("flowchart LR\n  A ---> ???", "h_bad_1");
  const ok = await markdown.renderMermaidCard(harness.card, {
    mermaid: brokenMermaid,
    themeKey: "dark",
    onOpenSvg: () => {},
  });

  assert.equal(ok, false);
  assert.equal(harness.card.classList.contains("is-error"), true, "Card should enter is-error state");
  assert.equal(harness.card.classList.contains("is-pending"), false);
  assert.equal(harness.stage.hidden, true, "Stage should be hidden on error");
  assert.equal(harness.sourceEl.hidden, false, "Source code should be revealed on error");
  assert.equal(harness.srcBtn.hidden, true, "Source toggle should be hidden when already in fallback");
  assert.equal(harness.zoomBtn.hidden, true, "Zoom button should stay hidden on error");
  assert.equal(harness.errEl.hidden, false, "Error hint banner should be shown");
  assert.ok(harness.errEl.textContent.includes("已回退显示源码"), "Error hint should explain fallback cleanly");
  assert.ok(harness.errEl.textContent.includes("Syntax error in text"), "Error hint should include parser detail via textContent");
});

test("Offline zero-CDN policy, lazy loading, strict CSP, and drawer/CSS wiring guardrails", () => {
  const mdJs = fs.readFileSync(path.join(ROOT, "static/markdown.js"), "utf8");
  const drawerJs = fs.readFileSync(path.join(ROOT, "static/drawer.js"), "utf8");
  const css = fs.readFileSync(path.join(ROOT, "static/style.css"), "utf8");
  const html = fs.readFileSync(path.join(ROOT, "static/index.html"), "utf8");

  assert.equal(markdown.MERMAID_SCRIPT_URL, "../../vendor/mermaid/mermaid.min.js", "Must reuse Collie Hub local same-origin vendor mermaid");
  for (const cdn of ["unpkg.com", "jsdelivr", "cdnjs", "cdn.", "esm.sh"]) {
    assert.ok(!mdJs.includes(cdn), `markdown.js must never reference external CDN (${cdn})`);
  }
  assert.ok(!html.includes("mermaid"), "index.html must NOT eagerly load mermaid.min.js (lazy load on demand)");
  assert.equal(/\sstyle=/.test(html), false, "index.html must stay 100% free of inline style attributes");

  assert.ok(css.includes(".md-mermaid-sandbox"), "style.css must define CSP-clean .md-mermaid-sandbox");
  assert.ok(css.includes(".md-mermaid-wrap") && css.includes(".md-mermaid-stage") && css.includes(".md-mermaid-error"), "style.css must style Mermaid cards and error fallback");
  assert.ok(css.includes(".md-mermaid-stage > svg.is-wide") && css.includes(".md-mermaid-stage > svg.is-xwide"), "style.css must keep wide LR diagrams readable with horizontal scroll");
  assert.ok(drawerJs.includes("rescopeClonedSvgIds") && drawerJs.includes('currentView.type === "pending"'), "drawer.js must re-scope cloned SVG IDs in lightbox and reposition pending cards on media load");

  const darkCfg = markdown.buildMermaidConfig(true);
  const lightCfg = markdown.buildMermaidConfig(false);
  assert.equal(darkCfg.securityLevel, "strict");
  assert.equal(darkCfg.htmlLabels, false);
  assert.equal(darkCfg.flowchart.htmlLabels, false);
  assert.equal(darkCfg.themeVariables.darkMode, true);
  assert.equal(lightCfg.themeVariables.darkMode, false);
});

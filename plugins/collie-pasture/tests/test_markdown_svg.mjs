import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const markdown = require(path.join(ROOT, "static/markdown.js"));

test("Normal ```svg fenced block renders as inline SVG card with viewBox, --collie-* vars, scoped IDs, and CSP-clean attributes", () => {
  const sample = [
    "按约定，先给你看原型图：",
    "",
    "```svg",
    '<svg viewBox="0 0 920 520" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;font-family:Inter,sans-serif">',
    "  <title>Workflow Runner 原型图</title>",
    "  <defs>",
    '    <linearGradient id="bgGrad" x1="0" y1="0" x2="1" y2="1">',
    '      <stop offset="0%" stop-color="var(--collie-bg, #f8fafc)"/>',
    '      <stop offset="100%" stop-color="var(--collie-surface, #ffffff)"/>',
    "    </linearGradient>",
    "  </defs>",
    "  <!-- Top Bar -->",
    '  <rect x="0" y="0" width="920" height="520" rx="12" fill="url(#bgGrad)" stroke="var(--collie-border, #e2e8f0)"/>',
    '  <text x="20" y="30" font-size="15" font-weight="700" fill="var(--collie-text, #0f172a)">Workflow Runner</text>',
    '  <text x="255" y="29" font-size="11" fill="var(--collie-muted, #64748b)">YAML 源码</text>',
    "</svg>",
    "```",
  ].join("\n");

  const html = markdown.renderMarkdownToHtml(sample);
  assert.ok(html.includes('class="md-svg-wrap" data-md-svg="1"'), "Should render interactive SVG wrapper");
  assert.ok(html.includes('<div class="md-svg-stage"'), "Should render SVG stage");
  assert.ok(html.includes("<svg ") && html.includes('xmlns="http://www.w3.org/2000/svg"'), "Should include SVG root with namespace");
  assert.ok(html.includes('viewBox="0 0 920 520"'), "Should preserve viewBox");
  assert.ok(html.includes('font-family="Inter,sans-serif"'), "Should promote safe font-family from inline style");
  assert.ok(!/\sstyle="/i.test(html), "Must not emit inline style attributes (strict CSP style-src 'self')");
  assert.ok(html.includes("var(--collie-bg, #f8fafc)"), "Should preserve --collie-* CSS variables");
  assert.ok(html.includes("var(--collie-border, #e2e8f0)"), "Should preserve --collie-border");
  assert.ok(html.includes("var(--collie-text, #0f172a)"), "Should preserve --collie-text");
  assert.ok(html.includes("<linearGradient "), "Should preserve canonical camelCase SVG tags");
  assert.ok(!html.includes("<!-- Top Bar -->"), "Should strip XML comments");

  // ID scoping: defs id and url(#...) must be rewritten consistently
  const scopeMatch = html.match(/data-svg-scope="(psvg_[a-z0-9]+)"/);
  assert.ok(scopeMatch, "Should assign deterministic data-svg-scope");
  const scopeId = scopeMatch[1];
  assert.ok(html.includes(`id="${scopeId}_bgGrad"`), "Should scope gradient id");
  assert.ok(html.includes(`fill="url(#${scopeId}_bgGrad)"`), "Should rewrite url(#bgGrad) to scoped id");

  // Also preserves escaped source code in hidden <pre> for source toggle
  assert.ok(html.includes('class="md-pre md-svg-source" hidden'), "Should include hidden source view");
  assert.ok(html.includes("&lt;svg viewBox=&quot;0 0 920 520&quot;"), "Source view should be HTML-escaped");
});

test("SVG without viewBox synthesizes viewBox from numeric width/height and removes root width/height", () => {
  const out = markdown.sanitizeSvgMarkup('<svg width="640" height="360"><rect width="640" height="360" fill="#fff"/></svg>');
  assert.ok(out, "Should sanitize valid SVG");
  assert.ok(out.includes('viewBox="0 0 640 360"'), "Should synthesize viewBox from width/height");
  assert.ok(!/<svg[^>]*\s(?:width|height)=/i.test(out), "Root <svg> should omit fixed width/height for responsive CSS");
});

test("Strict XSS sanitization strips dangerous tags, on* handlers, unsafe protocols, and external URLs", () => {
  const malicious = [
    "```svg",
    '<svg viewBox="0 0 200 100" onload="alert(1)" ONCLICK="evil()">',
    "  <script>alert('xss')</script>",
    '  <foreignObject width="100" height="100"><body xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="alert(1)"/></body></foreignObject>',
    '  <iframe src="https://evil.example"></iframe>',
    '  <object data="https://evil.example/a.swf"></object>',
    '  <embed src="https://evil.example/b.swf"/>',
    '  <style>@import url("https://evil.example/a.css"); rect { fill: red; }</style>',
    '  <image href="https://evil.example/pixel.png" width="10" height="10"/>',
    '  <animate attributeName="href" to="javascript:alert(1)"/>',
    '  <a href="javascript:alert(1)"><text x="10" y="20">bad js link</text></a>',
    '  <a xlink:href="&#106;avascript:alert(2)"><text x="10" y="40">entity js link</text></a>',
    '  <a href="data:text/html,<script>alert(3)</script>"><text x="10" y="60">data link</text></a>',
    '  <a href="https://example.com/docs"><text x="10" y="80">safe link</text></a>',
    '  <rect x="0" y="0" width="200" height="100" onmouseover="alert(9)" fill="url(https://evil.example/x.svg#g)" stroke="var(--collie-line, #ccc)"/>',
    '  <circle cx="50" cy="50" r="20" style="fill:var(--collie-accent);background:url(javascript:alert(1));opacity:0.8"/>',
    "</svg>",
    "```",
  ].join("\n");

  const html = markdown.renderMarkdownToHtml(malicious);
  const stageStart = html.indexOf('<div class="md-svg-stage"');
  const stageEnd = html.indexOf('<pre class="md-pre md-svg-source"');
  assert.ok(stageStart >= 0 && stageEnd > stageStart, "Should render sanitized SVG stage");
  const stageHtml = html.slice(stageStart, stageEnd);

  assert.ok(!/<script\b/i.test(stageHtml), "Must strip <script>");
  assert.ok(!/alert\('xss'\)/i.test(stageHtml), "Must strip <script> text body");
  assert.ok(!/<foreignObject\b/i.test(stageHtml), "Must strip <foreignObject>");
  assert.ok(!/<iframe\b/i.test(stageHtml), "Must strip <iframe>");
  assert.ok(!/<object\b/i.test(stageHtml), "Must strip <object>");
  assert.ok(!/<embed\b/i.test(stageHtml), "Must strip <embed>");
  assert.ok(!/<style\b/i.test(stageHtml), "Must strip <style>");
  assert.ok(!/<image\b/i.test(stageHtml), "Must strip <image>");
  assert.ok(!/<animate\b/i.test(stageHtml), "Must strip <animate>");
  assert.ok(!/\son[a-z]+\s*=/i.test(stageHtml), "Must strip all on* event attributes");
  assert.ok(!/javascript:/i.test(stageHtml), "Must strip javascript: protocols (including entity-encoded)");
  assert.ok(!/data:text\/html/i.test(stageHtml), "Must strip data: protocols");
  assert.ok(!/evil\.example/i.test(stageHtml), "Must strip external evil URLs");
  assert.ok(!/\sstyle="/i.test(stageHtml), "Must not emit inline style attribute");

  // Safe elements and attributes survive
  assert.ok(stageHtml.includes('href="https://example.com/docs"'), "Should allow safe https:// link on <a>");
  assert.ok(stageHtml.includes('target="_blank" rel="noopener noreferrer"'), "Safe <a> should enforce noopener noreferrer");
  assert.ok(stageHtml.includes('stroke="var(--collie-line, #ccc)"'), "Should keep safe stroke attr on rect");
  assert.ok(stageHtml.includes('fill="var(--collie-accent)"'), "Should promote safe fill from style");
  assert.ok(stageHtml.includes('opacity="0.8"'), "Should promote safe opacity from style");
});

test("Malformed, non-SVG, DTD/ENTITY, or empty ```svg blocks safely fall back to fenced code blocks", () => {
  const cases = [
    ["empty", "```svg\n   \n```"],
    ["non-svg root", "```svg\n<div>not an svg</div>\n```"],
    ["unclosed tag", "```svg\n<svg viewBox=\"0 0 100 100\"><rect x=\"0\" y=\"0\"></svg>\n```"],
    ["mismatched tag", "```svg\n<svg viewBox=\"0 0 100 100\"><g></rect></svg>\n```"],
    ["unquoted attr", "```svg\n<svg viewBox=0><rect x=1/></svg>\n```"],
    ["doctype entity", "```svg\n<!DOCTYPE svg [<!ENTITY xxe \"boom\">]><svg><text>&xxe;</text></svg>\n```"],
    ["xml-stylesheet pi", "```svg\n<?xml-stylesheet type=\"text/xsl\" href=\"https://evil.example/x.xsl\"?><svg/>```"],
    ["unterminated comment", "```svg\n<svg><!-- oops</svg>\n```"],
    ["trailing junk", "```svg\n<svg></svg><script>alert(1)</script>\n```"],
  ];

  for (const [label, md] of cases) {
    const html = markdown.renderMarkdownToHtml(md);
    assert.ok(!html.includes('data-md-svg="1"'), `[${label}] must NOT render as inline SVG`);
    assert.ok(html.includes('class="md-pre-wrap"'), `[${label}] must fall back to standard code block`);
    assert.ok(!/<script\b/i.test(html), `[${label}] fallback must remain HTML-escaped`);
  }

  // Non-svg code blocks remain untouched
  const jsHtml = markdown.renderMarkdownToHtml("```js\nconst s = '<svg></svg>';\n```");
  assert.ok(!jsHtml.includes('data-md-svg="1"'));
  assert.ok(jsHtml.includes('<div class="md-code-lang">js</div>'));
});

test("renderMarkdownInto wires source toggle and click-to-zoom lightbox callbacks with zero inline handlers", () => {
  function makeEl(tag) {
    const listeners = new Map();
    const attrs = new Map();
    const classes = new Set();
    return {
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      hidden: false,
      children: [],
      classList: {
        toggle(cls, force) {
          if (force === undefined) {
            if (classes.has(cls)) classes.delete(cls);
            else classes.add(cls);
          } else if (force) classes.add(cls);
          else classes.delete(cls);
        },
        contains: (cls) => classes.has(cls),
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      dispatch(ev, payload) {
        for (const fn of listeners.get(ev) || []) fn(payload || {});
      },
      replaceChildren(...nodes) { this.children = nodes; },
      appendChild(n) { this.children.push(n); return n; },
    };
  }

  const svgTitleNode = { textContent: "Agent 办公室架构图" };
  const svgNode = {
    tagName: "SVG",
    querySelector: (sel) => (sel === "title" ? svgTitleNode : null),
    cloneNode: () => ({ tagName: "SVG", cloned: true }),
  };
  const stage = makeEl("div");
  stage.querySelector = (sel) => (sel === "svg" ? svgNode : null);
  const sourceEl = makeEl("pre");
  sourceEl.hidden = true;
  const srcBtn = makeEl("button");
  const zoomBtn = makeEl("button");
  const card = makeEl("div");
  card.querySelector = (sel) => {
    if (sel === ".md-svg-stage") return stage;
    if (sel === ".md-svg-source") return sourceEl;
    if (sel === '[data-svg-action="source"]') return srcBtn;
    if (sel === '[data-svg-action="zoom"]') return zoomBtn;
    return null;
  };

  const mdWrap = makeEl("div");
  mdWrap.querySelectorAll = (sel) => (sel === '[data-md-svg="1"]' ? [card] : []);
  const prevDoc = globalThis.document;
  globalThis.document = { createElement: () => mdWrap };

  const zoomed = [];
  try {
    const container = makeEl("div");
    markdown.renderMarkdownInto(
      container,
      "```svg\n<svg viewBox=\"0 0 400 200\"><title>Agent 办公室架构图</title><rect width=\"400\" height=\"200\"/></svg>\n```",
      { onOpenSvg: (el, name) => zoomed.push({ el, name }) }
    );

    // Click stage opens lightbox
    stage.dispatch("click", { target: { closest: () => null } });
    assert.equal(zoomed.length, 1);
    assert.equal(zoomed[0].el, svgNode);
    assert.equal(zoomed[0].name, "Agent 办公室架构图");

    // Clicking an <a> inside SVG does NOT trigger lightbox
    stage.dispatch("click", { target: { closest: (sel) => (sel === "a" ? {} : null) } });
    assert.equal(zoomed.length, 1);

    // Clicking zoom button opens lightbox
    zoomBtn.dispatch("click", { stopPropagation() {} });
    assert.equal(zoomed.length, 2);

    // Keyboard Enter on stage opens lightbox
    let prevented = false;
    stage.dispatch("keydown", { key: "Enter", preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(zoomed.length, 3);

    // Toggle source view on and off
    assert.equal(sourceEl.hidden, true);
    assert.equal(stage.hidden, false);
    srcBtn.dispatch("click", { stopPropagation() {} });
    assert.equal(sourceEl.hidden, false);
    assert.equal(stage.hidden, true);
    assert.equal(srcBtn.getAttribute("aria-pressed"), "true");
    assert.equal(srcBtn.textContent, "视图");

    srcBtn.dispatch("click", { stopPropagation() {} });
    assert.equal(sourceEl.hidden, true);
    assert.equal(stage.hidden, false);
    assert.equal(srcBtn.getAttribute("aria-pressed"), "false");
    assert.equal(srcBtn.textContent, "源码");
  } finally {
    globalThis.document = prevDoc;
  }
});

test("Static CSS, index.html, and drawer.js wire --collie-* tokens, responsive SVG sizing, and SVG lightbox cleanly", () => {
  const css = fs.readFileSync(path.join(ROOT, "static/style.css"), "utf8");
  const html = fs.readFileSync(path.join(ROOT, "static/index.html"), "utf8");
  const drawerJs = fs.readFileSync(path.join(ROOT, "static/drawer.js"), "utf8");

  for (const token of ["--collie-bg:", "--collie-surface:", "--collie-border:", "--collie-text:", "--collie-muted:", "--collie-line:", "--collie-accent:"]) {
    assert.ok(css.includes(token), `style.css must define ${token}`);
  }
  assert.ok(css.includes(".md-svg-stage > svg") && css.includes("max-width: 100%") && css.includes("height: auto"), "style.css must size inline SVG responsively");
  assert.ok(css.includes(".lightbox-svg > svg"), "style.css must style SVG in lightbox");
  assert.ok(html.includes('id="lightbox-svg"'), "index.html must include #lightbox-svg container");
  assert.equal(/\sstyle=/.test(html), false, "index.html must remain 100% free of inline style attributes");
  assert.ok(drawerJs.includes("openSvgLightbox") && drawerJs.includes("onOpenSvg:"), "drawer.js must wire SVG lightbox callback");
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const markdown = require(path.join(ROOT, "static/markdown.js"));

test("```metrics renders multi-column KPI strip with pos/neg/neutral delta classification and strict XSS escaping", () => {
  const sample = [
    "`ocr-det-l20-extreme-opt` 已完成主检测 `data.content.general_ocr_detection` L20 极致优化：",
    "",
    "```metrics",
    "饱和吞吐|253.2 QPS|+32.8% vs R0 (2.62× A10)",
    "稳态 3×180s|240.3 QPS|129,768 请求 0 错",
    "峰值显存|5.7 GiB|-52.5% (348.9W TDP 墙)",
    "100% 推全省卡|51.6 A100|~205.0 万元/年",
    "```",
  ].join("\n");

  const html = markdown.renderMarkdownToHtml(sample, {
    workers: [{ name: "ocr-det-l20-extreme-opt", status: "waiting" }],
  });

  assert.ok(html.includes('class="md-metrics" role="region" aria-label="核心指标" data-cols="4" data-count="4"'), "4 KPIs should use 4-col grid");
  assert.ok(html.includes('<dt class="md-metric-label">饱和吞吐</dt><dd class="md-metric-val">253.2 QPS</dd><dd class="md-metric-delta is-pos">+32.8% vs R0 (2.62× A10)</dd>'));
  assert.ok(html.includes('<dt class="md-metric-label">稳态 3×180s</dt><dd class="md-metric-val">240.3 QPS</dd><dd class="md-metric-delta">129,768 请求 0 错</dd>'));
  assert.ok(html.includes('<dt class="md-metric-label">峰值显存</dt><dd class="md-metric-val">5.7 GiB</dd><dd class="md-metric-delta is-neg">-52.5% (348.9W TDP 墙)</dd>'));
  assert.ok(html.includes('<dt class="md-metric-label">100% 推全省卡</dt><dd class="md-metric-val">51.6 A100</dd><dd class="md-metric-delta">~205.0 万元/年</dd>'));
  assert.ok(html.includes('class="md-worker-chip"') && html.includes('data-open-worker="ocr-det-l20-extreme-opt"') && html.includes('data-worker-status="waiting"'));
  assert.ok(html.includes('<code class="md-code">data.content.general_ocr_detection</code>'));
  assert.ok(!/\sstyle="/i.test(html), "Must not emit inline style attributes");

  // Colon syntax, 5 items -> 3 cols, escaped pipe, XSS escaped, and invalid fallback
  const colonHtml = markdown.renderMarkdownToHtml([
    "```metrics",
    "- QPS：320",
    "延迟: 12ms",
    "A \\| B | <script>alert(1)</script> | ↑ +10%",
    "内存 | 4.2G | ↓ -15%",
    "错误率 | 0%",
    "```",
  ].join("\n"));
  assert.ok(colonHtml.includes('data-cols="3" data-count="5"'));
  assert.ok(colonHtml.includes("A | B"));
  assert.ok(colonHtml.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(!colonHtml.includes("<script>"));

  const fallbackHtml = markdown.renderMarkdownToHtml("```metrics\njust plain text without delimiter\n```");
  assert.ok(!fallbackHtml.includes('class="md-metrics"'), "Unparseable metrics must fall back to code block");
  assert.ok(fallbackHtml.includes('class="md-pre-wrap"'));
});

test("```steps renders vertical timeline with done/active/error/todo nodes, inline formatting, and XSS safety", () => {
  const sample = [
    "```steps",
    "[x] 核对主程序渲染器 | 已对齐 `19-markdown-visuals.js`",
    "[~] 优化青青草原样式 | [设计稿](https://example.com/spec)",
    "[!] 拦截注入 | <img src=x onerror=alert(1)>",
    "4. [ ] 全量单测验收 | 跑通 Node \\| Python \\| strict",
    "```",
  ].join("\n");

  const html = markdown.renderMarkdownToHtml(sample);
  assert.ok(html.includes('<ol class="md-steps" aria-label="执行步骤">'));
  assert.ok(html.includes('<li class="md-step is-done">'));
  assert.ok(html.includes('<li class="md-step is-active">'));
  assert.ok(html.includes('<li class="md-step is-error">'));
  assert.ok(html.includes('<li class="md-step is-todo">'));
  assert.ok(html.includes('<code class="md-code">19-markdown-visuals.js</code>'));
  assert.ok(html.includes('<a class="md-link" href="https://example.com/spec" target="_blank" rel="noopener noreferrer">设计稿</a>'));
  assert.ok(html.includes("跑通 Node | Python | strict"));
  assert.ok(!html.includes("<img ") && html.includes("&lt;img src=x onerror=alert(1)&gt;"));

  const fallbackHtml = markdown.renderMarkdownToHtml("```steps\nnot a step\n```");
  assert.ok(!fallbackHtml.includes('class="md-steps"'));
  assert.ok(fallbackHtml.includes('class="md-pre-wrap"'));
});

test("GitHub Callouts render all 5 variants with icons, localized labels, nested blocks, and backward-compatible classes", () => {
  const kinds = [
    ["NOTE", "说明"],
    ["TIP", "提示"],
    ["IMPORTANT", "重要"],
    ["WARNING", "注意"],
    ["CAUTION", "风险"],
  ];
  for (const [k, label] of kinds) {
    const md = [
      `> [!${k}] 自定义标题`,
      "> 正文含 `code` 和 **强调**",
      "> - 列表项 1",
    ].join("\n");
    const html = markdown.renderMarkdownToHtml(md);
    assert.ok(html.includes(`<blockquote class="md-quote md-quote-${k.toLowerCase()}">`), `Must keep backward-compatible class for ${k}`);
    assert.ok(html.includes('class="md-callout-head"') && html.includes('class="md-callout-ico"'), `${k} must render callout header + SVG icon`);
    assert.ok(html.includes(`${label} · 自定义标题`), `${k} must render localized label + title`);
    assert.ok(html.includes('class="md-callout-body"') && html.includes('<ul class="md-list">'), `${k} must render nested markdown body`);
  }
});

test("<details>/<summary> supports single-line, multi-line, open attribute, nested blocks, and blocks XSS attributes", () => {
  const md = [
    "<details open>",
    "<summary>展开 **详细指标**</summary>",
    "",
    "- 第一项 `a_b_c`",
    "- 第二项",
    "</details>",
    "",
    "<details><summary>单行折叠</summary>内容区</details>",
    "",
    '<details onclick="alert(1)"><summary>恶意属性</summary>bad</details>',
  ].join("\n");

  const html = markdown.renderMarkdownToHtml(md);
  assert.ok(html.includes('<details class="md-fold" open><summary>展开 <strong>详细指标</strong></summary><div class="md-fold-body"><ul class="md-list">'));
  assert.ok(html.includes('<details class="md-fold"><summary>单行折叠</summary><div class="md-fold-body"><p class="md-p">内容区</p></div></details>'));
  assert.ok(!/<details[^>]*onclick/i.test(html), "Must never allow event handler attributes on <details>");
  assert.ok(!/\sstyle="/i.test(html), "Must remain free of inline style attributes");
});

test("```html-card strictly sanitizes untrusted HTML, preserves safe structure/SVG, and strips all XSS vectors", () => {
  const md = [
    '```html-card title="性能概览"',
    '<div class="card" style="background:url(javascript:alert(1))" onclick="evil()">',
    "  <h3>核心结论</h3>",
    "  <script>alert('xss')</script>",
    "  <style>body { display: none }</style>",
    '  <iframe src="https://evil.example"></iframe>',
    '  <img src="x" onerror="alert(2)">',
    '  <p>详见 <a href="https://example.com/report" onmouseover="bad()">完整报告</a> 和 <a href="javascript:alert(3)">坏链</a></p>',
    '  <svg viewBox="0 0 40 20"><rect width="40" height="20" fill="var(--collie-accent)"/></svg>',
    "</div>",
    "```",
  ].join("\n");

  const html = markdown.renderMarkdownToHtml(md);
  const stageStart = html.indexOf('<div class="md-html-card-stage">');
  const stageEnd = html.indexOf('<pre class="md-pre md-html-card-source"');
  assert.ok(stageStart >= 0 && stageEnd > stageStart, "Should render sanitized HTML card wrapper");
  const stageHtml = html.slice(stageStart, stageEnd);

  assert.ok(html.includes('<span class="md-html-card-title">性能概览</span>'));
  assert.ok(stageHtml.includes("<h3>核心结论</h3>"));
  assert.ok(stageHtml.includes('href="https://example.com/report" target="_blank" rel="noopener noreferrer"'));
  assert.ok(stageHtml.includes("<svg ") && stageHtml.includes('viewBox="0 0 40 20"'));
  assert.ok(!/<script\b/i.test(stageHtml) && !stageHtml.includes("alert('xss')"));
  assert.ok(!/<style\b/i.test(stageHtml) && !stageHtml.includes("display: none"));
  assert.ok(!/<iframe\b/i.test(stageHtml));
  assert.ok(!/<img\b/i.test(stageHtml));
  assert.ok(!/\son[a-z]+\s*=/i.test(stageHtml));
  assert.ok(!/\sstyle="/i.test(stageHtml));
  assert.ok(!/javascript:/i.test(stageHtml));
});

test("Worker chips, inline citations [label](#eID), <kbd>, ==mark==, snake_case safety, and aligned numeric tables", () => {
  const md = [
    "已由 worker-alpha 和 `worker-beta` 处理，详见 [首条方案](#e108)，按 <kbd>⌘K</kbd> 搜索 ==重点结论==。",
    "保留标识符 data.content.general_ocr_detection 不被斜体化。",
    "",
    "| 指标 | 数值 | 备注 |",
    "| :--- | ---: | :---: |",
    "| P99 | 82.0 ms | 通过 |",
  ].join("\n");

  const html = markdown.renderMarkdownToHtml(md, {
    workers: [
      { name: "worker-alpha", status: "working" },
      { name: "worker-beta", status: "done", ended: true },
    ],
    resolveCite: (eid) => (eid === "e108" ? { tip: "3m前 · 首条方案", isPending: true } : null),
  });

  assert.ok(html.includes('data-open-worker="worker-alpha" data-worker-status="working"'));
  assert.ok(html.includes('data-open-worker="worker-beta" data-worker-status="ended"'));
  assert.ok(html.includes('class="md-cite-pill" href="#e108" data-goto="e108"'));
  assert.ok(html.includes('class="cite-pending-dot"'));
  assert.ok(html.includes('<kbd class="md-kbd">⌘K</kbd>'));
  assert.ok(html.includes('<mark class="md-mark">重点结论</mark>'));
  assert.ok(html.includes("data.content.general_ocr_detection") && !html.includes("<em>ocr</em>"));
  assert.ok(html.includes('class="is-align-right is-num">82.0 ms</td>'));
  assert.ok(html.includes('class="is-align-center">通过</td>'));
  assert.ok(!/\sstyle="/i.test(html));
});

test("renderMarkdownInto wires worker chips, citations, and html-card source toggle with zero inline handlers", () => {
  function makeEl(tag, attrsInit) {
    const listeners = new Map();
    const attrs = new Map(Object.entries(attrsInit || {}));
    const classes = new Set();
    return {
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      hidden: false,
      dataset: {},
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

  const workerChip = makeEl("a");
  workerChip.dataset.openWorker = "ocr-det-l20-extreme-opt";
  const citePill = makeEl("a");
  citePill.dataset.goto = "e42";
  const htmlStage = makeEl("div");
  const htmlSource = makeEl("pre");
  htmlSource.hidden = true;
  const htmlSrcBtn = makeEl("button");
  const htmlCard = makeEl("section");
  htmlCard.querySelector = (sel) => {
    if (sel === ".md-html-card-stage") return htmlStage;
    if (sel === ".md-html-card-source") return htmlSource;
    if (sel === '[data-html-action="source"]') return htmlSrcBtn;
    return null;
  };

  const mdWrap = makeEl("div");
  mdWrap.querySelectorAll = (sel) => {
    if (sel === '[data-md-html-card="1"]') return [htmlCard];
    if (sel === "a.md-worker-chip[data-open-worker]") return [workerChip];
    if (sel === "a.md-cite-pill[data-goto]") return [citePill];
    return [];
  };

  const prevDoc = globalThis.document;
  globalThis.document = { createElement: () => mdWrap };

  const openedWorkers = [];
  const clickedCites = [];
  try {
    const container = makeEl("div");
    markdown.renderMarkdownInto(
      container,
      "`ocr-det-l20-extreme-opt` 参考 [上文](#e42)\n\n```html-card\n<p>hi</p>\n```",
      {
        workers: [{ name: "ocr-det-l20-extreme-opt", status: "waiting" }],
        onOpenWorker: (name) => openedWorkers.push(name),
        onCiteClick: (eid) => clickedCites.push(eid),
      }
    );

    let wPrev = false;
    workerChip.dispatch("click", { preventDefault() { wPrev = true; }, stopPropagation() {} });
    assert.equal(wPrev, true);
    assert.deepEqual(openedWorkers, ["ocr-det-l20-extreme-opt"]);

    let cPrev = false;
    citePill.dispatch("click", { preventDefault() { cPrev = true; }, stopPropagation() {} });
    assert.equal(cPrev, true);
    assert.deepEqual(clickedCites, ["e42"]);

    htmlSrcBtn.dispatch("click", { stopPropagation() {} });
    assert.equal(htmlSource.hidden, false);
    assert.equal(htmlStage.hidden, true);
    assert.equal(htmlSrcBtn.getAttribute("aria-pressed"), "true");
    assert.equal(htmlSrcBtn.textContent, "预览");
  } finally {
    globalThis.document = prevDoc;
  }
});

test("Static CSS and drawer.js align rich tokens, responsive metrics/mobile, shared pipeline, and strict CSP", () => {
  const css = fs.readFileSync(path.join(ROOT, "static/style.css"), "utf8");
  const drawerJs = fs.readFileSync(path.join(ROOT, "static/drawer.js"), "utf8");

  for (const token of [
    "--link-ul:",
    "--code-inline-bg:",
    "--code-link-bg:",
    "--co-note:",
    "--co-tip:",
    "--co-important:",
    "--co-warn:",
    "--co-caution:",
  ]) {
    assert.ok(css.includes(token), `style.css must define ${token}`);
  }
  for (const sel of [
    ".md-metrics",
    ".md-metrics-grid",
    ".md-metric-delta.is-pos",
    ".md-metric-delta.is-neg",
    "ol.md-steps",
    "li.md-step",
    "a.md-worker-chip",
    "a.md-cite-pill",
    "details.md-fold",
    ".md-html-card",
    ".md-callout-head",
    ".chat-msg-decision-wrap .btn.decision-opt-btn",
    "@media (max-width: 480px)",
  ]) {
    assert.ok(css.includes(sel), `style.css must style ${sel}`);
  }
  assert.ok(css.includes('content: "\\2197"'), "External links must render subtle ↗ indicator");
  assert.ok(css.includes('content: "\\203A"'), "Worker chips must render subtle › chevron");
  for (const sel of [
    ".md-table-card",
    ".md-table-acts",
    ".md-table-act-btn",
    ".md-status",
    '.md-metric[data-tone="ok"]',
    '.md-metric[data-tone="danger"]',
  ]) {
    assert.ok(css.includes(sel), `style.css must style ${sel}`);
  }
  assert.ok(drawerJs.includes("collectKnownWorkersMap") && drawerJs.includes("onOpenWorker:") && drawerJs.includes("onCiteClick:"));
  assert.ok(drawerJs.includes("openWorkerByName") && drawerJs.includes("syncWorkerChipsInDom"));
});

test("GFM single-dash table separators (including |-|-|-| directly after heading paragraph) render identically to Collie", () => {
  // Bold title line immediately followed by |-|-|-| table
  const userReported = [
    "**必看文档速查（其余 4 篇为规划清单/底稿/占位页，可跳过）**",
    "| 场景 | 文档 | 什么时候点开 |",
    "|-|-|-|",
    "| 查 ID / 权限 / 避坑 | [平台总览（根）](https://docs.example.com/wiki/root) | 查服务 ID、审批人与网关配置避坑指南 |",
    "| 本地联调 / 发版 | [开发联调手册](https://docs.example.com/wiki/dev) | 改代码或上线时查本地多进程启动、测试泳道与最新发版顺序 |",
    "| 对齐系统边界 | [架构与运行现状](https://docs.example.com/wiki/arch) | 看分层权责、多套工作流归属与线上工单成熟度 |",
    "| 迁移/工单口径 | [任务生命周期设计](https://docs.example.com/wiki/task) | 查任务七态、合单规则、稳定性约束与验收门槛 |",
    "| 规划垂类服务 | [服务调研汇总](https://docs.example.com/wiki/service) | 看服务分布、操作画像与一期试点边界 |",
    "| Agent/CLI 查服 | [CLI 开发手册](https://docs.example.com/wiki/cli) | 用 `demo_cli v0.2.0` 查配额/服务与跑 5 类 dry-run 预览 |",
  ].join("\n");

  const html = markdown.renderMarkdownToHtml(userReported);
  assert.ok(html.includes('<p class="md-p"><strong>必看文档速查（其余 4 篇为规划清单/底稿/占位页，可跳过）</strong></p>'), "Lead line must split cleanly into paragraph before table");
  assert.ok(html.includes('class="md-table-card" data-table-card="1" data-cols="3"'), "Must wrap rendered table in Collie-aligned .md-table-card");
  assert.ok(html.includes('data-copy-table="tsv"') && html.includes('data-copy-table="md"'), "Must include TSV and MD copy buttons");
  assert.ok(html.includes('<table class="md-table"><thead><tr><th scope="col">场景</th><th scope="col">文档</th><th scope="col">什么时候点开</th></tr></thead><tbody>'), "Headers must render as <thead>");
  assert.equal((html.match(/<tbody><tr>|<\/tr><tr>/g) || []).length, 6, "Must render all 6 body rows");
  assert.ok(html.includes('<code class="md-code">demo_cli v0.2.0</code>'), "Inline code inside table cells must render");
  assert.ok(html.includes('href="https://docs.example.com/wiki/root"'), "Links inside table cells must render");
  assert.ok(!html.includes("|-|-|-|"), "Separator row must never leak as raw text");
  assert.ok(!/\sstyle="/i.test(html), "Must emit zero inline style attributes (strict CSP)");

  // Mixed single-dash alignment variants: | :-: | :-: | --- | --- | and |:---|:-:|-:|
  const mixedAlign = markdown.renderMarkdownToHtml([
    "| ID | Status | Task | Notes |",
    "| :-: | :-: | --- | --- |",
    "| 1 | OK | Build | Ready |",
  ].join("\n"));
  assert.ok(mixedAlign.includes('data-cols="4"'));
  assert.ok(mixedAlign.includes('<th scope="col" class="is-align-center">ID</th>'));
  assert.ok(mixedAlign.includes('<th scope="col" class="is-align-center">Status</th>'));
  assert.ok(mixedAlign.includes('<td class="is-align-center is-num">1</td>'));
  assert.ok(!mixedAlign.includes("| :-: |"));

  const compactAlign = markdown.renderMarkdownToHtml([
    "| Left | Center | Right |",
    "|:---|:-:|-:|",
    "| alpha | beta | gamma |",
  ].join("\n"));
  assert.ok(compactAlign.includes('<th scope="col">Left</th>'));
  assert.ok(compactAlign.includes('<th scope="col" class="is-align-center">Center</th>'));
  assert.ok(compactAlign.includes('<th scope="col" class="is-align-right">Right</th>'));
  assert.ok(compactAlign.includes('<td class="is-align-center">beta</td>'));
  assert.ok(compactAlign.includes('<td class="is-align-right">gamma</td>'));

  // 1-column GFM tables with single-dash variants
  for (const [sep, expectedCls] of [
    ["| - |", ""],
    ["| :- |", ""],
    ["| :-: |", ' class="is-align-center"'],
    ["| -: |", ' class="is-align-right"'],
  ]) {
    const oneCol = markdown.renderMarkdownToHtml(`| Col |\n${sep}\n| item |`);
    assert.ok(oneCol.includes('data-cols="1"'), `1-col ${sep} must render table`);
    assert.ok(oneCol.includes(`<th scope="col"${expectedCls}>Col</th>`), `1-col ${sep} alignment mismatch`);
  }

  // Outer-pipe-omitted GFM table with single dashes
  const noOuter = markdown.renderMarkdownToHtml("Metric | Delta\n:-|-:\nLatency | fast");
  assert.ok(noOuter.includes('data-cols="2"') && noOuter.includes('<th scope="col" class="is-align-right">Delta</th>'));

  // XSS inside single-dash table must stay strictly escaped
  const xssTable = markdown.renderMarkdownToHtml([
    "| Col | Link |",
    "|-|-|",
    '| <script>alert(1)</script> | [bad](javascript:alert(2)) <img src=x onerror=alert(3)> |',
  ].join("\n"));
  assert.ok(xssTable.includes("<table class=\"md-table\">"));
  assert.ok(!/<script\b/i.test(xssTable) && !/<img\b/i.test(xssTable) && !/javascript:/i.test(xssTable));
  assert.ok(xssTable.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
});

test("GFM single-dash table negative anti-false-positive guards match Collie md_table_single_dash_test.go", () => {
  const nonTableCases = [
    ["plain pipe lines without separator", "| Alpha | Beta |\n| Gamma | Delta |"],
    ["pipe row with empty cells (no dashes)", "| A | B |\n| | |\n| 1 | 2 |"],
    ["pipe row with single colons only", "| A | B |\n| : | : |\n| 1 | 2 |"],
    ["pipe row with double colons only", "| A | B |\n| :: | :: |\n| 1 | 2 |"],
    ["mixed dash and text cell", "| A | B |\n| - | text |\n| 1 | 2 |"],
    ["mixed valid cell and colon-only cell", "| A | B |\n| :-: | : |\n| 1 | 2 |"],
    ["space-split dashes inside cell", "| A | B |\n| - - | - |\n| 1 | 2 |"],
    ["colon inside dashes", "| A | B |\n| --:-- | - |\n| 1 | 2 |"],
    ["double leading colon", "| A | B |\n| ::- | - |\n| 1 | 2 |"],
    ["pipe line followed by lone dash (no pipe)", "foo | bar\n-\nbaz"],
    ["pipe line followed by hr dashes (no pipe)", "foo | bar\n---\nbaz"],
    ["pipe line followed by :-: without pipe", "foo | bar\n:-:\nbaz"],
    ["standalone separator without header", "| :-: | - |"],
  ];

  for (const [label, md] of nonTableCases) {
    const html = markdown.renderMarkdownToHtml(md);
    assert.ok(!html.includes("md-table-card") && !html.includes("<table"), `negative case (${label}) must NOT render as table; got: ${html}`);
  }

  const pipeThenHr = markdown.renderMarkdownToHtml("foo | bar\n---");
  assert.equal(pipeThenHr, '<p class="md-p">foo | bar</p><hr class="md-hr">', "pipe line followed by --- must stay paragraph + hr");
});

test("```metrics single-dash separator skip + 4th-column tone and inline [!ok|warn|danger|info:label] badges", () => {
  const metricsHtml = markdown.renderMarkdownToHtml([
    "```metrics",
    "| Metric | Value | Note | Tone |",
    "| - | -: | - | - |",
    "| Throughput | 1200/s | 达标 | ok |",
    "| Error Rate | 1.8% | 超阈值 | danger |",
    "```",
  ].join("\n"));
  assert.ok(metricsHtml.includes('class="md-metrics"'));
  assert.ok(!metricsHtml.includes('<dt class="md-metric-label">-</dt>'), "Single-dash separator row must be skipped");
  assert.ok(metricsHtml.includes('<div class="md-metric" data-tone="ok"><dt class="md-metric-label">Throughput</dt><dd class="md-metric-val">1200/s</dd><dd class="md-metric-delta">达标</dd></div>'));
  assert.ok(metricsHtml.includes('<div class="md-metric" data-tone="danger"><dt class="md-metric-label">Error Rate</dt><dd class="md-metric-val">1.8%</dd><dd class="md-metric-delta">超阈值</dd></div>'));

  const badgeHtml = markdown.renderMarkdownToHtml(
    "状态：[!ok:已验收]、[!warn:灰度中]，[!danger:阻断] [!info:<script>x</script>]"
  );
  assert.ok(badgeHtml.includes('<span class="md-nw"><span class="md-status is-ok">已验收</span>、</span>'));
  assert.ok(badgeHtml.includes('<span class="md-nw"><span class="md-status is-warn">灰度中</span>，</span>'));
  assert.ok(badgeHtml.includes('<span class="md-status is-danger">阻断</span>'));
  assert.ok(badgeHtml.includes('<span class="md-status is-info">&lt;script&gt;x&lt;/script&gt;</span>'));
  assert.ok(!/<script\b/i.test(badgeHtml));
  assert.ok(!/\sstyle="/i.test(badgeHtml));
});

test("renderMarkdownInto wires table copy buttons (TSV and Markdown) with strict CSP and zero inline handlers", async () => {
  function makeNode(tag, opts) {
    const o = opts || {};
    const listeners = new Map();
    const classes = new Set(o.classes || []);
    return {
      tagName: tag.toUpperCase(),
      textContent: o.text || "",
      dataset: Object.assign({}, o.dataset || {}),
      children: o.children || [],
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c),
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      dispatch(ev, payload) {
        for (const fn of listeners.get(ev) || []) fn(payload || {});
      },
      querySelector: o.querySelector || (() => null),
      querySelectorAll: o.querySelectorAll || (() => []),
      closest: o.closest || (() => null),
      replaceChildren() {},
      appendChild() {},
    };
  }

  const headRow = makeNode("tr", {
    children: [
      makeNode("th", { text: "场景" }),
      makeNode("th", { text: "数值", classes: ["is-align-right"] }),
    ],
  });
  const bodyRow = makeNode("tr", {
    children: [
      makeNode("td", { text: "A | B" }),
      makeNode("td", { text: "42" }),
    ],
  });
  const tableEl = makeNode("table", {
    querySelectorAll: (sel) => (sel === "tr" ? [headRow, bodyRow] : []),
  });
  const cardEl = makeNode("div", {
    querySelector: (sel) => (sel === "table" ? tableEl : null),
  });
  const tsvLbl = makeNode("span", { text: "复制表格" });
  const mdLbl = makeNode("span", { text: "MD" });
  const tsvBtn = makeNode("button", {
    dataset: { copyTable: "tsv" },
    closest: (sel) => (sel === "[data-table-card]" ? cardEl : null),
    querySelector: (sel) => (sel === ".md-copy-lbl" ? tsvLbl : null),
  });
  const mdBtn = makeNode("button", {
    dataset: { copyTable: "md" },
    closest: (sel) => (sel === "[data-table-card]" ? cardEl : null),
    querySelector: (sel) => (sel === ".md-copy-lbl" ? mdLbl : null),
  });
  const mdWrap = makeNode("div", {
    querySelectorAll: (sel) => (sel === "[data-copy-table]" ? [tsvBtn, mdBtn] : []),
  });

  const copied = [];
  const prevDoc = globalThis.document;
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  globalThis.document = { createElement: () => mdWrap };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { writeText: (txt) => { copied.push(txt); return Promise.resolve(); } } },
  });
  try {
    const container = makeNode("div");
    markdown.renderMarkdownInto(container, "| 场景 | 数值 |\n|-| -:|\n| A \\| B | 42 |");
    tsvBtn.dispatch("click", { preventDefault() {}, stopPropagation() {} });
    mdBtn.dispatch("click", { preventDefault() {}, stopPropagation() {} });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(copied[0], "场景\t数值\nA | B\t42");
    assert.equal(copied[1], "| 场景 | 数值 |\n| --- | ---: |\n| A \\| B | 42 |");
    assert.equal(tsvLbl.textContent, "已复制");
    assert.equal(mdLbl.textContent, "✓");
  } finally {
    globalThis.document = prevDoc;
    if (prevNavDesc) Object.defineProperty(globalThis, "navigator", prevNavDesc);
    else delete globalThis.navigator;
  }
});

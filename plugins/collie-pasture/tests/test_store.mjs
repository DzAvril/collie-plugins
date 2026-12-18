import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const store = require("../static/store.js");
const weather = require("../static/weather.js");
const layout = require("../static/layout.js");
const camera = require("../static/camera.js");
const sprites = require("../static/sprites.js");
const creatures = require("../static/creatures.js");
const drawer = require("../static/drawer.js");
const markdown = require("../static/markdown.js");
const actions = require("../static/actions.js");
const sound = require("../static/sound.js");
const rendererMod = require("../static/renderer.js");

test("strict 3-state classifier: blocked with ask_silenced===true is working, never attention", () => {
  const silenced = store.classifyWorker({
    name: "w1",
    status: "blocked",
    ask_silenced: true,
    ended: false,
    stopped: false,
    hibernating: false,
  });
  assert.equal(silenced.state, "working");
  assert.equal(silenced.silencedBlocked, true);

  const realBlocked = store.classifyWorker({
    name: "w2",
    status: "blocked",
    ask_silenced: false,
    ended: false,
    stopped: false,
    hibernating: false,
  });
  assert.equal(realBlocked.state, "attention");
  assert.equal(realBlocked.silencedBlocked, false);

  const errored = store.classifyWorker({ name: "w3", status: "error" });
  assert.equal(errored.state, "attention");

  const waiting = store.classifyWorker({ name: "w4", status: "waiting" });
  assert.equal(waiting.state, "scheduled");

  const timerBound = store.classifyWorker({ name: "w5", status: "idle" }, new Set(["w5"]));
  assert.equal(timerBound.state, "scheduled");

  const hibernated = store.classifyWorker({ name: "w6", status: "blocked", hibernating: true });
  assert.equal(hibernated.state, "barn");
});

test("pending classifier: --check goes to review note, never steals attention count", () => {
  const model = store.computePastureModel({
    superSnap: {
      router: { alive: true, status: "idle", kind: "claude", context: 35 },
      pending: [
        { id: "e10", kind: "opt", summary: "请选择方案", topic: "话题A", options: ["方案1", "方案2"] },
        { id: "e11", kind: "check", check: true, summary: "已完成交付请查阅", topic: "话题A" },
      ],
      entries: [
        { id: "e10", role: "collie", text: "请选择方案", options: ["方案1", "方案2"] },
        { id: "e11", role: "collie", text: "已完成交付请查阅", check: true },
      ],
      workers: [
        { name: "a1", status: "working", kind: "claude", topic: "话题A" },
        { name: "a2", status: "blocked", ask_silenced: true, kind: "codex", topic: "话题A" },
        { name: "a3", status: "blocked", ask_silenced: false, kind: "agy", topic: "话题B" },
        { name: "a4", status: "done", ended: true, kind: "claude", topic: "话题A" },
      ],
      timers_count: 2,
    },
    stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
    quotaSnap: { token_usage: { today_tokens: 48_204_912, week_tokens: 1_284_000_000 } },
  });

  assert.equal(model.counts.working, 2);
  assert.equal(model.counts.attention, 2);
  assert.equal(model.counts.attentionCards, 1);
  assert.equal(model.counts.attentionAgents, 1);
  assert.equal(model.counts.reviewCards, 1);
  assert.equal(model.counts.barn, 0);
  assert.equal(model.counts.barnAgents, 1);
  assert.equal(model.tokens.source, "hub-quota");
  assert.equal(model.tokens.todayTokens, 48_204_912);
});

test("big-number Token formatting uses M/B/K + exact comma integer", () => {
  assert.equal(store.formatTokenShort(1_284_000_000), "1.28B");
  assert.equal(store.formatTokenShort(48_204_912), "48.20M");
  assert.equal(store.formatTokenShort(342_500), "342.5K");
  assert.equal(store.formatTokenShort(890), "890");
  assert.equal(store.formatTokenExact(48_204_912), "48,204,912");
  assert.equal(store.formatTokenExact(1_284_000_000), "1,284,000,000");
});

test("WeatherEngine resolves auto presets, wind speed, particles & external weatherSource hook", () => {
  const engine = weather.createWeatherEngine("auto");

  // Day + low firepower -> clear
  const dayClear = engine.snap({ theme: "light", firepowerRatio: 0.3 });
  assert.equal(dayClear.resolved, "clear");
  assert.equal(dayClear.useNightBackdrop, false);
  assert.equal(dayClear.particleMode, "dandelion");

  // Day + peak firepower -> golden hour
  const dayPeak = engine.snap({ theme: "light", firepowerRatio: 0.9 });
  assert.equal(dayPeak.resolved, "golden");
  assert.equal(dayPeak.particleMode, "gold-dust");

  // Dark theme -> night + fireflies
  const darkNight = engine.snap({ theme: "dark", firepowerRatio: 0.2 });
  assert.equal(darkNight.resolved, "night");
  assert.equal(darkNight.useNightBackdrop, true);
  assert.equal(darkNight.particleMode, "firefly");

  // Rain preset accelerates wind & windmill speed
  engine.setPreset("rain");
  const rain = engine.snap({ theme: "light" });
  assert.equal(rain.resolved, "rain");
  assert.equal(rain.particleMode, "rain");
  assert.ok(rain.windSpeed > dayClear.windSpeed);
  assert.ok(rain.windmillSpeedMul > dayClear.windmillSpeedMul);

  // Pluggable external live weather source overrides auto seamlessly
  engine.setPreset("auto");
  engine.setWeatherSource(() => "overcast");
  const hooked = engine.snap({ theme: "light" });
  assert.equal(hooked.resolved, "overcast");
  assert.equal(hooked.particleMode, "mist");
});

test("Topic-first architecture: 1 Sheep = 1 Active Topic, zero grass signposts, parallel Agents roll up cleanly", () => {
  // Single topic with 4 parallel underlying Agents (1 attention, 3 working) -> 1 Topic Sheep, 0 signposts!
  const workers4 = Array.from({ length: 4 }, (_, i) => ({
    name: `worker-internal-${i}`,
    label: `底层执行者${i}`,
    status: i === 3 ? "blocked" : "working",
    ask_silenced: false,
    kind: i % 2 === 0 ? "claude" : "codex",
    topic: "核心重构话题",
  }));
  const model1 = store.computePastureModel({
    superSnap: {
      router: { alive: true, status: "working" },
      topics: [{ topic: "核心重构话题", root_id: "r1", preview: "正在重构牧场" }],
      entries: [
        { id: "e1", role: "user", topic: "核心重构话题", text: "请按方案A重构" },
        { id: "e2", role: "collie", topic: "核心重构话题", text: "已收到，正在推进" },
      ],
      workers: workers4,
    },
    stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
  });

  const lay1 = layout.computeLayout(model1, "topic");
  assert.equal(lay1.signposts.length, 0, "Topic-first meadow must have 0 wooden signposts");
  assert.equal(lay1.sheepNodes.length, 1, "4 parallel Agents in 1 Topic must render as 1 Topic Sheep");
  assert.equal(lay1.sheepNodes[0].title, "核心重构话题");
  assert.equal(lay1.sheepNodes[0].activeAgentCount, 4);
  assert.equal(lay1.sheepNodes[0].state, "attention");
  assert.equal(lay1.sheepNodes[0].topic.entries.length, 2);

  // 14 topics -> top 8–10 active/recent topics on meadow as sheep; remaining older topics archived into barnTopics!
  const baseNow14 = Date.now();
  const topics14 = Array.from({ length: 14 }, (_, i) => ({
    topic: `话题-${i}`,
    root_id: `root-${i}`,
    preview: `进展 ${i}`,
    latest_at: new Date(baseNow14 - i * 3600_000).toISOString(),
    has_waiting_timer: i === 2,
    waiting_timer_next_run: i === 2 ? new Date(baseNow14 + 900_000).toISOString() : null,
  }));
  const model14 = store.computePastureModel({
    nowMs: baseNow14,
    superSnap: {
      router: { alive: true, status: "working" },
      topics: topics14,
      pending: [{ id: "p0", kind: "opt", summary: "确认方案", topic: "话题-0", options: ["同意", "修改"] }],
      entries: [{ id: "p0", role: "collie", topic: "话题-0", text: "确认方案", options: ["同意", "修改"] }],
      workers: [
        { name: "w-1a", status: "working", kind: "claude", topic: "话题-1" },
        { name: "w-1b", status: "working", kind: "codex", topic: "话题-1" },
      ],
      timers_count: 1,
    },
    stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
  });

  // 14 topics: 3 active (attention/working/scheduled) + 4 recent idle (<=6h) stay on meadow grazing; 7 ancient (>6h) go to 羊圈!
  assert.equal(model14.meadowTopics.length, 7, `Expected 7 meadow topics (3 active + 4 recent idle), got ${model14.meadowTopics.length}`);
  assert.equal(model14.barnTopics.length, 7, `Expected 7 ancient historical topics in 羊圈, got ${model14.barnTopics.length}`);
  assert.equal(model14.meadowTopics.length + model14.barnTopics.length, 14);

  const lay14 = layout.computeLayout(model14, "topic");
  assert.equal(lay14.signposts.length, 0);
  assert.equal(lay14.sheepNodes.length, model14.meadowTopics.length);

  // Scheduled topic sheep naps near the hillside windmill
  const schedNode = lay14.sheepNodes.find((n) => n.key === "话题-2");
  assert.ok(schedNode);
  assert.equal(schedNode.state, "scheduled");
  assert.ok(schedNode.x > 1000 && schedNode.y < 640, `Scheduled sheep should rest near windmill, got (${schedNode.x},${schedNode.y})`);

  // All sheep strictly inside walkable meadow with generous anti-overlap spacing
  for (const n of lay14.sheepNodes) {
    assert.ok(layout.isWalkable(n.x, n.y, 10), `Sheep ${n.key} at (${n.x},${n.y}) must stay in walkable meadow`);
    assert.ok(n.scale >= 0.50 && n.scale <= 1.15, `Depth scale ${n.scale} out of [0.50, 1.15]`);
  }
  for (let i = 0; i < lay14.sheepNodes.length; i++) {
    for (let j = i + 1; j < lay14.sheepNodes.length; j++) {
      const a = lay14.sheepNodes[i];
      const b = lay14.sheepNodes[j];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      assert.ok(dist >= 48, `Topic sheep ${a.key} and ${b.key} too close: ${dist.toFixed(1)}px`);
    }
  }
});

test("4-direction creature facing resolves SE / SW / NE / NW smoothly with hysteresis", () => {
  assert.equal(creatures.resolveDirection(30, 20, "SE"), "SE");
  assert.equal(creatures.resolveDirection(-30, 20, "SE"), "SW");
  assert.equal(creatures.resolveDirection(30, -25, "SE"), "NE");
  assert.equal(creatures.resolveDirection(-30, -25, "SE"), "NW");
  // Near-zero speed preserves previous direction without jitter
  assert.equal(creatures.resolveDirection(0.5, -0.5, "NW"), "NW");
});

test("Nearby floating popover anti-overflow positioning handles all edges and small screens", () => {
  // Left side click -> opens to the right
  const pLeft = drawer.computePopoverPosition({ anchorX: 180, anchorY: 420, popW: 410, popH: 380, viewW: 1440, viewH: 900 });
  assert.equal(pLeft.placement, "right");
  assert.ok(pLeft.left >= 180 && pLeft.left + 410 <= 1440 - 12);
  assert.ok(pLeft.top >= 54 && pLeft.top + 380 <= 900 - 48);

  // Right edge click -> flips automatically to the left without overflowing right edge
  const pRight = drawer.computePopoverPosition({ anchorX: 1320, anchorY: 420, popW: 410, popH: 380, viewW: 1440, viewH: 900 });
  assert.equal(pRight.placement, "left");
  assert.ok(pRight.left >= 12 && pRight.left + 410 <= 1320);

  // Bottom-right corner click -> clamps vertically above bottom HUD
  const pBottom = drawer.computePopoverPosition({ anchorX: 1360, anchorY: 860, popW: 410, popH: 420, viewW: 1440, viewH: 900 });
  assert.equal(pBottom.placement, "left");
  assert.ok(pBottom.top + 420 <= 900 - 48);
  assert.ok(pBottom.arrowY >= 18 && pBottom.arrowY <= 420 - 30);

  // Small viewport fallback -> centered with zero overflow
  const pSmall = drawer.computePopoverPosition({ anchorX: 380, anchorY: 500, popW: 410, popH: 360, viewW: 480, viewH: 720 });
  assert.equal(pSmall.placement, "center");
  assert.ok(pSmall.left >= 12);
  assert.ok(pSmall.top >= 54);
});

test("Camera world/screen transform roundtrip & followTarget smooth tracking", () => {
  const cam = camera.createCamera({ worldW: 1920, worldH: 1080 });
  cam.setViewport(1280, 720);
  cam.fitWorld(false);

  const pt = cam.worldToScreen(960, 540);
  assert.ok(Math.abs(pt.x - 640) < 0.5);
  assert.ok(Math.abs(pt.y - 360) < 0.5);

  const back = cam.screenToWorld(pt.x, pt.y);
  assert.ok(Math.abs(back.x - 960) < 0.5);
  assert.ok(Math.abs(back.y - 540) < 0.5);

  // Follow target extension point smoothly moves camera toward moving world actor
  const farmer = { x: 1400, y: 780 };
  cam.zoomBy(1.6);
  cam.step(1.0);
  cam.setFollowTarget(farmer, { lerp: 8, deadzone: 4, scale: 1.5 });
  for (let i = 0; i < 40; i++) cam.step(0.05);
  const farmerScreen = cam.worldToScreen(farmer.x, farmer.y);
  assert.ok(Math.abs(farmerScreen.x - 640) < 120);
  assert.ok(Math.abs(farmerScreen.y - 360) < 120);
});

test("COAT_SPRITES pluggable skin table covers all 6 native Collie coats backed by hand-painted 2x4 sheets", () => {
  const expected = ["border-collie", "shiba", "husky", "russian-blue", "ragdoll", "black-cat"];
  for (const id of expected) {
    const cfg = sprites.COAT_SPRITES[id];
    assert.ok(cfg, `Missing coat ${id}`);
    assert.ok(cfg.collar, `Missing collar color for ${id}`);
    assert.ok(cfg.sheetKey === "collie-sheet" || cfg.sheetKey === "husky-sheet", `Coat ${id} must map to hand-painted sheet`);
    assert.equal(cfg.ready, true);
    assert.ok(creatures.PET_COATS[id], `Missing sheet coat entry for ${id}`);
  }
  assert.equal(sprites.getCoatConfig("classic").sheetKey, "collie-sheet");
  assert.equal(sprites.getCoatConfig("border-collie").sheetKey, "collie-sheet");
  assert.equal(sprites.getCoatConfig("husky").sheetKey, "husky-sheet");
  assert.equal(sprites.getCoatConfig("husky").filter, "none");
  assert.equal(creatures.SHEET_CELL, 256);
});

test("Barn count strictly counts historical topics ONLY (never sums topics + archived Agents)", () => {
  // 29 total ancient historical topics (>24h ago -> all 29 rest in 羊圈) + 77 archived Agents
  const topics29 = Array.from({ length: 29 }, (_, i) => ({
    topic: `话题-${i}`,
    root_id: `r-${i}`,
    latest_at: new Date(Date.now() - (i + 24) * 3600_000).toISOString(),
  }));
  const ended77 = Array.from({ length: 77 }, (_, i) => ({
    name: `ended-${i}`,
    status: "done",
    ended: true,
    kind: "claude",
    topic: `话题-${i % 29}`,
  }));
  const model = store.computePastureModel({
    superSnap: {
      router: { alive: true, status: "idle" },
      topics: topics29,
      workers: ended77,
      ended_workers_total: 77,
    },
    stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
  });

  assert.equal(model.meadowTopics.length, 0);
  assert.equal(model.barnTopics.length, 29);
  assert.equal(model.counts.barn, 29, "counts.barn must equal 羊圈 historical topics count (29), NOT 29 + 77 = 106");
  assert.equal(model.counts.barnTopics, 29);
  assert.equal(model.counts.barnAgents, 77);
});

test("Safe Markdown renderer handles full syntax, Collie attachments, and blocks all XSS payloads", () => {
  const sample = [
    "# 标题",
    "GitHub 收到 `lihuanyu0w0` 对 [PR #43](https://github.com/lihuanyu0w0/collie/pull/43#issuecomment-780491397) 的回复：**LGTM — ready to merge!** *斜体* ~~旧方案~~",
    "裸链：https://example.com/path?a=1&b=2。",
    "",
    "> [!NOTE] 提示内容",
    "- 第一项",
    "- [x] 已完成项",
    "",
    "1. 步骤一",
    "2. 步骤二",
    "",
    "| 指标 | 数值 |",
    "| --- | --- |",
    "| rAF | 16ms |",
    "",
    "```js",
    "const x = '<script>alert(1)</script>';",
    "```",
  ].join("\n");

  const html = markdown.renderMarkdownToHtml(sample);
  assert.ok(html.includes('<a class="md-link" href="https://github.com/lihuanyu0w0/collie/pull/43#issuecomment-780491397" target="_blank" rel="noopener noreferrer">PR #43</a>'));
  assert.ok(html.includes('<a class="md-link" href="https://example.com/path?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">https://example.com/path?a=1&amp;b=2</a>。'));
  assert.ok(html.includes('<code class="md-code">lihuanyu0w0</code>'));
  assert.ok(html.includes("<strong>LGTM — ready to merge!</strong>"));
  assert.ok(html.includes("<em>斜体</em>"));
  assert.ok(html.includes("<del>旧方案</del>"));
  assert.ok(html.includes("<blockquote class=\"md-quote md-quote-note\">"));
  assert.ok(html.includes("<ul class=\"md-list\">"));
  assert.ok(html.includes("<ol class=\"md-list md-ol\">"));
  assert.ok(html.includes("<table class=\"md-table\">"));
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));

  // Strict XSS & dangerous protocol blocking
  const xss = [
    '<script>alert("xss")</script>',
    '<img src=x onerror="alert(1)">',
    "[bad1](javascript:alert(1))",
    "[bad2](data:text/html,<script>alert(1)</script>)",
    "[bad3](//evil.example.com/phish)",
    "[ok](/plugins/collie-pasture/)",
  ].join("\n");
  const safeHtml = markdown.renderMarkdownToHtml(xss);
  assert.ok(!safeHtml.includes("<script>"), "Must escape raw <script>");
  assert.ok(!safeHtml.includes("<img "), "Must escape raw <img>");
  assert.ok(safeHtml.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;"), "Escaped text is preserved safely as inert text");
  assert.ok(!/<[^>]*\son[a-z]+\s*=/i.test(safeHtml), "Must never emit HTML tags with inline event handlers");
  assert.ok(!safeHtml.includes("javascript:"), "Must block javascript: URLs");
  assert.ok(!safeHtml.includes("data:text/html"), "Must block data: URLs");
  assert.ok(!safeHtml.includes('href="//evil'), "Must block protocol-relative URLs");
  assert.ok(safeHtml.includes('href="/plugins/collie-pasture/"'), "Must allow single-slash relative URLs");
  assert.equal(markdown.isSafeUrl("https://github.com/a"), true);
  assert.equal(markdown.isSafeUrl("javascript:alert(1)"), false);
  assert.equal(markdown.isSafeUrl("//evil.com"), false);

  // Collie native attachment block split & image extraction + message formatting
  const msgWithImg = actions.formatMessageWithFiles(
    [{ path: "/tmp/collie-demo/.collie/uploads/20260101/abc123-screenshot.png" }],
    "请帮我看下这张截图"
  );
  assert.equal(msgWithImg, "请帮我看下这张截图\n\n附件：\n/tmp/collie-demo/.collie/uploads/20260101/abc123-screenshot.png");
  const imgOnly = actions.formatMessageWithFiles(
    [{ path: "/tmp/collie-demo/.collie/uploads/20260101/img1.png" }, { path: "/tmp/collie-demo/.collie/uploads/20260101/img2.jpg" }],
    ""
  );
  assert.equal(imgOnly, "附件：\n/tmp/collie-demo/.collie/uploads/20260101/img1.png\n/tmp/collie-demo/.collie/uploads/20260101/img2.jpg");

  const split = markdown.splitAttachmentBlock(msgWithImg);
  assert.equal(split.body, "请帮我看下这张截图");
  assert.deepEqual(split.paths, ["/tmp/collie-demo/.collie/uploads/20260101/abc123-screenshot.png"]);
  assert.deepEqual(markdown.extractImagePaths(msgWithImg), ["/tmp/collie-demo/.collie/uploads/20260101/abc123-screenshot.png"]);
});

test("R2: Popover strictly clears clicked sheep bounding box (zero overlap), multi-line textarea Enter/Shift+Enter/IME, and composer flex layout", () => {
  const rectsOverlap = (a, b) => !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);

  // 1. Center-left sheep: popover opens right and NEVER overlaps sheep body or overhead pill
  const sheepBoxL = { left: 640, top: 470, right: 770, bottom: 600 };
  const pL = drawer.computePopoverPosition({
    anchorX: 705, anchorY: 535, anchorBox: sheepBoxL, anchorClearance: 64,
    popW: 410, popH: 420, viewW: 1440, viewH: 900,
  });
  assert.equal(pL.placement, "right");
  assert.ok(pL.left >= sheepBoxL.right + 14, `Expected popover left (${pL.left}) >= sheep right + 14 (${sheepBoxL.right + 14})`);
  assert.equal(rectsOverlap({ left: pL.left, top: pL.top, right: pL.left + 410, bottom: pL.top + 420 }, sheepBoxL), false);

  // 2. Right-side sheep: popover flips left and NEVER overlaps sheep body or overhead pill
  const sheepBoxR = { left: 1080, top: 470, right: 1210, bottom: 600 };
  const pR = drawer.computePopoverPosition({
    anchorX: 1145, anchorY: 535, anchorBox: sheepBoxR, anchorClearance: 64,
    popW: 410, popH: 420, viewW: 1440, viewH: 900,
  });
  assert.equal(pR.placement, "left");
  assert.ok(pR.left + 410 <= sheepBoxR.left - 14, `Expected popover right (${pR.left + 410}) <= sheep left - 14 (${sheepBoxR.left - 14})`);
  assert.equal(rectsOverlap({ left: pR.left, top: pR.top, right: pR.left + 410, bottom: pR.top + 420 }, sheepBoxR), false);

  // 3. Multi-line textarea Enter vs Shift+Enter vs IME composition
  assert.equal(drawer.shouldSubmitComposerKey({ key: "Enter", shiftKey: false, isComposing: false, keyCode: 13 }), true);
  assert.equal(drawer.shouldSubmitComposerKey({ key: "Enter", shiftKey: true, isComposing: false, keyCode: 13 }), false);
  assert.equal(drawer.shouldSubmitComposerKey({ key: "Enter", shiftKey: false, isComposing: true, keyCode: 13 }), false);
  assert.equal(drawer.shouldSubmitComposerKey({ key: "Enter", shiftKey: false, isComposing: false, keyCode: 229 }), false);
  assert.equal(drawer.shouldSubmitComposerKey({ key: "a", shiftKey: false, isComposing: false, keyCode: 65 }), false);

  // 4. Composer CSS flex layout guard (attachBtn locked to 32px, sendBtn nowrap, textarea flex: 1 1 auto)
  const cssPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../static/style.css");
  const css = fs.readFileSync(cssPath, "utf-8");
  assert.match(css, /\.reply-attach-btn\s*\{[^}]*flex:\s*0\s+0\s+32px[^}]*width:\s*32px[^}]*height:\s*32px/s);
  assert.match(css, /\.reply-send-btn\s*\{[^}]*flex:\s*0\s+0\s+auto[^}]*white-space:\s*nowrap/s);
  assert.match(css, /\.reply-textarea\s*\{[^}]*flex:\s*1\s+1\s+auto[^}]*min-width:\s*0/s);
});

test("R3: Whistle rally gather/disperse, petting heart particle lifecycle, and dark-theme cache invalidation", () => {
  // 1. Whistle rally gather -> 3.5s active -> natural disperse
  const rally = creatures.createWhistleRally(900, 660, 3.5);
  assert.equal(rally.active, true);
  assert.equal(rally.remaining, 3.5);

  const gathered = creatures.computeRallyPoint(1300, 760, 900, 660, 110);
  const dBefore = Math.hypot(1300 - 900, 760 - 660);
  const dAfter = Math.hypot(gathered.x - 900, gathered.y - 660);
  assert.ok(dAfter < dBefore && dAfter >= 109, `Sheep should move partway toward Collie while respecting minDist (${dAfter.toFixed(1)} vs ${dBefore.toFixed(1)})`);

  assert.equal(creatures.getWhistleBubbleText("working"), "忙着呢");
  assert.equal(creatures.getWhistleBubbleText("attention"), "等你拍板!");
  assert.equal(creatures.getWhistleBubbleText("idle"), "咩~");

  creatures.stepWhistleRally(rally, 2.0);
  assert.equal(rally.active, true);
  assert.ok(rally.remaining > 1.4 && rally.remaining < 1.6);
  creatures.stepWhistleRally(rally, 1.6);
  assert.equal(rally.active, false);
  assert.equal(rally.remaining, 0);

  // 2. Petting reactions & zero-GC heart particle lifecycle
  assert.equal(creatures.getPettingReaction("collie", "husky").bubble, "嗷呜~");
  assert.equal(creatures.getPettingReaction("collie", "border-collie").bubble, "汪！随时待命");
  assert.equal(creatures.getPettingReaction("topic", "border-collie").bubble, "咩~");

  const pool = Array.from({ length: 12 }, () => ({ active: false, kind: "", x: 0, y: 0, vx: 0, vy: 0, life: 0, maxLife: 1, r: 2, phase: 0, color: "" }));
  const spawned = creatures.spawnHeartParticles(pool, 900, 600, 3);
  assert.equal(spawned, 3);
  assert.equal(pool.filter((p) => p.active && p.kind === "heart").length, 3);
  // Advance past maxLife -> all recycled cleanly
  for (const p of pool) {
    if (p.active) {
      p.life += 2.0;
      if (p.life >= p.maxLife) p.active = false;
    }
  }
  assert.equal(pool.filter((p) => p.active).length, 0);

  // 3. Dark-theme backdrop cache invalidation + forced snap redraw guard & dark toast styling
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const rendererSrc = fs.readFileSync(path.resolve(baseDir, "../static/renderer.js"), "utf-8");
  assert.ok(rendererSrc.includes("applyAtmosphereChange(true)"), "setAppearance must force immediate cache invalidation & snap redraw on theme switch");
  assert.ok(rendererSrc.includes("if (forceSnap || isInputPaused())") && rendererSrc.includes("weather.snap(getWeatherContext())"), "Must snap & redraw backdrop even during 0fps input pause");

  const cssSrc = fs.readFileSync(path.resolve(baseDir, "../static/style.css"), "utf-8");
  assert.match(cssSrc, /:root\[data-theme="dark"\]\s+\.toast\s*\{[^}]*background:\s*rgba\(24,\s*31,\s*42/s, "Dark theme toast must use dark translucent background");
});

test("R4: Top-centered toast (no duplicate reply toast), weather eco <=40 across all 5 presets, rally obstacle avoidance & Collie coat prefs", () => {
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const cssSrc = fs.readFileSync(path.resolve(baseDir, "../static/style.css"), "utf-8");
  const drawerSrc = fs.readFileSync(path.resolve(baseDir, "../static/drawer.js"), "utf-8");

  // 1. Toast positioned at top under HUD (never overlaps bottom popover footer) & no duplicate reply toast
  assert.match(cssSrc, /\.toast\s*\{[^}]*top:\s*66px;[^}]*bottom:\s*auto;/s, "Toast must be anchored top-center below top HUD");
  assert.ok(!drawerSrc.includes("toast(`已向「${pen.title}」发送回复`)"), "Topic quick-reply must not fire duplicate toast alongside inline footer status");

  // 2. Weather ecosystem particle cap <= 40 and all 5 presets covered
  assert.equal(creatures.MAX_ECO_PARTICLES, 40);
  for (const mode of ["clear", "golden", "overcast", "rain", "night"]) {
    const spec = creatures.getWeatherEcoSpec(mode);
    assert.ok(spec && spec.maxEco > 0 && spec.maxEco <= 40, `Weather ${mode} maxEco must be within 1..40`);
  }
  assert.ok(creatures.getWeatherEcoSpec("clear").butterflies >= 2);
  assert.ok(creatures.getWeatherEcoSpec("rain").ripples >= 6 && creatures.getWeatherEcoSpec("rain").shelterBias === true);
  assert.ok(creatures.getWeatherEcoSpec("night").fireflies >= 8 && creatures.getWeatherEcoSpec("night").lanternGlow === true);

  // Eco particle counter counts ONLY ambient eco kinds, not interactive hearts/rings
  const samplePool = [
    { active: true, kind: "butterfly" },
    { active: true, kind: "firefly" },
    { active: true, kind: "ripple" },
    { active: true, kind: "heart" },
    { active: true, kind: "ring" },
    { active: false, kind: "rain" },
  ];
  assert.equal(creatures.countEcoParticles(samplePool), 3);

  // 3. Whistle rally target steers clear of mailbox plaque obstacle
  const mailboxOb = [{ x: 760, y: 648, rx: 118, ry: 78 }];
  const pt = creatures.computeRallyPoint(690, 680, 880, 640, 118, mailboxOb);
  const normDist = Math.hypot((pt.x - 760) / 118, (pt.y - 648) / 78);
  assert.ok(normDist >= 1.0, `Rally target (${pt.x.toFixed(1)},${pt.y.toFixed(1)}) must stay outside mailbox obstacle`);

  // 4. Native coat prefs sync action & 6-coat switcher present
  assert.equal(typeof actions.saveCoatPref, "function");
  assert.ok(drawerSrc.includes("切换边牧毛色") && drawerSrc.includes("actions.saveCoatPref"));
});

test("R5: Anti-bunching sheep separation, 0-overlap topic pills, state-pill round-robin fly-to & completion golden stars", () => {
  // 1. 8 active Topic Sheep across meadow (attention + working + scheduled + live idle agents): wide coverage, mailbox >=110px clearance, elliptical spacing >=120x64
  const topics8 = Array.from({ length: 8 }, (_, i) => ({
    topic: `草地话题-${i}`,
    root_id: `r-${i}`,
    latest_at: new Date(Date.now() - i * 60000).toISOString(),
    has_waiting_timer: i === 2,
  }));
  const model8 = store.computePastureModel({
    superSnap: {
      router: { alive: true, status: "working" },
      topics: topics8,
      pending: [{ id: "pa", kind: "opt", summary: "确认", topic: "草地话题-0", options: ["好"] }],
      entries: [{ id: "pa", role: "collie", topic: "草地话题-0", text: "确认", options: ["好"] }],
      workers: [
        { name: "w1", status: "working", kind: "claude", topic: "草地话题-1" },
        { name: "w2", status: "working", kind: "codex", topic: "草地话题-3" },
        { name: "w4", status: "idle", kind: "claude", topic: "草地话题-4" },
        { name: "w5", status: "idle", kind: "claude", topic: "草地话题-5" },
        { name: "w6", status: "idle", kind: "codex", topic: "草地话题-6" },
        { name: "w7", status: "idle", kind: "agy", topic: "草地话题-7" },
      ],
      timers_count: 1,
    },
    stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
  });
  const lay8 = layout.computeLayout(model8, "topic");
  assert.equal(lay8.sheepNodes.length, 8);
  // Uses wide middle-right meadow
  assert.ok(lay8.sheepNodes.some((n) => n.x >= 1250), "Herd should utilize spacious middle-right meadow");
  // Every sheep stays >= 110px away from mailbox center (760, 630)
  for (const n of lay8.sheepNodes) {
    const dMailbox = Math.hypot(n.x - 760, n.y - 630);
    assert.ok(dMailbox >= 110, `Sheep ${n.key} too close to mailbox: ${dMailbox.toFixed(1)}px`);
  }
  // Every pair respects generous separation (dx >= 120 OR dy >= 64)
  for (let i = 0; i < lay8.sheepNodes.length; i++) {
    for (let j = i + 1; j < lay8.sheepNodes.length; j++) {
      const a = lay8.sheepNodes[i];
      const b = lay8.sheepNodes[j];
      const separated = Math.abs(a.x - b.x) >= 120 || Math.abs(a.y - b.y) >= 64;
      assert.ok(separated, `Sheep ${a.key} and ${b.key} bunched: dx=${Math.abs(a.x - b.x).toFixed(1)}, dy=${Math.abs(a.y - b.y).toFixed(1)}`);
    }
  }

  // 2. Topic Name pills anti-overlap resolver guarantees 0 collisions
  const pills = [
    { id: "p1", x: 900, y: 600, w: 120, h: 22 },
    { id: "p2", x: 940, y: 604, w: 120, h: 22 },
    { id: "p3", x: 920, y: 598, w: 120, h: 22 },
  ];
  creatures.resolveLabelRects(pills, []);
  const overlaps = (a, b) => !(a.x + a.w <= b.x || a.x >= b.x + b.w || a.y + a.h <= b.y || a.y >= b.y + b.h);
  const visiblePills = pills.filter((p) => !p.hidden);
  for (let i = 0; i < visiblePills.length; i++) {
    for (let j = i + 1; j < visiblePills.length; j++) {
      assert.equal(overlaps(visiblePills[i], visiblePills[j]), false, `Visible pills ${visiblePills[i].id} and ${visiblePills[j].id} must not overlap`);
    }
  }

  // 3. Whistle rally fan keeps gathered sheep cleanly spaced
  const fan = creatures.computeRallyFanTargets(
    lay8.sheepNodes.slice(0, 6).map((n) => ({ key: n.key, x: n.x, y: n.y })),
    880,
    654,
    [{ x: 760, y: 630, rx: 120, ry: 80 }]
  );
  assert.equal(fan.size, 6);

  // 4. Top HUD state pill round-robin cycle across multiple working topics
  const p0 = creatures.pickNextTopicForState(model8.meadowTopics, "working", 0);
  const p1 = creatures.pickNextTopicForState(model8.meadowTopics, "working", p0.nextCursor);
  const p2 = creatures.pickNextTopicForState(model8.meadowTopics, "working", p1.nextCursor);
  assert.equal(p0.total, 2);
  assert.notEqual(p0.topic.key, p1.topic.key);
  assert.equal(p2.topic.key, p0.topic.key);

  // 5. Completion golden stars trigger (working -> idle) & 2.5s lifecycle
  const prevMap = new Map([["草地话题-1", { state: "working", latestAt: "" }]]);
  const completed = creatures.detectCompletedTopics(prevMap, [{ key: "草地话题-1", state: "idle" }]);
  assert.deepEqual(completed, ["草地话题-1"]);

  const pool = Array.from({ length: 16 }, () => ({ active: false, kind: "", x: 0, y: 0, vx: 0, vy: 0, life: 0, maxLife: 1, r: 2, phase: 0, color: "" }));
  const stars = creatures.spawnStarParticles(pool, 1100, 680, 5);
  assert.equal(stars, 5);
  const activeStars = pool.filter((p) => p.active && p.kind === "star");
  assert.equal(activeStars.length, 5);
  assert.ok(activeStars.every((p) => p.maxLife === 2.5));
});

test("R6: Zero astral emoji tofu in UI, minimap coordinate mapping, Silo M/B harvest ledger & deduplicated Collie subtitle", () => {
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const emojiRe = /[\u{1F000}-\u{1FAFF}]/u;

  // 1. Zero tofu-prone astral emoji across all UI files
  for (const rel of ["../static/drawer.js", "../static/index.html", "../static/app.js", "../static/renderer.js"]) {
    const src = fs.readFileSync(path.resolve(baseDir, rel), "utf-8");
    assert.equal(emojiRe.test(src), false, `Found astral emoji in ${rel}`);
  }

  // 2. Minimap click/drag coordinate mapping & clamping
  const center = camera.minimapPointToWorld({ x: 84, y: 48, width: 168, height: 96, worldW: 1920, worldH: 1080 });
  assert.deepEqual(center, { x: 960, y: 540 });
  const clampedLo = camera.minimapPointToWorld({ x: -20, y: -10, width: 168, height: 96, worldW: 1920, worldH: 1080 });
  assert.deepEqual(clampedLo, { x: 0, y: 0 });
  const clampedHi = camera.minimapPointToWorld({ x: 999, y: 999, width: 168, height: 96, worldW: 1920, worldH: 1080 });
  assert.deepEqual(clampedHi, { x: 1920, y: 1080 });

  // 3. Silo M/B formatting + exact comma integer + deduplicated Collie subtitle
  assert.equal(store.formatTokenShort(62_450_000), "62.45M");
  assert.equal(store.formatTokenShort(2_150_000_000), "2.15B");
  assert.equal(store.formatTokenExact(62_450_000), "62,450,000");

  const drawerSrc = fs.readFileSync(path.resolve(baseDir, "../static/drawer.js"), "utf-8");
  assert.ok(!drawerSrc.includes("· 上下文 ${r.contextPct}%"), "Collie popover subtitle must not duplicate Context % badge");
  assert.ok(drawerSrc.includes("今日牧场收成账本") && drawerSrc.includes("spark-svg") && drawerSrc.includes("最活跃话题 Top 3"));
});

test("R7: Single-pool trough deduplication, machine-camp zero-overlap layout, and default-muted Web Audio sound engine", () => {
  // 1. Single-pool trough renders 1 unified card; >=2 pools expands breakdown
  assert.equal(drawer.shouldShowQuotaPoolDetails({ agents: [{ pools: [{ group: "default" }] }] }), false);
  assert.equal(drawer.shouldShowQuotaPoolDetails({ agents: [{ pools: [{ group: "a" }, { group: "b" }] }] }), true);
  assert.equal(drawer.shouldShowQuotaPoolDetails({ agents: [{ pools: [{ group: "a" }] }, { pools: [{ group: "b" }] }] }), true);

  // 2. Machine-distribution view lays out 2 machine camps & 6 sheep with zero overlap and mailbox clearance
  const topics6 = Array.from({ length: 6 }, (_, i) => ({
    topic: `机器话题-${i}`,
    root_id: `mr-${i}`,
    latest_at: new Date(Date.now() - i * 60000).toISOString(),
  }));
  const mModel = store.computePastureModel({
    superSnap: {
      router: { alive: true, status: "working" },
      topics: topics6,
      workers: [
        { name: "mw0", status: "working", kind: "claude", topic: "机器话题-0", machine: "" },
        { name: "mw1", status: "working", kind: "codex", topic: "机器话题-1", machine: "" },
        { name: "mw2", status: "working", kind: "claude", topic: "机器话题-2", machine: "mac-studio" },
        { name: "mw3", status: "working", kind: "codex", topic: "机器话题-3", machine: "mac-studio" },
        { name: "mw4", status: "idle", kind: "claude", topic: "机器话题-4", machine: "" },
        { name: "mw5", status: "idle", kind: "codex", topic: "机器话题-5", machine: "mac-studio" },
      ],
    },
    stateSnap: {
      agents: [],
      machines: [
        { id: "hub", name: "本机 Hub", local: true, online: true },
        { id: "mac-studio", name: "Mac Studio", local: false, online: true },
      ],
    },
  });
  const mLay = layout.computeLayout(mModel, "machine");
  assert.equal(mLay.islands.length, 2);
  assert.equal(mLay.sheepNodes.length, 6);
  for (let i = 0; i < mLay.sheepNodes.length; i++) {
    const a = mLay.sheepNodes[i];
    assert.ok(Math.hypot(a.x - 760, a.y - 630) >= 110, `Machine-view sheep ${a.key} too close to mailbox`);
    for (let j = i + 1; j < mLay.sheepNodes.length; j++) {
      const b = mLay.sheepNodes[j];
      assert.ok(Math.abs(a.x - b.x) >= 120 || Math.abs(a.y - b.y) >= 64, `Machine-view sheep ${a.key} and ${b.key} overlapped`);
    }
  }

  // 3. SoundEngine defaults strictly muted, persists opt-in, and gracefully degrades without AudioContext
  const mem = new Map();
  const fakeStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)) };
  const sfx = sound.createSoundEngine({ storage: fakeStorage });
  assert.equal(sfx.isEnabled(), false, "Sound must be muted by default");
  assert.equal(sfx.playWhistle(), false);
  assert.equal(sfx.playPet(), false);
  assert.equal(sfx.playChime("complete"), false);
  assert.equal(sfx.toggle(), true);
  assert.equal(fakeStorage.getItem(sound.STORAGE_KEY), "1");
  // Headless / no-AudioContext degrades cleanly without throwing
  assert.equal(sfx.playWhistle(), false);
  assert.equal(sfx.toggle(), false);
  assert.equal(fakeStorage.getItem(sound.STORAGE_KEY), "0");
});

test("R8: Machine camp plaque sits strictly below camp sheep, searchTopics matches meadow+barn, clean HUD without raw fps, and postcard hook", () => {
  // 1. Machine camp plaque placed at 6-o'clock bottom outer rim below lowest sheep hoof
  const camp = { centerX: 1180, centerY: 735, rx: 185, ry: 82 };
  const campSheep = [{ x: 1100, y: 690 }, { x: 1240, y: 810 }, { x: 1150, y: 760 }];
  const pos = layout.computeMachinePlaquePosition(camp, campSheep);
  assert.equal(pos.x, 1180);
  assert.ok(pos.y >= 810 + 34, `Machine camp plaque Y (${pos.y}) must sit below lowest sheep (810) + 34px`);

  // 2. Search matcher covers both meadow active topics & 羊圈 historical topics
  const topics12 = Array.from({ length: 12 }, (_, i) => ({
    topic: i === 0 ? "GPU量化压测" : i === 10 ? "历史GPU排查" : `普通话题-${i}`,
    root_id: `sr-${i}`,
    latest_at: new Date(Date.now() - i * 3600_000).toISOString(),
  }));
  const sModel = store.computePastureModel({
    superSnap: {
      router: { alive: true, status: "idle" },
      topics: topics12,
      workers: [{ name: "w-gpu", status: "working", kind: "claude", topic: "GPU量化压测" }],
    },
    stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
  });
  const hit = store.searchTopics(sModel, "gpu");
  assert.equal(hit.meadow.length, 1);
  assert.equal(hit.meadow[0].title, "GPU量化压测");
  assert.equal(hit.barn.length, 1);
  assert.equal(hit.barn[0].title, "历史GPU排查");
  assert.equal(hit.total, 2);
  assert.equal(store.searchTopics(sModel, "").total, 0);

  // 3. No raw user-facing FPS numbers in HUD + __pastureDebug & postcard export present
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const appSrc = fs.readFileSync(path.resolve(baseDir, "../static/app.js"), "utf-8");
  const rendererSrc = fs.readFileSync(path.resolve(baseDir, "../static/renderer.js"), "utf-8");
  assert.ok(appSrc.includes('tier.includes("输入静默")) ? "输入静默" : ""'), "Bottom HUD must hide raw 22fps/60fps debug numbers");
  assert.ok(appSrc.includes("global.__pastureDebug") && rendererSrc.includes("exportPostcardDataUrl") && rendererSrc.includes("Collie Pasture · "));
});

test("R9: Visual-width topic truncation, 0-topic empty pasture safety, and single search clear button guard", () => {
  // 1. Visual-width-aware topic title truncation (~11.5 CJK units)
  assert.equal(creatures.truncateTopicLabel("模型量化评测", 11.5), "模型量化评测");
  const longCjk = creatures.truncateTopicLabel("十七点例行盘点当前三个在跑任务全量性能对比与回归测试", 11.5);
  assert.ok(longCjk.endsWith("…") && longCjk.length <= 12, `Expected <=12 CJK chars + ellipsis, got "${longCjk}"`);
  const longAscii = creatures.truncateTopicLabel("track-portrait-torch-2.8-full-benchmark-and-regression-suite", 11.5);
  assert.ok(longAscii.endsWith("…") && longAscii.length <= 22, `Expected bounded visual width for ASCII, got "${longAscii}"`);

  // 2. 0-topic empty pasture stays completely safe with Collie at home
  const emptyModel = store.computePastureModel({
    superSnap: { router: { alive: true, status: "idle", kind: "claude", context: 12 }, topics: [], workers: [] },
    stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
  });
  assert.equal(emptyModel.meadowTopics.length, 0);
  assert.equal(emptyModel.barnTopics.length, 0);
  assert.equal(emptyModel.counts.barn, 0);
  const emptyLay = layout.computeLayout(emptyModel, "topic");
  assert.equal(emptyLay.sheepNodes.length, 0);
  assert.ok(Number.isFinite(emptyLay.collieHome.x) && Number.isFinite(emptyLay.collieHome.y));

  // 3. No native double-× on search input (type="text" + webkit-search-cancel-button hidden)
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const htmlSrc = fs.readFileSync(path.resolve(baseDir, "../static/index.html"), "utf-8");
  const cssSrc = fs.readFileSync(path.resolve(baseDir, "../static/style.css"), "utf-8");
  assert.ok(htmlSrc.includes('id="search-input"') && !htmlSrc.includes('type="search"'), "Search input must not use type=search native cancel icon");
  assert.ok(cssSrc.includes("::-webkit-search-cancel-button"), "CSS must hide webkit native search cancel button");
});

test("R10: All enabled timers visible near windmill, 羊圈 strict admission & rename, custom identity nickname, and optimistic card resolution", () => {
  // 1. 4 enabled timers (including 2 on topics outside super.topics, 1 duplicate on same topic, 1 standalone topicless) + 12 stopped historical topics
  const now = Date.now();
  const stoppedTopics = Array.from({ length: 12 }, (_, i) => ({
    topic: `历史停机话题-${i}`,
    root_id: `h-${i}`,
    latest_at: new Date(now - (i + 24) * 3600_000).toISOString(),
  }));
  const model = store.computePastureModel({
    superSnap: {
      router: { alive: true, status: "idle" },
      topics: stoppedTopics,
      workers: [{ name: "w-idle", status: "idle", kind: "claude", topic: "历史停机话题-0" }],
      pending: [{ id: "card-1", kind: "opt", summary: "选择方案", topic: "历史停机话题-1", options: ["A", "B"] }],
      entries: [{ id: "card-1", role: "collie", topic: "历史停机话题-1", text: "选择方案", options: ["A", "B"] }],
      timers_count: 4,
    },
    timersSnap: {
      timers: [
        { id: "tm1", enabled: true, topic: "远古定时话题A", text: "台账巡检", next_run: new Date(now + 3600_000).toISOString() },
        { id: "tm2", enabled: true, topic: "远古定时话题A", text: "晚间台账", next_run: new Date(now + 7200_000).toISOString() },
        { id: "tm3", enabled: true, topic: "远古定时话题B", text: "日报汇总", next_run: new Date(now + 1800_000).toISOString() },
        { id: "tm4", enabled: true, topic: "", text: "独立例行提醒", next_run: new Date(now + 900_000).toISOString() },
        { id: "tm5", enabled: false, topic: "已停用定时", text: "禁用项", next_run: null },
      ],
    },
    identitySnap: { assistant_name: "阿牧队长", default_name: "Collie" },
    stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
  });

  // Meadow has: 1 live idle agent topic + 1 attention topic + 3 scheduled timer pens (covering all 4 enabled timers: 2+1+1)!
  assert.equal(model.meadowTopics.length, 5);
  assert.equal(model.barnTopics.length, 10);
  assert.equal(model.counts.barn, 10);
  assert.equal(model.counts.timers, 4);

  const tmA = model.meadowTopics.find((p) => p.title === "远古定时话题A");
  const tmB = model.meadowTopics.find((p) => p.title === "远古定时话题B");
  const tmSolo = model.meadowTopics.find((p) => p.isTimerOnly === true);
  assert.ok(tmA && tmA.state === "scheduled" && tmA.timerCount === 2, "Multi-timer topic must track timerCount=2");
  assert.ok(tmB && tmB.state === "scheduled" && tmB.timerCount === 1);
  assert.ok(tmSolo && tmSolo.state === "scheduled" && tmSolo.title.includes("独立例行提醒"));

  // 2. Identity custom nickname linkage with Collie fallback
  assert.equal(model.identity.displayName, "阿牧队长");
  assert.equal(store.identityDisplayName({ assistant_name: "  ", default_name: "Collie" }), "Collie");
  assert.equal(store.identityDisplayName(null), "Collie");

  // 3. Optimistic resolvedCardIds immediately removes picked/dismissed pending cards
  const afterPick = store.computePastureModel({
    superSnap: {
      router: { alive: true, status: "idle" },
      topics: stoppedTopics,
      workers: [],
      pending: [{ id: "card-1", kind: "opt", summary: "选择方案", topic: "历史停机话题-1", options: ["A", "B"] }],
      entries: [{ id: "card-1", role: "collie", topic: "历史停机话题-1", text: "选择方案", options: ["A", "B"] }],
    },
    resolvedCardIds: new Set(["card-1"]),
    stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
  });
  assert.equal(afterPick.attentionCards.length, 0);
  assert.equal(afterPick.counts.attention, 0);

  // 4. Unified 羊圈 naming (zero remaining 羊棚 across static UI files) & topic pending cards placed at bottom
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  for (const rel of ["../static/index.html", "../static/app.js", "../static/renderer.js", "../static/drawer.js"]) {
    const src = fs.readFileSync(path.resolve(baseDir, rel), "utf-8");
    assert.equal(src.includes("羊棚"), false, `Found obsolete 羊棚 text in ${rel}`);
  }
  const drawerSrc = fs.readFileSync(path.resolve(baseDir, "../static/drawer.js"), "utf-8");
  assert.ok(drawerSrc.indexOf("bodyEl.appendChild(feed)") < drawerSrc.indexOf("bodyEl.appendChild(pendingWrap)"), "Pending decision cards in topic popover must render BELOW chat feed");
});

test("R11: Collie <-> Sheep 4-tier priority choreography, realistic sound cooldowns, and Eco Mode controls", () => {
  const mkNode = (key, state, routerBusy) => ({ key, state, topic: { key, state, routerBusy: Boolean(routerBusy) } });
  const nodes = [
    mkNode("t-work", "working", false),
    mkNode("t-attn", "attention", false),
    mkNode("t-busy", "working", true),
  ];

  // Priority 1: routerBusy beats brief event & attention
  const p1 = creatures.pickCollieBehaviorTarget({
    sheepNodes: nodes,
    briefEvent: { kind: "start", topicKey: "t-work", until: 5000 },
    nowMs: 1000,
  });
  assert.equal(p1.mode, "router");
  assert.equal(p1.topicKey, "t-busy");
  assert.ok(p1.speed >= 180);

  // Priority 2: brief start/complete interaction beats attention guard
  const nodesNoBusy = nodes.slice(0, 2);
  const p2 = creatures.pickCollieBehaviorTarget({
    sheepNodes: nodesNoBusy,
    briefEvent: { kind: "complete", topicKey: "t-work", until: 5000 },
    nowMs: 1000,
  });
  assert.equal(p2.mode, "complete");
  assert.equal(p2.topicKey, "t-work");

  // Priority 2b: brief attention reminder alerts temporarily while active, then releases Collie immediately once expired!
  const p2Attn = creatures.pickCollieBehaviorTarget({
    sheepNodes: nodesNoBusy,
    briefEvent: { kind: "attention", topicKey: "t-attn", until: 8000 },
    nowMs: 1000,
  });
  assert.equal(p2Attn.mode, "attention");
  assert.equal(p2Attn.topicKey, "t-attn");

  // Unhandled attention MUST NOT permanently leash Collie once the brief reminder expires!
  const p3Expired = creatures.pickCollieBehaviorTarget({
    sheepNodes: nodesNoBusy,
    briefEvent: { kind: "attention", topicKey: "t-attn", until: 500 }, // expired
    nowMs: 1000,
  });
  assert.equal(p3Expired.mode, "patrol", "Expired attention reminder must release Collie to normal patrol");
  const p3OnlyAttn = creatures.pickCollieBehaviorTarget({
    sheepNodes: [mkNode("t-attn", "attention", false)],
    nowMs: 1000,
  });
  assert.equal(p3OnlyAttn.mode, "home", "Unhandled attention with no working sheep must let Collie rest freely at home");

  // Priority 3: patrol when working sheep exist, home when none
  const p4a = creatures.pickCollieBehaviorTarget({ sheepNodes: [mkNode("t-work", "working", false)], nowMs: 1000 });
  assert.equal(p4a.mode, "patrol");
  const p4b = creatures.pickCollieBehaviorTarget({ sheepNodes: [mkNode("t-idle", "idle", false)], nowMs: 1000 });
  assert.equal(p4b.mode, "home");

  // Started-working detector
  const prev = new Map([["t1", { state: "idle" }], ["t2", { state: "working" }]]);
  assert.deepEqual(
    creatures.detectStartedWorkingTopics(prev, [{ key: "t1", state: "working" }, { key: "t2", state: "working" }]),
    ["t1"]
  );

  // Sound engine exposes playSheepBaa & playDogBark and stays muted by default
  const mem = new Map();
  const fakeStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)) };
  const sfx = sound.createSoundEngine({ storage: fakeStorage });
  assert.equal(typeof sfx.playSheepBaa, "function");
  assert.equal(typeof sfx.playDogBark, "function");
  assert.equal(sfx.playSheepBaa(), false);
  assert.equal(sfx.playDogBark(), false);

  // Eco Mode button present in index.html & wired in renderer.js
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const htmlSrc = fs.readFileSync(path.resolve(baseDir, "../static/index.html"), "utf-8");
  const rendererSrc = fs.readFileSync(path.resolve(baseDir, "../static/renderer.js"), "utf-8");
  assert.ok(htmlSrc.includes('id="btn-effects"'), "Top HUD must include Eco Mode dynamic effects toggle button");
  assert.ok(rendererSrc.includes("setEffectsEnabled") && rendererSrc.includes("plaqueCache") && rendererSrc.includes("pillCache"));
});

test("R12: Completed topics graze on meadow + unread badge + manual pen/meadow persistence + real lazy audio + 3-tier depth + decorative windmill + spotlight filter", async () => {
  const now = Date.now();

  // 1. Completed / idle topics stay on meadow grazing; unreadCount tracks lastReadAt & working->idle, cleared by markTopicRead
  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
  };
  const live = store.createLiveStore({ storage: fakeStorage });
  live.state.stateSnap = { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] };

  // Tick 1: topicA is working, topicOld is 48h old idle
  live.state.superSnap = {
    router: { alive: true, status: "working" },
    topics: [
      { topic: "topicA", root_id: "rA", latest_at: new Date(now - 60_000).toISOString() },
      { topic: "topicOld", root_id: "rOld", latest_at: new Date(now - 48 * 3600_000).toISOString() },
    ],
    workers: [{ name: "wA", status: "working", kind: "claude", topic: "topicA" }],
    entries: [{ id: "e1", role: "collie", topic: "topicA", at: new Date(now - 30_000).toISOString(), text: "正在执行" }],
  };
  live.recompute("tick-1");
  assert.ok(live.getModel().meadowTopics.some((t) => t.key === "topicA"));
  assert.ok(live.getModel().barnTopics.some((t) => t.key === "topicOld"));

  // Tick 2: topicA finishes (worker gone -> state becomes idle). It MUST stay on meadow grazing & show unreadCount >= 1!
  live.state.superSnap = {
    router: { alive: true, status: "idle" },
    topics: [
      { topic: "topicA", root_id: "rA", latest_at: new Date(now).toISOString() },
      { topic: "topicOld", root_id: "rOld", latest_at: new Date(now - 48 * 3600_000).toISOString() },
    ],
    workers: [],
    entries: [
      { id: "e1", role: "collie", topic: "topicA", at: new Date(now - 30_000).toISOString(), text: "正在执行" },
      { id: "e2", role: "collie", topic: "topicA", at: new Date(now).toISOString(), text: "已完工！" },
    ],
  };
  live.recompute("tick-2");
  const tpA = live.getModel().meadowTopics.find((t) => t.key === "topicA");
  assert.ok(tpA, "Newly completed topic must remain on meadow grazing, never auto-archived into 羊圈");
  assert.equal(tpA.state, "idle");
  assert.ok(tpA.unreadCount >= 1 && tpA.hasUnread, "Newly completed topic must show unread badge until opened");

  // Opening topicA clears unread badge immediately & persists lastReadAt
  live.markTopicRead("topicA", now + 1000);
  const tpARead = live.getModel().meadowTopics.find((t) => t.key === "topicA");
  assert.equal(tpARead.unreadCount, 0);
  assert.equal(tpARead.hasUnread, false);
  assert.ok(JSON.parse(mem.get(store.STORAGE_LAST_READ)).topicA >= now + 1000);

  // 2. Manual drag-to-pen & release-to-meadow bidirectional persistence + auto-release when re-entering working/attention
  live.sendTopicToPen("topicA");
  assert.ok(live.getModel().barnTopics.some((t) => t.key === "topicA"), "Manually penned topic moves to 羊圈");
  assert.ok(!live.getModel().meadowTopics.some((t) => t.key === "topicA"));
  assert.ok(JSON.parse(mem.get(store.STORAGE_MANUAL_PEN)).includes("topicA"));

  // Release ancient topicOld from 羊圈 -> immediately returns to meadow & persists
  live.releaseTopicToMeadow("topicOld");
  assert.ok(live.getModel().meadowTopics.some((t) => t.key === "topicOld"), "Released topic immediately returns to meadow");
  assert.ok(JSON.parse(mem.get(store.STORAGE_MANUAL_MEADOW)).includes("topicOld"));

  // Auto-release: topicA (currently in manualPenTopics) re-enters working -> automatically released back to meadow!
  live.state.superSnap = {
    ...live.state.superSnap,
    workers: [{ name: "wA2", status: "working", kind: "claude", topic: "topicA" }],
  };
  live.recompute("tick-3");
  assert.ok(live.getModel().meadowTopics.some((t) => t.key === "topicA"), "Topic entering working must auto-release from 羊圈");
  assert.ok(!JSON.parse(mem.get(store.STORAGE_MANUAL_PEN)).includes("topicA"));

  // Barn drop-zone geometry helper
  assert.equal(layout.isPointInBarnDropZone(1750, 560), true);
  assert.equal(layout.isPointInBarnDropZone(500, 800), false);

  // 3. 3-tier depth layout: Foreground (working/attention) Y > Mid-ground (idle) Y > Far background (scheduled) Y
  const layeredModel = store.computePastureModel({
    superSnap: {
      router: { alive: true, status: "working" },
      topics: [
        { topic: "前景干活", root_id: "lw", latest_at: new Date(now).toISOString() },
        { topic: "前景拍板", root_id: "la", latest_at: new Date(now).toISOString() },
        { topic: "中景吃草", root_id: "li", latest_at: new Date(now - 60_000).toISOString() },
        { topic: "远景定时", root_id: "ls", latest_at: new Date(now).toISOString(), has_waiting_timer: true },
      ],
      workers: [{ name: "ww", status: "working", kind: "claude", topic: "前景干活" }],
      pending: [{ id: "pa", kind: "opt", summary: "拍板", topic: "前景拍板", options: ["好"] }],
      entries: [{ id: "pa", role: "collie", topic: "前景拍板", text: "拍板", options: ["好"] }],
    },
    stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
  });
  const lay3 = layout.computeLayout(layeredModel, "topic");
  const nWork = lay3.sheepNodes.find((n) => n.key === "前景干活");
  const nAttn = lay3.sheepNodes.find((n) => n.key === "前景拍板");
  const nIdle = lay3.sheepNodes.find((n) => n.key === "中景吃草");
  const nSched = lay3.sheepNodes.find((n) => n.key === "远景定时");
  assert.ok(nWork.y > nIdle.y && nAttn.y > nIdle.y, `Foreground working/attention (${nWork.y}/${nAttn.y}) must sit closer (larger Y) than mid-ground idle (${nIdle.y})`);
  assert.ok(nIdle.y > nSched.y, `Mid-ground idle (${nIdle.y}) must sit closer (larger Y) than far-background scheduled (${nSched.y})`);

  // 4. Real audio lazy loading: 0 fetch calls while muted; lazy fetches real MP3s on opt-in
  const fetchedUrls = [];
  class FakeAudioCtx {
    constructor() { this.state = "running"; this.currentTime = 0; this.destination = {}; }
    resume() { return Promise.resolve(); }
    decodeAudioData(buf) { return Promise.resolve({ duration: 1.0, buf }); }
    createBufferSource() { return { connect() {}, start() {} }; }
    createGain() { return { gain: { setValueAtTime() {} }, connect() {} }; }
  }
  const sfxMem = new Map();
  const sfx = sound.createSoundEngine({
    storage: { getItem: (k) => (sfxMem.has(k) ? sfxMem.get(k) : null), setItem: (k, v) => sfxMem.set(k, String(v)) },
    AudioContext: FakeAudioCtx,
    fetch: async (url) => {
      fetchedUrls.push(url);
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(16) };
    },
  });
  assert.equal(fetchedUrls.length, 0, "Muted sound engine must make 0 network fetches on initial load");
  assert.equal(sfx.playSheepBaa(), false);
  assert.equal(fetchedUrls.length, 0);
  sfx.setEnabled(true);
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(fetchedUrls.includes("./audio/sheep-baa.mp3"));
  assert.ok(fetchedUrls.includes("./audio/dog-bark.mp3"));
  assert.ok(fetchedUrls.includes("./audio/whistle.mp3"));

  // 5. Pure decorative windmill (no windmill plaque or hitItem) + top HUD 3-state pills use spotlight filter (applyFilter)
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const rendererSrc = fs.readFileSync(path.resolve(baseDir, "../static/renderer.js"), "utf-8");
  const appSrc = fs.readFileSync(path.resolve(baseDir, "../static/app.js"), "utf-8");
  assert.equal(rendererSrc.includes("风车定时"), false, "Windmill must not render any grass plaque");
  assert.equal(rendererSrc.includes('kind: "windmill"'), false, "Windmill must not register any hitItem");
  assert.ok(appSrc.includes('$("filter-working").addEventListener("click", () => applyFilter("working"))'));
  assert.ok(appSrc.includes('$("filter-scheduled").addEventListener("click", () => applyFilter("scheduled"))'));
  assert.ok(appSrc.includes('$("filter-attention").addEventListener("click", () => applyFilter("attention"))'));

  // 6. Dog feeding station replacement: plaque sits ABOVE bowl/sack, zero 饮水池 text, zero waterPoly overlay,
  //    sheep-graze.webp wired, distinct 3-tier depth scales, and hide-labels toggle present
  for (const rel of ["../static/index.html", "../static/app.js", "../static/renderer.js", "../static/drawer.js"]) {
    const src = fs.readFileSync(path.resolve(baseDir, rel), "utf-8");
    assert.equal(src.includes("饮水池"), false, `Found obsolete 饮水池 text in ${rel}`);
  }
  assert.equal(rendererSrc.includes("waterPoly"), false, "Old blue water rectangle overlay must be removed from renderer.js");
  assert.ok(layout.LANDMARKS.trough.badgeY < layout.LANDMARKS.trough.y, "Dog food plaque must sit strictly ABOVE the feeding station");
  assert.ok(nWork.y - nIdle.y >= 120 && nIdle.y - nSched.y >= 60, `3-tier depth spacing must be unmistakable (work=${nWork.y}, idle=${nIdle.y}, sched=${nSched.y})`);
  assert.ok(nWork.scale > nIdle.scale && nIdle.scale > nSched.scale, "3-tier perspective scale must step down from foreground -> mid -> far");
  const htmlSrc2 = fs.readFileSync(path.resolve(baseDir, "../static/index.html"), "utf-8");
  const spritesSrc2 = fs.readFileSync(path.resolve(baseDir, "../static/sprites.js"), "utf-8");
  assert.ok(htmlSrc2.includes('id="btn-labels"'), "Top HUD must include hide/show sheep labels toggle button");
  assert.ok(spritesSrc2.includes("sheep-graze.webp"), "sprites.js must load sheep-graze.webp");

  // 7. Audio priority & attention ID set-diff + true perspective scale gradient
  // 7a. working -> attention MUST NOT trigger detectCompletedTopics (zero sheep baa!)
  const prevMap = new Map([["t-dec", { state: "working" }], ["t-done", { state: "working" }]]);
  const completedKeys = creatures.detectCompletedTopics(prevMap, [
    { key: "t-dec", state: "attention", attentionTotal: 1, attentionCards: [{ id: "c2" }] },
    { key: "t-done", state: "idle", attentionTotal: 0, attentionCards: [] },
  ]);
  assert.deepEqual(completedKeys, ["t-done"], "working -> attention must never fire completion celebration / sheep baa");

  // 7b. Pending card ID set-diff triggers dog bark even when total attention count stays 1 (card replaced!)
  const tracker = { initialized: false, knownCardIds: new Set(), knownAgentNames: new Set() };
  assert.equal(store.detectNewAttentionAlerts(tracker, { attentionCards: [{ id: "c1" }], liveAgents: [] }, true), false, "Initial snapshot seeds without barking");
  assert.equal(store.detectNewAttentionAlerts(tracker, { attentionCards: [{ id: "c1" }], liveAgents: [] }, true), false, "Unchanged card ID does not re-bark");
  assert.equal(store.detectNewAttentionAlerts(tracker, { attentionCards: [{ id: "c2" }], liveAgents: [] }, true), true, "New card ID MUST trigger dog bark even when total count stays 1");

  // 7c. Dog bark strictly outranks sheep baa within 2000ms priority window
  let simClock = 10_000;
  const sfxPrio = sound.createSoundEngine({
    storage: { getItem: () => "1", setItem: () => {} },
    now: () => simClock,
    AudioContext: FakeAudioCtx,
    fetch: async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(16) }),
  });
  assert.equal(sfxPrio.playDogBark(), true);
  simClock += 500; // within 2s priority window
  assert.equal(sfxPrio.playSheepBaa(), false, "Sheep baa must be suppressed within 2s after dog bark");
  simClock += 2100; // after 2s window
  assert.equal(sfxPrio.playSheepBaa(), true, "Sheep baa allowed again after 2s dog-priority window");

  // 7d. Continuous one-point perspective linear gradient: far (~0.50x), mid (~0.69-0.81x), foreground (~1.00-1.12x)
  const sFar = layout.depthScale(485);
  const sMid = layout.depthScale(645);
  const sFore = layout.depthScale(890);
  assert.ok(sFar >= 0.50 && sFar <= 0.56, `Far perspective scale expected 0.50..0.56, got ${sFar}`);
  assert.ok(sMid >= 0.68 && sMid <= 0.78, `Mid perspective scale expected 0.68..0.78, got ${sMid}`);
  assert.ok(sFore >= 1.02 && sFore <= 1.14, `Foreground perspective scale expected 1.02..1.14, got ${sFore}`);
  assert.ok(sFar < sMid && sMid < sFore);

  // 7e. Smooth damped Collie following: escorting a steady-moving sheep produces 0 moving flicker!
  const mockCollie = { x: 800, y: 800, vx: 0, vy: 0, dir: "SE", gaitPhase: 0, moving: false };
  let sheepX = 960;
  const sheepVx = 48; // steady 48 px/s walking sheep
  let transitions = 0;
  let prevMoving = false;
  for (let f = 0; f < 90; f++) {
    sheepX += sheepVx * 0.04;
    creatures.stepCollieFollow(mockCollie, {
      targetX: sheepX - 100,
      targetY: 815,
      targetVx: sheepVx,
      targetVy: 0,
      maxSpeed: 195,
      dt: 0.04,
      lookTargetPos: { x: sheepX, y: 800 },
    });
    if (f > 5 && mockCollie.moving !== prevMoving) transitions++;
    prevMoving = mockCollie.moving;
  }
  assert.equal(transitions, 0, `Collie must smoothly escort a moving sheep with 0 stop/start flicker, got ${transitions} transitions`);
  assert.equal(mockCollie.moving, true, "Collie must remain continuously walking alongside a moving sheep");

  // 7f. Sticky slot assignment: when a 4th sheep finishes (working -> idle) and inserts at front, existing 3 idle sheep keep exact (homeX, homeY)!
  const stickySpots = layout.createStickySpots();
  const baseModel3 = store.computePastureModel({
    superSnap: {
      router: { alive: true, status: "working" },
      topics: [
        { topic: "idle-1", root_id: "i1", latest_at: new Date(now - 60_000).toISOString() },
        { topic: "idle-2", root_id: "i2", latest_at: new Date(now - 120_000).toISOString() },
        { topic: "idle-3", root_id: "i3", latest_at: new Date(now - 180_000).toISOString() },
        { topic: "new-fin", root_id: "i4", latest_at: new Date(now).toISOString() },
      ],
      workers: [{ name: "w4", status: "working", kind: "claude", topic: "new-fin" }],
    },
    stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
  });
  const layBefore = layout.computeLayout(baseModel3, "topic", { stickySpots });
  const beforePos = new Map(
    layBefore.sheepNodes.filter((n) => n.state === "idle").map((n) => [n.key, { x: n.homeX, y: n.homeY }])
  );
  assert.equal(beforePos.size, 3);

  // Now "new-fin" finishes (working -> idle) and sorts FIRST in the topic list!
  const afterModel4 = store.computePastureModel({
    superSnap: {
      router: { alive: true, status: "idle" },
      topics: [
        { topic: "new-fin", root_id: "i4", latest_at: new Date(now + 1000).toISOString() },
        { topic: "idle-1", root_id: "i1", latest_at: new Date(now - 60_000).toISOString() },
        { topic: "idle-2", root_id: "i2", latest_at: new Date(now - 120_000).toISOString() },
        { topic: "idle-3", root_id: "i3", latest_at: new Date(now - 180_000).toISOString() },
      ],
      workers: [],
    },
    stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
  });
  const layAfter = layout.computeLayout(afterModel4, "topic", { stickySpots });
  for (const [k, pos] of beforePos.entries()) {
    const sn = layAfter.sheepNodes.find((n) => n.key === k);
    assert.ok(sn, `Existing idle sheep ${k} must remain on meadow`);
    assert.equal(sn.homeX, pos.x, `Existing idle sheep ${k} homeX must stay pixel-locked (${pos.x} vs ${sn.homeX})`);
    assert.equal(sn.homeY, pos.y, `Existing idle sheep ${k} homeY must stay pixel-locked (${pos.y} vs ${sn.homeY})`);
  }

  // 7g. Collie main-app read_cursor sync: advancing last_read_entry_id clears Pasture unreadCount & unreadEntryIds immediately!
  const cursorModelUnread = store.computePastureModel({
    superSnap: {
      router: { alive: true, status: "idle" },
      last_read_entry_id: "e100",
      topics: [{ topic: "sync-topic", root_id: "s1", latest_at: new Date(now).toISOString() }],
      entries: [
        { id: "e99", role: "collie", topic: "sync-topic", at: new Date(now - 20_000).toISOString(), text: "old" },
        { id: "e101", role: "collie", topic: "sync-topic", at: new Date(now - 10_000).toISOString(), text: "new1" },
        { id: "e102", role: "collie", topic: "sync-topic", at: new Date(now).toISOString(), text: "new2" },
      ],
    },
    stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
  });
  const syncPen1 = cursorModelUnread.meadowTopics.find((t) => t.key === "sync-topic");
  assert.equal(syncPen1.unreadCount, 2);
  assert.deepEqual(syncPen1.unreadEntryIds, ["e101", "e102"]);

  const cursorModelRead = store.computePastureModel({
    superSnap: {
      router: { alive: true, status: "idle" },
      last_read_entry_id: "e102",
      topics: [{ topic: "sync-topic", root_id: "s1", latest_at: new Date(now).toISOString() }],
      entries: [
        { id: "e99", role: "collie", topic: "sync-topic", at: new Date(now - 20_000).toISOString(), text: "old" },
        { id: "e101", role: "collie", topic: "sync-topic", at: new Date(now - 10_000).toISOString(), text: "new1" },
        { id: "e102", role: "collie", topic: "sync-topic", at: new Date(now).toISOString(), text: "new2" },
      ],
    },
    unreadFinishedTopics: new Set(["sync-topic"]),
    stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
  });
  const syncPen2 = cursorModelRead.meadowTopics.find((t) => t.key === "sync-topic");
  assert.equal(syncPen2.unreadCount, 0, "Main-app last_read_entry_id >= max entry must immediately clear Pasture unreadCount");
  assert.deepEqual(syncPen2.unreadEntryIds, []);
  assert.ok(spritesSrc2.includes("sheep-lie.webp"), "sprites.js must load sheep-lie.webp");

  // 7h. Top HUD "空闲中 N" pill + silent drawer submit (zero onWhistleEffect calls) + bounded label anti-drift + 10-idle wide spread
  assert.equal(afterModel4.counts.idle, 4, "counts.idle must count resting meadow idle sheep");
  assert.ok(htmlSrc2.includes('id="filter-idle"'), "Top HUD must include 空闲中 state filter pill");
  const drawerSrc2 = fs.readFileSync(path.resolve(baseDir, "../static/drawer.js"), "utf-8");
  assert.equal(drawerSrc2.includes("onWhistleEffect()"), false, "drawer.js must never call onWhistleEffect() when submitting messages/replies");

  // Bounded label resolver never pushes any pill >26px above host; crowded low-prio pill retreats cleanly
  const crowdedPills = [
    { id: "hi", x: 500, y: 600, origX: 500, origY: 600, w: 120, h: 22, priority: 85 },
    { id: "lo1", x: 502, y: 601, origX: 502, origY: 601, w: 120, h: 22, priority: 20 },
    { id: "lo2", x: 504, y: 602, origX: 504, origY: 602, w: 120, h: 22, priority: 20 },
  ];
  creatures.resolveLabelRects(crowdedPills, []);
  for (const p of crowdedPills) {
    assert.ok(Math.abs(p.y - p.origY) <= 26, `Label ${p.id} drifted too far vertically: ${p.origY} -> ${p.y}`);
  }
  assert.equal(crowdedPills[0].hidden, false, "High-priority pill must stay visible");

  // 10 idle sheep spread across BOTH left and right halves of the wide mid-ground meadow
  const sticky10 = layout.createStickySpots();
  const tenIdleModel = store.computePastureModel({
    superSnap: {
      router: { alive: true, status: "idle" },
      topics: Array.from({ length: 10 }, (_, i) => ({
        topic: `空闲羊-${i}`,
        root_id: `id-${i}`,
        latest_at: new Date(now - i * 60_000).toISOString(),
      })),
      workers: [],
    },
    maxInitialRecentIdle: 12,
    stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
  });
  const lay10 = layout.computeLayout(tenIdleModel, "topic", { stickySpots: sticky10 });
  const leftCnt = lay10.sheepNodes.filter((n) => n.x < 750).length;
  const rightCnt = lay10.sheepNodes.filter((n) => n.x > 1050).length;
  assert.ok(leftCnt >= 2 && rightCnt >= 4, `10 idle sheep must spread across left (${leftCnt}) and right (${rightCnt}) meadow`);

  // 7i. Automatic single-topic conversation hydration persists across SSE recomputes + race guard in drawer.js
  const hMem = new Map();
  const hStore = store.createLiveStore({ storage: { getItem: (k) => (hMem.has(k) ? hMem.get(k) : null), setItem: (k, v) => hMem.set(k, String(v)) } });
  hStore.state.stateSnap = { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] };
  hStore.state.superSnap = {
    router: { alive: true, status: "idle" },
    topics: [{ topic: "AwemeASR方言优化", root_id: "asr1", preview: "是的，刚核对了 MR !265...", latest_at: new Date(now - 2 * 3600_000).toISOString() }],
    entries: [], // global window only has newer topics
    workers: [],
  };
  hStore.recompute("init-hydrate");
  assert.equal(hStore.needsTopicHydration("AwemeASR方言优化"), true);
  assert.equal(hStore.getModel().meadowTopics.find((t) => t.key === "AwemeASR方言优化").entries.length, 0);

  // Hydrate full history from /api/super/topics/view
  hStore.setHydratedTopicEntries("AwemeASR方言优化", [
    { id: "e10", role: "user", topic: "AwemeASR方言优化", at: new Date(now - 3 * 3600_000).toISOString(), text: "帮我核对下 MR !265 的 build 脚本" },
    { id: "e11", role: "collie", topic: "AwemeASR方言优化", at: new Date(now - 2 * 3600_000).toISOString(), text: "是的，刚核对了 MR !265，全部版本脚本一致。" },
  ], hStore.state.superSnap.topics[0].latest_at);
  assert.equal(hStore.needsTopicHydration("AwemeASR方言优化"), false);
  // Subsequent SSE recompute with empty global entries MUST preserve hydrated conversation!
  hStore.recompute("sse-next-tick");
  const hydratedPen = hStore.getModel().meadowTopics.find((t) => t.key === "AwemeASR方言优化");
  assert.equal(hydratedPen.entries.length, 2, "Hydrated topic entries must survive subsequent SSE recomputes");
  assert.equal(hydratedPen.entries[0].role, "user");
  assert.equal(hydratedPen.entries[1].role, "collie");
  assert.ok(drawerSrc2.includes("topicHydrateSeq") && drawerSrc2.includes("hydrateTopicIfNeeded"), "drawer.js must auto-hydrate with sequence race guard");
});

test("R13: Environment weather composition (time-of-day + rain/snow/fog/thunder + wind), resolved decision choice receipt & 青青草原 rename", () => {
  const baseDir = path.dirname(fileURLToPath(import.meta.url));

  // 1. Composite atmosphere resolves dawn/day/dusk/night x clear/cloudy/rain/thunderstorm/snow/fog + wind speed coupling
  const nightRain = weather.composeAtmosphere("night", "rain", 28, 0.8);
  assert.equal(nightRain.useNightBackdrop, true);
  assert.equal(nightRain.particleMode, "rain");
  assert.ok(nightRain.lanternAlpha >= 0.9, "Night rain must keep cozy barn/trough lanterns lit");
  assert.ok(nightRain.windmillSpeedMul > 1.5, "Higher wind_speed_kmh must accelerate windmill");

  const calmSnow = weather.composeAtmosphere("day", "snow", 4, 0.7);
  assert.equal(calmSnow.useNightBackdrop, false);
  assert.equal(calmSnow.particleMode, "snow");
  assert.ok(calmSnow.frostAlpha > 0.1, "Snow must apply subtle frost sheen");
  assert.ok(calmSnow.windmillSpeedMul < nightRain.windmillSpeedMul);

  const dayFog = weather.composeAtmosphere("day", "fog", 5, 0.7);
  assert.ok(dayFog.fogAlpha >= 0.35, "Fog must enable layered atmospheric mist bands");

  const dayStorm = weather.composeAtmosphere("day", "thunderstorm", 35, 0.95);
  assert.equal(dayStorm.lightningEnabled, true);
  assert.equal(dayStorm.particleMode, "thunderstorm");

  const dawnClear = weather.composeAtmosphere("dawn", "clear", 8, 0.3);
  assert.equal(dawnClear.period, "dawn");
  assert.ok(dawnClear.sunRaysAlpha > 0.15);

  const nightClear = weather.composeAtmosphere("night", "clear", 6, 0.3);
  assert.ok(nightClear.starsAlpha > 0.5 && nightClear.moonAlpha > 0.5);

  // 2. Engine live environment + preview override + clock advancement across dusk -> night
  const eng = weather.createWeatherEngine("auto");
  const envDay = {
    available: true,
    source: "open-meteo",
    location_source: "ip-api",
    location: { city: "北京" },
    time: { utc_offset_seconds: 28800, local_hhmm: "16:30", sunrise: "07:30", sunset: "16:50", period: "dusk", period_label: "黄昏", is_day: true },
    weather: { condition: "clear", label: "晴", temperature_c: 4.5, wind_speed_kmh: 12 },
  };
  eng.setEnvironment(envDay);
  const duskState = eng.snap({ theme: "light" });
  assert.equal(duskState.period, "dusk");
  assert.equal(duskState.useNightBackdrop, false);

  // Preview overrides live environment cleanly, then clearing restores live environment
  eng.setPreview("snow");
  const pvSnow = eng.snap({ theme: "light" });
  assert.equal(pvSnow.previewId, "snow");
  assert.equal(pvSnow.condition, "snow");
  assert.equal(pvSnow.particleMode, "snow");
  eng.setPreview(null);
  assert.equal(eng.snap({ theme: "light" }).period, "dusk");

  // Clock advance transitions dusk -> night smoothly without network fetch
  const nightMs = Date.UTC(2026, 11, 18, 12, 30, 0); // 20:30+08:00
  const envNight = weather.advanceEnvironmentClock(envDay, nightMs);
  assert.equal(envNight.time.period, "night");
  assert.equal(envNight.time.local_hhmm, "20:30");

  // All new weather eco specs strictly respect MAX_ECO_PARTICLES <= 40
  for (const mode of ["clear", "dawn", "golden", "cloudy", "overcast", "rain", "thunderstorm", "snow", "fog", "night"]) {
    const spec = creatures.getWeatherEcoSpec(mode);
    assert.ok(spec && spec.maxEco > 0 && spec.maxEco <= creatures.MAX_ECO_PARTICLES, `Eco spec ${mode} must be within 1..40`);
  }

  // 3. Resolved decision card choice receipt: optimistic, server e.pick, compat fields & linked user reply
  const decisionEntry = {
    id: "e50",
    role: "collie",
    text: "请选择部署方案",
    options: ["方案 A：灰度发布", "方案 B：全量发布"],
  };
  assert.equal(drawer.resolveEntryDecision(decisionEntry, [decisionEntry], new Map(), new Set(["e50"])), null);

  const localMap = new Map([["e50", { state: "picked", text: "方案 A：灰度发布", at: "2026-12-18T10:00:00Z" }]]);
  const optRes = drawer.resolveEntryDecision(decisionEntry, [decisionEntry], localMap, new Set(["e50"]));
  assert.equal(optRes.state, "picked");
  assert.equal(optRes.text, "方案 A：灰度发布");

  const serverPicked = { ...decisionEntry, pick: { state: "picked", text: "方案 B：全量发布", at: "2026-12-18T10:01:00Z" } };
  const srvRes = drawer.resolveEntryDecision(serverPicked, [serverPicked], null, new Set());
  assert.equal(srvRes.state, "picked");
  assert.equal(srvRes.text, "方案 B：全量发布");

  const linkedReply = { id: "e51", role: "user", re: { entry: "e50" }, text: "方案 A：灰度发布", at: "2026-12-18T10:02:00Z" };
  const replyRes = drawer.resolveEntryDecision(decisionEntry, [decisionEntry, linkedReply], null, new Set());
  assert.equal(replyRes.state, "picked");
  assert.equal(replyRes.text, "方案 A：灰度发布");

  const compatEntry = { ...decisionEntry, chosen: "方案 A：灰度发布" };
  const compatRes = drawer.resolveEntryDecision(compatEntry, [compatEntry], null, new Set());
  assert.equal(compatRes.state, "picked");
  assert.equal(compatRes.text, "方案 A：灰度发布");

  // 4. Plugin renamed to 青青草原 while preserving collie-pasture id & route
  const manifest = JSON.parse(fs.readFileSync(path.resolve(baseDir, "../plugin.json"), "utf-8"));
  assert.equal(manifest.id, "collie-pasture");
  assert.equal(manifest.name, "青青草原");
  assert.equal(manifest.sidebar.title, "青青草原");
  const htmlSrc = fs.readFileSync(path.resolve(baseDir, "../static/index.html"), "utf-8");
  assert.ok(htmlSrc.includes("<title>青青草原 · Collie Pasture</title>"));
  assert.ok(htmlSrc.includes('<span class="brand-text">青青草原</span>'));
  assert.equal(htmlSrc.includes("边牧牧场"), false, "index.html must not contain old display name 边牧牧场");
});

test("R14: Pending decision cards resolve full Markdown body (never truncated summary), hydrate out-of-window entries, and preserve one-click locate", () => {
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const now = Date.now();

  const longMarkdown = [
    "### 隔夜 16h 回归验收结果",
    "",
    "**核心结论**：`api-gateway-v2`（`v1.2.0-rc3`, `canary=10%`）隔夜运行平稳，**无 OOM / 无 P99 毛刺**。",
    "",
    "> [!NOTE] 门禁补齐后即可在低峰窗口启动 Phase 1 灰度放量。",
    "",
    "| 检查项 | 状态 | 实测数据 |",
    "| --- | --- | --- |",
    "| QPS 承压 | 通过 | 412 req/s（零超时） |",
    "| 内存峰值 | 通过 | 1.4 / 2.0 GB |",
    "| 优雅退服 | 待补 | 缺 `DRAIN_GRACE_SEC` 与自动扩缩锁 |",
    "",
    "- 选项 1：补退服 env + 锁 HPA + 跑完整 CI（推荐）",
    "- 选项 2：仅补退服 env 并锁 HPA，暂不跑 CI",
    "- 选项 3：暂不动线上，继续观察",
    "",
    "```bash",
    "deployctl drain --lock-hpa --run-ci",
    "```",
  ].join("\n");
  const truncatedSummary = "canary-soak-16h 已完成 api-gateway-v2 (v1.2.0-rc3, canary=10%) 隔夜 16h ...";

  // 1. resolvePendingEntryId supports id, entry_id, entry (string), and entry (object)
  assert.equal(store.resolvePendingEntryId({ id: "e100" }), "e100");
  assert.equal(store.resolvePendingEntryId({ id: "p1", entry_id: "e200" }), "e200");
  assert.equal(store.resolvePendingEntryId({ id: "p2", entry: "e300" }), "e300");
  assert.equal(store.resolvePendingEntryId({ id: "p3", entry: { id: "e400", text: "full" } }), "e400");

  // 2. classifyPending marks hasFullEntry=false when only truncated summary is available, true when matched
  const unhydratedCard = store.classifyPending(
    { id: "e100", kind: "opt", summary: truncatedSummary, topic: "Release v1.2", options: ["方案1", "方案2"] },
    null
  );
  assert.equal(unhydratedCard.hasFullEntry, false);
  assert.equal(unhydratedCard.fullText, truncatedSummary);

  const hydratedCard = store.classifyPending(
    { id: "e100", kind: "opt", summary: truncatedSummary, topic: "Release v1.2", options: ["方案1", "方案2"] },
    { id: "e100", role: "collie", text: longMarkdown, files: ["/tmp/report.png"], options: ["方案1", "方案2"] }
  );
  assert.equal(hydratedCard.hasFullEntry, true);
  assert.equal(hydratedCard.fullText, longMarkdown);
  assert.deepEqual(hydratedCard.files, ["/tmp/report.png"]);

  // 3. Live store matches pending cards via hydratedTopicEntries (even older than last-40 slice) & setHydratedEntries (out-of-window fallback)
  const mem = new Map();
  const live = store.createLiveStore({
    storage: { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)) },
  });
  live.state.stateSnap = { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] };
  live.state.superSnap = {
    router: { alive: true, status: "idle" },
    topics: [{ topic: "Release v1.2", root_id: "r1200", latest_at: new Date(now).toISOString() }],
    pending: [
      { id: "e50", entry_id: "e50", kind: "opt", summary: truncatedSummary, topic: "Release v1.2", options: ["方案1", "方案2"] },
      { id: "e12", kind: "opt", summary: "release-bot 已完成 PR #250 推送与 PR #260 核查： ...", topic: "Release v1.2", options: ["合入 PR #250", "暂不合入"] },
    ],
    entries: [], // Neither e50 nor e12 is in global /api/super recent window
    workers: [],
  };
  live.recompute("init-unhydrated");
  let pen = live.getModel().allPens.find((p) => p.key === "Release v1.2");
  assert.equal(pen.attentionCards.length, 2);
  assert.equal(pen.attentionCards[0].hasFullEntry, false);
  assert.equal(pen.attentionCards[1].hasFullEntry, false);

  // Hydrate topic via /api/super/topics/view with 50 entries where e50 is index 0 (older than last-40 display slice!)
  const fiftyEntries = [
    { id: "e50", role: "collie", topic: "Release v1.2", at: new Date(now - 60 * 60_000).toISOString(), text: longMarkdown, options: ["方案1", "方案2"] },
    ...Array.from({ length: 49 }, (_, i) => ({
      id: `e${51 + i}`,
      role: i % 2 === 0 ? "user" : "collie",
      topic: "Release v1.2",
      at: new Date(now - (49 - i) * 60_000).toISOString(),
      text: `后续讨论消息 #${i + 1}`,
    })),
  ];
  live.setHydratedTopicEntries("Release v1.2", fiftyEntries, new Date(now).toISOString());
  pen = live.getModel().allPens.find((p) => p.key === "Release v1.2");
  const card50 = pen.attentionCards.find((c) => c.id === "e50");
  const card12Before = pen.attentionCards.find((c) => c.id === "e12");
  assert.equal(card50.hasFullEntry, true, "Pending card returned by /api/super/topics/view must resolve full text even if older than 40-entry display slice");
  assert.equal(card50.fullText, longMarkdown);
  assert.equal(card12Before.hasFullEntry, false, "Out-of-topic-window pending card remains flagged for on-demand fetch");

  // On-demand fetch (/api/super/earlier?anchor=e12) populates e12 and survives subsequent SSE recomputes
  const fullE12 = "## PR #250 与 PR #260 核查明细\n\n- 生产 `4xCPU` 零变动\n- 镜像构建 `v1.2.0-rc3` 已通过全量单测\n- 请确认是否先合入 PR #250 并发布正式版本。";
  live.setHydratedEntries([{ id: "e12", role: "collie", topic: "Release v1.2", at: new Date(now - 120 * 60_000).toISOString(), text: fullE12 }]);
  live.recompute("sse-subsequent-tick");
  pen = live.getModel().allPens.find((p) => p.key === "Release v1.2");
  const card12After = pen.attentionCards.find((c) => c.id === "e12");
  assert.equal(card12After.hasFullEntry, true);
  assert.equal(card12After.fullText, fullE12);
  assert.equal(pen.attentionCards.find((c) => c.id === "e50").fullText, longMarkdown, "Previously hydrated full body must survive subsequent SSE recomputes");

  // 4. drawer.resolvePendingCardContent resolves full Markdown from topic entries without truncation & renders full GFM Markdown
  const resolved = drawer.resolvePendingCardContent(unhydratedCard, [{ id: "e100", text: longMarkdown, files: ["/tmp/a.png"] }]);
  assert.equal(resolved.hasFullEntry, true);
  assert.equal(resolved.text, longMarkdown);
  assert.deepEqual(resolved.files, ["/tmp/a.png"]);
  const mdHtml = markdown.renderMarkdownToHtml(resolved.text);
  assert.ok(mdHtml.includes("<table class=\"md-table\">"), "Full pending body must preserve GFM tables");
  assert.ok(mdHtml.includes("<ul class=\"md-list\">"), "Full pending body must preserve bullet lists");
  assert.ok(mdHtml.includes("<strong>核心结论</strong>"), "Full pending body must preserve bold text");
  assert.ok(mdHtml.includes("<blockquote class=\"md-quote md-quote-note\">"), "Full pending body must preserve callout quotes");
  assert.ok(mdHtml.includes("<pre class=\"md-pre\">"), "Full pending body must preserve fenced code blocks");

  // 5. Actions exposes fetchEntryById; drawer & CSS enforce full rendering, zero line-clamp truncation, and bidirectional locate
  assert.equal(typeof actions.fetchEntryById, "function");
  const drawerSrc = fs.readFileSync(path.resolve(baseDir, "../static/drawer.js"), "utf-8");
  const cssSrc = fs.readFileSync(path.resolve(baseDir, "../static/style.css"), "utf-8");
  assert.equal(drawerSrc.includes("renderRichText(sumNode, card.summary)"), false, "Topic pending cards must never render truncated card.summary");
  assert.equal(drawerSrc.includes("renderRichText(summary, card.summary)"), false, "Mailbox pending cards must never render truncated card.summary");
  assert.ok(drawerSrc.includes("pending-card-body") && drawerSrc.includes("↑ 定位原消息") && drawerSrc.includes("待你拍板 · ↓ 前往底部拍板"));
  assert.ok(drawerSrc.includes("hydratePendingEntriesIfNeeded") && drawerSrc.includes("actions.fetchEntryById"));
  assert.match(cssSrc, /\.card-text\.pending-card-body\s*\{[^}]*white-space:\s*normal;[^}]*max-height:\s*none;/s);
  assert.equal(cssSrc.includes("-webkit-line-clamp"), false, "CSS must never apply -webkit-line-clamp truncation");
});

test("R15: Declarative sheep opacity, spotlight filter auto-reconciliation, search clear, drag cancellation & zero globalAlpha leak", () => {
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const now = Date.now();

  // 1. Pure declarative opacity & filter reconciliation helpers
  assert.equal(rendererMod.computeSheepRenderAlpha({ isBeingDragged: false, matched: true }), 1);
  assert.equal(rendererMod.computeSheepRenderAlpha({ isBeingDragged: true, matched: true }), 0.22);
  assert.equal(rendererMod.computeSheepRenderAlpha({ isBeingDragged: false, matched: false }), 0.24);
  assert.equal(rendererMod.computeSheepRenderAlpha({}), 1);

  assert.equal(rendererMod.normalizeFilterState("working"), "working");
  assert.equal(rendererMod.normalizeFilterState("idle"), "idle");
  assert.equal(rendererMod.normalizeFilterState("bogus"), null);
  assert.equal(rendererMod.normalizeSearchQuery("  Alpha "), "alpha");

  const tWork = { key: "t1", title: "Alpha 构建", state: "working", workingCount: 1, attentionTotal: 0, hasWaitingTimer: false, agents: [{ label: "w1", kind: "claude", model: "opus" }] };
  const tIdle = { key: "t2", title: "Beta 文档", state: "idle", workingCount: 0, attentionTotal: 0, hasWaitingTimer: false, agents: [] };
  const tAttn = { key: "t3", title: "Gamma 审批", state: "attention", workingCount: 0, attentionTotal: 1, hasWaitingTimer: false, agents: [] };

  assert.equal(rendererMod.matchesTopicFilter(tWork, "working", ""), true);
  assert.equal(rendererMod.matchesTopicFilter(tIdle, "working", ""), false);
  assert.equal(rendererMod.matchesTopicFilter(tIdle, null, ""), true);
  assert.equal(rendererMod.matchesTopicFilter(tWork, null, "alpha"), true);
  assert.equal(rendererMod.matchesTopicFilter(tIdle, null, "alpha"), false);
  assert.equal(rendererMod.matchesTopicFilter(tIdle, null, "   "), true);

  // SSE state transition reconciliation: working sheep finishes -> idle leaves 0 working matches -> auto-clear!
  const recBefore = rendererMod.reconcileSpotlightFilter("working", [tWork, tIdle, tAttn]);
  assert.deepEqual(recBefore, { filter: "working", cleared: false, matchCount: 1 });
  const recAfterFinish = rendererMod.reconcileSpotlightFilter("working", [{ ...tWork, state: "idle", workingCount: 0 }, tIdle, tAttn]);
  assert.deepEqual(recAfterFinish, { filter: null, cleared: true, matchCount: 0 });
  const recEmpty = rendererMod.reconcileSpotlightFilter("working", []);
  assert.equal(recEmpty.cleared, false);

  // Lost mouseup detection (cursor released outside browser/iframe)
  assert.equal(rendererMod.shouldCancelDragOnMouseMove(true, { buttons: 1 }), false);
  assert.equal(rendererMod.shouldCancelDragOnMouseMove(true, { buttons: 0 }), true);
  assert.equal(rendererMod.shouldCancelDragOnMouseMove(true, { buttons: 2 }), true);
  assert.equal(rendererMod.shouldCancelDragOnMouseMove(false, { buttons: 0 }), false);

  // 2. Full createRenderer simulation with spy 2D context: spotlight toggle, search clear, drag cancellations & ctx.globalAlpha isolation
  const winListeners = new Map();
  const docListeners = new Map();
  const canvasListeners = new Map();
  const addListener = (map, evt, fn) => {
    if (!map.has(evt)) map.set(evt, []);
    map.get(evt).push(fn);
  };
  const emit = (map, evt, payload = {}) => {
    for (const fn of (map.get(evt) || [])) fn(payload);
  };

  const makeMockCtx = () => {
    const stack = [];
    const ctx = {
      globalAlpha: 1,
      globalCompositeOperation: "source-over",
      fillStyle: "#000",
      strokeStyle: "#000",
      lineWidth: 1,
      lineCap: "butt",
      font: "12px sans-serif",
      textAlign: "left",
      textBaseline: "alphabetic",
      imageSmoothingEnabled: true,
      imageSmoothingQuality: "medium",
      save() { stack.push({ globalAlpha: this.globalAlpha, globalCompositeOperation: this.globalCompositeOperation }); },
      restore() {
        const s = stack.pop();
        if (s) {
          this.globalAlpha = s.globalAlpha;
          this.globalCompositeOperation = s.globalCompositeOperation;
        }
      },
      setTransform() {},
      translate() {},
      scale() {},
      rotate() {},
      beginPath() {},
      closePath() {},
      moveTo() {},
      lineTo() {},
      arc() {},
      arcTo() {},
      ellipse() {},
      quadraticCurveTo() {},
      bezierCurveTo() {},
      setLineDash() {},
      fill() {},
      stroke() {},
      fillRect() {},
      strokeRect() {},
      fillText() {},
      drawImage() {},
      measureText(txt) { return { width: String(txt || "").length * 7 }; },
      createLinearGradient() { return { addColorStop() {} }; },
      createRadialGradient() { return { addColorStop() {} }; },
    };
    return ctx;
  };

  const mockCtx = makeMockCtx();
  const canvasClasses = new Set();
  const mockCanvas = {
    width: 1280,
    height: 720,
    parentElement: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }) },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
    getContext: () => mockCtx,
    classList: {
      add: (c) => canvasClasses.add(c),
      remove: (c) => canvasClasses.delete(c),
      toggle: (c, on) => (on ? canvasClasses.add(c) : canvasClasses.delete(c)),
      contains: (c) => canvasClasses.has(c),
    },
    addEventListener: (evt, fn) => addListener(canvasListeners, evt, fn),
  };

  const prevWindowProps = {
    ColliePastureCamera: globalThis.ColliePastureCamera,
    ColliePastureWeather: globalThis.ColliePastureWeather,
    ColliePastureSprites: globalThis.ColliePastureSprites,
    ColliePastureCreatures: globalThis.ColliePastureCreatures,
    ColliePastureLayout: globalThis.ColliePastureLayout,
    document: globalThis.document,
    addEventListener: globalThis.addEventListener,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    devicePixelRatio: globalThis.devicePixelRatio,
  };

  try {
    globalThis.ColliePastureCamera = camera;
    globalThis.ColliePastureWeather = weather;
    globalThis.ColliePastureSprites = sprites;
    globalThis.ColliePastureCreatures = creatures;
    globalThis.ColliePastureLayout = layout;
    globalThis.devicePixelRatio = 1;
    globalThis.addEventListener = (evt, fn) => addListener(winListeners, evt, fn);
    globalThis.requestAnimationFrame = () => 1;
    globalThis.cancelAnimationFrame = () => {};
    globalThis.document = {
      hidden: false,
      activeElement: null,
      addEventListener: (evt, fn) => addListener(docListeners, evt, fn),
      createElement: () => ({ width: 64, height: 64, getContext: () => makeMockCtx() }),
    };

    const r = rendererMod.createRenderer({ canvas: mockCanvas });
    const pastureModel = store.computePastureModel({
      superSnap: {
        router: { alive: true, status: "working" },
        topics: [
          { topic: "Alpha 构建", root_id: "r1", latest_at: new Date(now).toISOString() },
          { topic: "Beta 文档", root_id: "r2", latest_at: new Date(now - 60_000).toISOString() },
        ],
        workers: [{ name: "w1", status: "working", kind: "claude", topic: "Alpha 构建" }],
      },
      stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
    });
    const pastureLayout = layout.computeLayout(pastureModel, "topic");
    r.setData(pastureModel, pastureLayout, "topic");
    r.fitWorld(false);
    r.renderOnce();

    // Baseline: all sheep opacity === 1 and context alpha === 1
    let states = r.getSheepOpacityStates();
    assert.equal(states.length, 2);
    assert.ok(states.every((s) => s.opacity === 1 && s.opacityCss === "1"), "Baseline sheep must render at opacity 1");
    assert.equal(r.getContextAlpha(), 1);

    // Spotlight filter ON -> idle dims to 0.24; spotlight filter OFF -> all restore to 1
    r.setFilter("working", "");
    states = r.getSheepOpacityStates();
    assert.equal(states.find((s) => s.key === "Alpha 构建").opacity, 1);
    assert.equal(states.find((s) => s.key === "Beta 文档").opacity, 0.24);
    assert.equal(r.getContextAlpha(), 1);

    r.setFilter(null, "");
    states = r.getSheepOpacityStates();
    assert.ok(states.every((s) => s.opacity === 1), "Clearing spotlight filter must restore all sheep to opacity 1");

    // Search ON -> non-match dims to 0.24; search cleared -> all restore to 1
    r.setFilter(null, "beta");
    states = r.getSheepOpacityStates();
    assert.equal(states.find((s) => s.key === "Beta 文档").opacity, 1);
    assert.equal(states.find((s) => s.key === "Alpha 构建").opacity, 0.24);
    r.setFilter(null, "");
    assert.ok(r.getSheepOpacityStates().every((s) => s.opacity === 1), "Clearing search query must restore all sheep to opacity 1");

    // Helper to begin an active sheep drag (>8px threshold) on "Beta 文档"
    const betaNode = pastureLayout.sheepNodes.find((n) => n.key === "Beta 文档");
    const startDragOnBeta = () => {
      const pt = r.camera.worldToScreen(betaNode.x, betaNode.y - 24);
      emit(canvasListeners, "mousedown", { button: 0, clientX: pt.x, clientY: pt.y });
      emit(winListeners, "mousemove", { clientX: pt.x + 28, clientY: pt.y + 18, buttons: 1, target: mockCanvas });
      const betaState = r.getSheepOpacityStates().find((s) => s.key === "Beta 文档");
      assert.equal(betaState.opacity, 0.22, "Actively dragged sheep ghost on grass must render at 0.22");
      assert.equal(r.isDragging(), true);
      return pt;
    };

    // 2a. Lost mouseup outside window -> mousemove with buttons===0 cancels drag and restores opacity === 1
    const ptA = startDragOnBeta();
    emit(winListeners, "mousemove", { clientX: ptA.x + 36, clientY: ptA.y + 20, buttons: 0, target: mockCanvas });
    assert.equal(r.isDragging(), false);
    assert.equal(canvasClasses.has("dragging"), false);
    assert.ok(r.getSheepOpacityStates().every((s) => s.opacity === 1), "Lost mouseup (buttons===0) must restore sheep opacity to 1");

    // 2b. Window blur cancels drag and restores opacity === 1
    startDragOnBeta();
    emit(winListeners, "blur", {});
    assert.equal(r.isDragging(), false);
    assert.ok(r.getSheepOpacityStates().every((s) => s.opacity === 1), "Window blur during drag must restore sheep opacity to 1");

    // 2c. pointercancel cancels drag and restores opacity === 1
    startDragOnBeta();
    emit(winListeners, "pointercancel", {});
    assert.equal(r.isDragging(), false);
    assert.ok(r.getSheepOpacityStates().every((s) => s.opacity === 1), "pointercancel during drag must restore sheep opacity to 1");

    // 2d. contextmenu cancels drag and restores opacity === 1
    startDragOnBeta();
    emit(canvasListeners, "contextmenu", {});
    assert.equal(r.isDragging(), false);
    assert.ok(r.getSheepOpacityStates().every((s) => s.opacity === 1), "contextmenu during drag must restore sheep opacity to 1");

    // 2e. Escape / cancelDrag() cancels drag and restores opacity === 1
    startDragOnBeta();
    assert.equal(r.cancelDrag(), true);
    assert.equal(r.isDragging(), false);
    assert.ok(r.getSheepOpacityStates().every((s) => s.opacity === 1), "cancelDrag() must restore sheep opacity to 1");

    // 2f. SSE setData removes dragged topic & later re-adds it -> stale sheepDrag is purged so returned sheep has opacity === 1
    startDragOnBeta();
    const withoutBetaModel = store.computePastureModel({
      superSnap: {
        router: { alive: true, status: "working" },
        topics: [{ topic: "Alpha 构建", root_id: "r1", latest_at: new Date(now).toISOString() }],
        workers: [{ name: "w1", status: "working", kind: "claude", topic: "Alpha 构建" }],
      },
      stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
    });
    r.setData(withoutBetaModel, layout.computeLayout(withoutBetaModel, "topic"), "topic");
    assert.equal(r.isDragging(), false, "Removing dragged topic via SSE must purge sheepDrag immediately");
    r.setData(pastureModel, pastureLayout, "topic");
    r.renderOnce();
    assert.ok(r.getSheepOpacityStates().every((s) => s.opacity === 1), "Returned sheep must render at opacity 1 after stale drag purge");

    // 2g. Simulated leaked ctx.globalAlpha before frame is reset declaratively to 1 by drawFrame()
    mockCtx.globalAlpha = 0.22;
    r.renderOnce();
    assert.equal(r.getContextAlpha(), 1, "drawFrame() must declaratively reset leaked ctx.globalAlpha back to 1");
    assert.ok(r.getSheepOpacityStates().every((s) => s.opacity === 1));
  } finally {
    for (const [k, v] of Object.entries(prevWindowProps)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }

  // 3. Static source guardrails in app.js, renderer.js & style.css
  const appSrc = fs.readFileSync(path.resolve(baseDir, "../static/app.js"), "utf-8");
  const rendererSrc = fs.readFileSync(path.resolve(baseDir, "../static/renderer.js"), "utf-8");
  const cssSrc = fs.readFileSync(path.resolve(baseDir, "../static/style.css"), "utf-8");
  assert.ok(appSrc.includes("reconcileSpotlightFilter") && appSrc.includes("clearAllSpotlightFilters"));
  assert.ok(appSrc.includes("renderer.cancelDrag") && appSrc.includes("syncSearchFilterNow"));
  assert.ok(rendererSrc.includes("shouldCancelDragOnMouseMove") && rendererSrc.includes("pointercancel") && rendererSrc.includes("contextmenu"));
  assert.equal(cssSrc.includes("var(--ink)"), false, "style.css must not reference undefined var(--ink) on .pill-idle.active");
});

test("R16: Weather popover pinned-city UI (search, quick cities, unpin), CSP cleanliness & preserved refresh/preview", () => {
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const htmlSrc = fs.readFileSync(path.resolve(baseDir, "../static/index.html"), "utf-8");
  const appSrc = fs.readFileSync(path.resolve(baseDir, "../static/app.js"), "utf-8");
  const cssSrc = fs.readFileSync(path.resolve(baseDir, "../static/style.css"), "utf-8");

  // 1. Required pinned-city controls exist inside weather popover alongside existing refresh & preview
  for (const id of ["wp-city-input", "wp-city-results", "wp-quick-cities", "wp-pinned-bar", "wp-unpin", "wp-refresh", "wp-preview-grid"]) {
    assert.ok(htmlSrc.includes(`id="${id}"`), `Missing #${id} in index.html`);
  }
  assert.ok(htmlSrc.includes("取消固定 / 恢复自动"), "Weather popover must expose unpin/restore-auto button");
  assert.equal(/\sstyle=/.test(htmlSrc), false, "index.html must not contain CSP-violating inline style attributes");

  // 2. Frontend wires city-search & location APIs + 6 quick Chinese cities + pinned source label
  assert.ok(appSrc.includes("./api/city-search") && appSrc.includes("./api/location"));
  for (const city of ["北京", "上海", "杭州", "深圳", "广州", "成都"]) {
    assert.ok(appSrc.includes(`name: "${city}"`), `Quick city ${city} must be present in app.js`);
  }
  assert.ok(appSrc.includes('"已固定"') && appSrc.includes("pinCity") && appSrc.includes("unpinCity"));

  // 3. Dedicated compact CSS classes exist in style.css
  for (const cls of [".wp-pin-section", ".wp-pinned-bar", ".wp-city-input", ".wp-city-results", ".wp-quick-cities", ".wp-city-chip"]) {
    assert.ok(cssSrc.includes(cls), `Missing ${cls} rule in style.css`);
  }
});

test("R17: Topic popover widen/restore toggle, localStorage persistence, left/right edge drag-resize, viewport clamping & Markdown table guards", () => {
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const htmlSrc = fs.readFileSync(path.resolve(baseDir, "../static/index.html"), "utf-8");
  const cssSrc = fs.readFileSync(path.resolve(baseDir, "../static/style.css"), "utf-8");
  const appSrc = fs.readFileSync(path.resolve(baseDir, "../static/app.js"), "utf-8");

  // 1. Width bounds across desktop, medium, and narrow viewports
  const b1440 = drawer.getPopoverWidthBounds(1440);
  assert.equal(b1440.defaultW, 410);
  assert.equal(b1440.wideW, 820);
  assert.equal(b1440.minW, 360);
  assert.ok(b1440.maxW >= 820 && b1440.maxW <= 1440 - 24);

  const b900 = drawer.getPopoverWidthBounds(900);
  assert.equal(b900.wideW, Math.floor(900 * 0.88));
  assert.ok(b900.maxW <= 900 - 24);

  const b420 = drawer.getPopoverWidthBounds(420);
  assert.ok(b420.wideW <= 420 - 24 && b420.defaultW <= 420 - 24 && b420.minW <= b420.defaultW);

  // 2. Toggle + localStorage persistence + corruption safety + viewport clamping
  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
  };
  let pref = drawer.loadPopoverWidthPref(fakeStorage);
  assert.equal(pref.mode, "default");
  assert.equal(drawer.resolvePopoverWidth(pref, 1440).width, 410);
  assert.equal(drawer.resolvePopoverWidth(pref, 1440).isExpanded, false);

  pref = drawer.savePopoverWidthPref(drawer.togglePopoverWidthPref(pref, 1440), fakeStorage);
  assert.equal(pref.mode, "wide");
  assert.equal(drawer.resolvePopoverWidth(pref, 1440).width, 820);
  assert.equal(drawer.resolvePopoverWidth(pref, 1440).isExpanded, true);
  // Persisted across reload
  const reloaded = drawer.loadPopoverWidthPref(fakeStorage);
  assert.equal(reloaded.mode, "wide");
  // Clamps cleanly when window narrows to 900px
  assert.equal(drawer.resolvePopoverWidth(reloaded, 900).width, 792);

  // Toggle back restores default width
  pref = drawer.savePopoverWidthPref(drawer.togglePopoverWidthPref(reloaded, 1440), fakeStorage);
  assert.equal(pref.mode, "default");
  assert.equal(drawer.resolvePopoverWidth(pref, 1440).width, 410);

  // Custom dragged width > default+24 -> toggle restores default; custom width <= default -> toggle widens
  const customWide = { mode: "custom", customWidth: 660 };
  assert.equal(drawer.resolvePopoverWidth(customWide, 1440).isExpanded, true);
  assert.equal(drawer.togglePopoverWidthPref(customWide, 1440).mode, "default");
  const customNarrow = { mode: "custom", customWidth: 380 };
  assert.equal(drawer.resolvePopoverWidth(customNarrow, 1440).isExpanded, false);
  assert.equal(drawer.togglePopoverWidthPref(customNarrow, 1440).mode, "wide");

  // Corrupt storage value degrades cleanly
  fakeStorage.setItem(drawer.POPOVER_WIDTH_STORAGE_KEY, "{broken-json");
  assert.equal(drawer.loadPopoverWidthPref(fakeStorage).mode, "default");

  // 3. Left & right edge drag-resize geometry + strict viewport clamping
  const dragR = drawer.computeDragResizeGeometry({ edge: "right", startLeft: 80, startWidth: 410, deltaX: 250, viewW: 1440 });
  assert.equal(dragR.width, 660);
  assert.equal(dragR.left, 80);
  assert.equal(dragR.right, 740);
  assert.equal(dragR.isExpanded, true);

  // Right edge drag near right viewport border shifts left cleanly so right <= viewW - 12
  const dragRClamp = drawer.computeDragResizeGeometry({ edge: "right", startLeft: 980, startWidth: 410, deltaX: 300, viewW: 1440 });
  assert.equal(dragRClamp.width, 710);
  assert.ok(dragRClamp.left >= 12 && dragRClamp.right <= 1440 - 12, `Right drag overflowed: left=${dragRClamp.left}, right=${dragRClamp.right}`);

  // Left edge drag leftward grows width while keeping right edge anchored
  const dragL = drawer.computeDragResizeGeometry({ edge: "left", startLeft: 920, startWidth: 410, deltaX: -300, viewW: 1440 });
  assert.equal(dragL.width, 710);
  assert.equal(dragL.right, 1330);
  assert.equal(dragL.left, 620);

  // Left edge drag clamps at minW and maxW and never crosses left margin
  const dragLMin = drawer.computeDragResizeGeometry({ edge: "left", startLeft: 920, startWidth: 410, deltaX: 400, viewW: 1440 });
  assert.equal(dragLMin.width, b1440.minW);
  assert.equal(dragLMin.right, 1330);
  const dragLMax = drawer.computeDragResizeGeometry({ edge: "left", startLeft: 40, startWidth: 410, deltaX: -900, viewW: 900 });
  assert.equal(dragLMax.width, b900.maxW);
  assert.ok(dragLMax.left >= 12 && dragLMax.right <= 900 - 12);

  // 4. computePopoverPosition clamps widened 820px dialog safely on left, right, and mid-meadow anchors
  for (const ax of [120, 720, 1320]) {
    const pos = drawer.computePopoverPosition({
      anchorX: ax,
      anchorY: 460,
      anchorBox: { left: ax - 60, top: 400, right: ax + 60, bottom: 520 },
      anchorClearance: 64,
      popW: 820,
      popH: 600,
      viewW: 1440,
      viewH: 900,
    });
    assert.ok(pos.left >= 12 && pos.left + 820 <= 1440 - 12, `Wide popover at ax=${ax} overflowed horizontally: left=${pos.left}`);
    assert.ok(pos.top >= 54 && pos.top + 600 <= 900 - 48, `Wide popover at ax=${ax} overflowed vertically: top=${pos.top}`);
  }
  const midPos = drawer.computePopoverPosition({
    anchorX: 720, anchorY: 460, anchorBox: { left: 660, top: 400, right: 780, bottom: 520 },
    anchorClearance: 64, popW: 820, popH: 600, viewW: 1440, viewH: 900,
  });
  assert.equal(midPos.placement, "center");
  assert.equal(midPos.arrowX, 0);
  assert.equal(midPos.arrowY, 0);

  // 5. HTML, CSS & app.js guardrails (CSP-clean, canvas pointer-events lock during drag, Markdown table styling, proxy fallback)
  for (const token of ['id="popover-widen"', 'id="popover-widen-icon-expand"', 'id="popover-widen-icon-restore"', 'data-resize-edge="left"', 'data-resize-edge="right"']) {
    assert.ok(htmlSrc.includes(token), `Missing ${token} in index.html`);
  }
  assert.equal(/\sstyle=/.test(htmlSrc), false, "index.html must remain free of inline style attributes");
  assert.ok(cssSrc.includes(".popover-widen") && cssSrc.includes(".popover-resize-handle"));
  assert.ok(cssSrc.includes("body.popover-resizing #pasture-canvas"), "CSS must lock pasture canvas pointer events while resizing popover");
  assert.ok(cssSrc.includes(".popover.is-wide .md-table") && cssSrc.includes("overflow-x: auto;"));
  assert.equal(cssSrc.includes("scroll-behavior: smooth;"), false, ".popover-body must not use CSS smooth scroll that causes auto-scroll-to-bottom lag");
  assert.ok(appSrc.includes('widenBtn: $("popover-widen")'));
  assert.ok(appSrc.includes('referrer: ""') && appSrc.includes('referrerPolicy: "same-origin"') && appSrc.includes("PINNED_LOC_STORAGE_KEY"));
});

test("R18: Topic popover auto-scrolls to full latest message on open, sheep switch, async hydration & respects manual scroll-up", async () => {
  // Lightweight DOM harness to exercise real createDrawer() open/hydrate/switch/widen/scroll lifecycle in Node
  const makeClassList = (initial = []) => {
    const set = new Set(initial);
    return {
      add: (...cs) => cs.forEach((c) => set.add(c)),
      remove: (...cs) => cs.forEach((c) => set.delete(c)),
      toggle: (c, force) => {
        if (force === undefined) {
          if (set.has(c)) { set.delete(c); return false; }
          set.add(c); return true;
        }
        if (force) set.add(c); else set.delete(c);
        return Boolean(force);
      },
      contains: (c) => set.has(c),
    };
  };
  const makeNode = (tag = "div") => {
    const listeners = new Map();
    const attrs = new Map();
    const node = {
      tagName: tag.toUpperCase(),
      className: "",
      classList: makeClassList(),
      dataset: {},
      style: {},
      children: [],
      textContent: "",
      value: "",
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 420,
      offsetWidth: 410,
      offsetHeight: 540,
      parentElement: null,
      append(...items) {
        for (const it of items) {
          if (it && typeof it === "object") {
            if (it._isFrag) {
              for (const ch of it.children) { ch.parentNode = node; node.children.push(ch); }
            } else {
              it.parentNode = node;
              node.children.push(it);
            }
          }
        }
      },
      appendChild(it) { this.append(it); return it; },
      prepend(it) { if (it && typeof it === "object") { it.parentNode = node; node.children.unshift(it); } },
      replaceChildren(...items) { node.children = []; node.append(...items); },
      remove() {
        if (node.parentNode && Array.isArray(node.parentNode.children)) {
          node.parentNode.children = node.parentNode.children.filter((c) => c !== node);
        }
      },
      addEventListener(evt, fn) {
        if (!listeners.has(evt)) listeners.set(evt, []);
        listeners.get(evt).push(fn);
      },
      dispatch(evt, payload = {}) {
        for (const fn of (listeners.get(evt) || [])) fn({ preventDefault() {}, stopPropagation() {}, ...payload });
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      removeAttribute(k) { attrs.delete(k); },
      querySelector(sel) {
        if (sel.includes("popover-widen-icon-expand")) return expandIco;
        if (sel.includes("popover-widen-icon-restore")) return restoreIco;
        return null;
      },
      querySelectorAll() { return []; },
      getBoundingClientRect() { return { left: 0, top: 0, width: 1440, height: 900, right: 1440, bottom: 900 }; },
      scrollTo(opts) { node.scrollTop = typeof opts === "object" ? Number(opts.top || 0) : Number(opts || 0); },
      contains(other) { return other === node; },
    };
    return node;
  };

  const expandIco = makeNode("svg");
  const restoreIco = makeNode("svg");
  const stage = makeNode("div");
  const root = makeNode("div");
  root.parentElement = stage;
  const arrowEl = makeNode("div");
  const titleEl = makeNode("h2");
  const subEl = makeNode("div");
  const extraEl = makeNode("span");
  const bodyEl = makeNode("div");
  const footEl = makeNode("div");
  const widenBtn = makeNode("button");
  const closeBtn = makeNode("button");

  const prevGlobals = {
    document: globalThis.document,
    ColliePastureStore: globalThis.ColliePastureStore,
    ColliePastureMarkdown: globalThis.ColliePastureMarkdown,
    requestAnimationFrame: globalThis.requestAnimationFrame,
  };
  const rafQueue = [];

  try {
    globalThis.ColliePastureStore = store;
    globalThis.ColliePastureMarkdown = null;
    globalThis.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };
    globalThis.document = {
      activeElement: null,
      documentElement: stage,
      body: makeNode("body"),
      createElement: (t) => makeNode(t),
      createElementNS: (_ns, t) => makeNode(t),
      createTextNode: (txt) => ({ nodeType: 3, textContent: String(txt) }),
      createDocumentFragment: () => {
        const f = { _isFrag: true, children: [], append(x) { f.children.push(x); }, appendChild(x) { f.children.push(x); return x; } };
        return f;
      },
      getElementById: () => null,
    };

    const now = Date.now();
    const mem = new Map();
    const fakeStorage = {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => mem.set(k, String(v)),
    };
    const liveStore = store.createLiveStore({ storage: fakeStorage });
    liveStore.state.stateSnap = { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] };
    liveStore.state.superSnap = {
      router: { alive: true, status: "idle" },
      topics: [
        { topic: "话题甲", root_id: "r1", preview: "最新消息预览", latest_at: new Date(now).toISOString() },
        { topic: "话题乙", root_id: "r2", preview: "话题乙预览", latest_at: new Date(now - 5000).toISOString() },
      ],
      entries: [
        { id: "e1", role: "user", topic: "话题甲", at: new Date(now - 30_000).toISOString(), text: "帮我跑下压测" },
        { id: "e2", role: "collie", topic: "话题甲", at: new Date(now).toISOString(), text: "压测已完成，含宽表格结果" },
      ],
      workers: [],
    };
    liveStore.recompute("init");

    let resolveTopicFetch;
    const fakeActions = {
      fetchTopicView: () => new Promise((res) => { resolveTopicFetch = res; }),
      fetchEntryById: async () => null,
    };

    const d = drawer.createDrawer({
      root, arrowEl, titleEl, subEl, extraEl, bodyEl, footEl, widenBtn, closeBtn,
      storage: fakeStorage,
      store: liveStore,
      actions: fakeActions,
    });
    liveStore.subscribe(() => d.refreshIfOpen());

    // 1. Open topic sheep -> scrolls immediately to full bottom (scrollHeight = 1280)
    bodyEl.scrollHeight = 1280;
    d.open("topic", "话题甲", { anchor: { x: 400, y: 420 } });
    assert.equal(bodyEl.scrollTop, 1280, "Initial open must snap to exact bottom");
    while (rafQueue.length) rafQueue.shift()();
    assert.equal(bodyEl.scrollTop, 1280, "rAF settle must remain at exact bottom");

    // 2. Async /api/super/topics/view hydration grows scrollHeight to 2150 -> auto-scrolls to 2150!
    bodyEl.scrollHeight = 2150;
    resolveTopicFetch({
      entries: [
        { id: "e0", role: "user", topic: "话题甲", at: new Date(now - 60_000).toISOString(), text: "历史背景" },
        { id: "e1", role: "user", topic: "话题甲", at: new Date(now - 30_000).toISOString(), text: "帮我跑下压测" },
        { id: "e2", role: "collie", topic: "话题甲", at: new Date(now).toISOString(), text: "压测已完成，含宽表格结果" },
      ],
    });
    await new Promise((r) => setTimeout(r, 10));
    while (rafQueue.length) rafQueue.shift()();
    assert.equal(bodyEl.scrollTop, 2150, "Async topic hydration must auto-scroll to new bottom");

    // 3. Widen toggle via button click updates width, aria-pressed, localStorage, and preserves bottom scroll
    assert.equal(d.isWide(), false);
    widenBtn.dispatch("click");
    assert.equal(d.isWide(), true);
    assert.equal(root.style.width, "820px");
    assert.equal(widenBtn.getAttribute("aria-pressed"), "true");
    assert.equal(JSON.parse(fakeStorage.getItem(drawer.POPOVER_WIDTH_STORAGE_KEY)).mode, "wide");
    while (rafQueue.length) rafQueue.shift()();
    assert.equal(bodyEl.scrollTop, 2150, "Toggling wide while stuck at bottom must preserve bottom scroll");

    // 4. User manually scrolls UP -> stickToBottom turns off, next SSE message does NOT yank them back down
    bodyEl.dispatch("wheel", { deltaY: -120 });
    bodyEl.scrollTop = 300;
    bodyEl.dispatch("scroll");
    bodyEl.scrollHeight = 2400;
    liveStore.state.superSnap = {
      ...liveStore.state.superSnap,
      entries: [
        ...liveStore.state.superSnap.entries,
        { id: "e3", role: "collie", topic: "话题甲", at: new Date(now + 2000).toISOString(), text: "新到达的后台消息" },
      ],
    };
    liveStore.recompute("sse-while-scrolled-up");
    while (rafQueue.length) rafQueue.shift()();
    assert.equal(bodyEl.scrollTop, 300, "Manual scroll-up must not be yanked back to bottom on background SSE update");

    // 5. Switching to another sheep resets stickToBottom=true and scrolls to bottom of new sheep!
    bodyEl.scrollHeight = 1640;
    d.open("topic", "话题乙", { anchor: { x: 960, y: 420 } });
    while (rafQueue.length) rafQueue.shift()();
    assert.equal(bodyEl.scrollTop, 1640, "Switching to another topic sheep must scroll straight to bottom");
  } finally {
    for (const [k, v] of Object.entries(prevGlobals)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }
});

test("R19: Configurable auto-pen idle threshold (hour+day presets, unlimited custom duration >24h, persistence, active/open-dialog shields, release timer reset & CSS cascade + multiline decision button guards)", () => {
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const drawerSrc = fs.readFileSync(path.resolve(baseDir, "../static/drawer.js"), "utf-8");
  const cssSrc = fs.readFileSync(path.resolve(baseDir, "../static/style.css"), "utf-8");
  const DAY = 24 * 3600 * 1000;
  const HOUR = 3600 * 1000;
  const MIN = 60 * 1000;

  // 1. Default & hour + day preset tiers + unit helpers
  assert.equal(store.DEFAULT_AUTO_PEN_IDLE_MS, 6 * HOUR);
  assert.equal(store.AUTO_PEN_CUSTOM_VALUE, "custom");
  assert.deepEqual(
    store.AUTO_PEN_UNITS.map((u) => u.key),
    ["day", "hour", "minute"],
    "Custom duration units must default to day, followed by hour and minute"
  );
  const presetValues = store.AUTO_PEN_OPTIONS.map((o) => o.value);
  assert.deepEqual(
    presetValues,
    [0, 1 * HOUR, 6 * HOUR, 12 * HOUR, 1 * DAY, 3 * DAY, 7 * DAY],
    "Preset tiers must cover 不自动 / 1h / 6h / 12h / 1d / 3d / 7d"
  );
  assert.equal(store.isPresetAutoPenMs(3 * DAY), true);
  assert.equal(store.isPresetAutoPenMs(7 * DAY), true);
  assert.equal(store.isPresetAutoPenMs(14 * DAY), false);
  assert.equal(store.isPresetAutoPenMs(45 * MIN), false);

  // 1b. Custom duration parser, decomposer & label formatter (no 24h cap!)
  const p14d = store.parseCustomAutoPenInput("14", "day");
  assert.equal(p14d.ok, true);
  assert.equal(p14d.ms, 14 * DAY);
  assert.equal(store.formatAutoPenLabel(p14d.ms, "day"), "14 天");
  assert.deepEqual(store.decomposeAutoPenDuration(14 * DAY), { amount: 14, unit: "day" });

  const p365d = store.parseCustomAutoPenInput("365", "day");
  assert.equal(p365d.ok, true);
  assert.equal(p365d.ms, 365 * DAY);
  assert.equal(store.formatAutoPenLabel(p365d.ms, "day"), "365 天");

  const p48h = store.parseCustomAutoPenInput("48", "hour");
  assert.equal(p48h.ok, true);
  assert.equal(p48h.ms, 48 * HOUR);
  assert.equal(store.formatAutoPenLabel(p48h.ms, "hour"), "48 小时");
  assert.deepEqual(store.decomposeAutoPenDuration(48 * HOUR, "hour"), { amount: 48, unit: "hour" });

  const p45m = store.parseCustomAutoPenInput("45", "minute");
  assert.equal(p45m.ok, true);
  assert.equal(p45m.ms, 45 * MIN);
  assert.equal(store.formatAutoPenLabel(p45m.ms, "minute"), "45 分钟");
  assert.deepEqual(store.decomposeAutoPenDuration(45 * MIN), { amount: 45, unit: "minute" });

  for (const bad of ["", "0", "-3", "1.5", "abc", "366"]) {
    assert.equal(store.parseCustomAutoPenInput(bad, "day").ok, false, `Invalid day input ${JSON.stringify(bad)} must be rejected`);
  }

  // 2. Live store with controllable clock + injectable storage
  let simNow = Date.UTC(2026, 11, 18, 12, 0, 0);
  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };

  const makeSnap = (nowMs) => ({
    router: { alive: true, status: "working" },
    topics: [
      { topic: "idle-topic", root_id: "r1", latest_at: new Date(nowMs - 15 * MIN).toISOString() },
      { topic: "open-topic", root_id: "r2", latest_at: new Date(nowMs - 15 * MIN).toISOString() },
      { topic: "work-topic", root_id: "r3", latest_at: new Date(nowMs - 1 * HOUR).toISOString() },
      { topic: "attn-topic", root_id: "r4", latest_at: new Date(nowMs - 1 * HOUR).toISOString() },
      { topic: "sched-topic", root_id: "r5", latest_at: new Date(nowMs - 1 * HOUR).toISOString(), has_waiting_timer: true },
      { topic: "ancient-topic", root_id: "r6", latest_at: new Date(nowMs - 48 * HOUR).toISOString() },
    ],
    workers: [
      { name: "w-work", status: "working", kind: "claude", topic: "work-topic" },
    ],
    pending: [
      { id: "p-attn", kind: "opt", summary: "拍板", topic: "attn-topic", options: ["好"] },
    ],
    entries: [
      { id: "p-attn", role: "collie", topic: "attn-topic", text: "拍板", options: ["好"] },
    ],
  });

  const live = store.createLiveStore({ storage: fakeStorage, now: () => simNow });
  live.state.stateSnap = { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] };
  live.state.superSnap = makeSnap(simNow);
  live.recompute("init");

  // Default 6h: idle-topic & open-topic (15m old) stay on meadow; ancient-topic (48h old) is in 羊圈
  assert.ok(live.getModel().meadowTopics.some((t) => t.key === "idle-topic"));
  assert.ok(live.getModel().meadowTopics.some((t) => t.key === "open-topic"));
  assert.ok(live.getModel().barnTopics.some((t) => t.key === "ancient-topic"));

  // Protect currently open dialog topic & lower custom threshold to 10 minutes
  live.setOpenTopicKey("open-topic");
  live.setAutoPenIdleMs(10 * MIN, "minute");
  assert.equal(fakeStorage.getItem(store.STORAGE_AUTO_PEN_IDLE_MS), String(10 * MIN));
  assert.equal(fakeStorage.getItem(store.STORAGE_AUTO_PEN_UNIT), "minute");

  let m = live.getModel();
  // idle-topic (15m >= 10m) auto-returns to 羊圈!
  assert.ok(m.barnTopics.some((t) => t.key === "idle-topic"), "Stopped idle topic exceeding 10m must auto-return to 羊圈");
  // Strict safety boundaries: open-topic, work-topic, attn-topic, sched-topic MUST stay on meadow!
  for (const protectedKey of ["open-topic", "work-topic", "attn-topic", "sched-topic"]) {
    assert.ok(m.meadowTopics.some((t) => t.key === protectedKey), `Protected topic ${protectedKey} must NEVER be auto-penned`);
  }

  // Closing the open dialog allows open-topic to settle into 羊圈 cleanly
  live.setOpenTopicKey("");
  assert.ok(live.getModel().barnTopics.some((t) => t.key === "open-topic"));

  // 3. Releasing a 48h-old topic from 羊圈 resets its idle timer so it is NOT immediately sucked back into 羊圈!
  live.releaseTopicToMeadow("ancient-topic", simNow);
  assert.ok(live.getModel().meadowTopics.some((t) => t.key === "ancient-topic"), "Manually released 48h topic must stay on meadow immediately");
  simNow += 5 * MIN;
  live.recompute("after-5m");
  assert.ok(live.getModel().meadowTopics.some((t) => t.key === "ancient-topic"), "Released topic must remain on meadow before configured threshold elapses");
  simNow += 6 * MIN;
  live.recompute("after-11m");
  assert.ok(live.getModel().barnTopics.some((t) => t.key === "ancient-topic"), "Released topic returns to 羊圈 once fresh idle window expires");

  // 4. Day-level preset (3 天) and unlimited custom duration (14 天 > 24h) work with zero 24h cap!
  live.setAutoPenIdleMs(3 * DAY);
  live.releaseTopicToMeadow("ancient-topic", simNow);
  simNow += 2 * DAY + 12 * HOUR; // 60 hours (< 72h / 3 days)
  live.recompute("after-60h-under-3d");
  assert.ok(live.getModel().meadowTopics.some((t) => t.key === "ancient-topic"), "3-day preset must keep stopped topic on meadow past 24h (at 60h)");
  simNow += 13 * HOUR; // 73 hours (>= 72h / 3 days)
  live.recompute("after-73h-over-3d");
  assert.ok(live.getModel().barnTopics.some((t) => t.key === "ancient-topic"), "3-day preset must auto-pen stopped topic after 73h");

  // Custom 14 days persisted across reload & verified past 24h / 7d / 13d -> penned at 14d+1m
  live.setAutoPenIdleMs(14 * DAY, "day");
  assert.equal(fakeStorage.getItem(store.STORAGE_AUTO_PEN_IDLE_MS), String(14 * DAY));
  assert.equal(fakeStorage.getItem(store.STORAGE_AUTO_PEN_UNIT), "day");

  const reloaded = store.createLiveStore({ storage: fakeStorage, now: () => simNow });
  assert.equal(reloaded.getAutoPenIdleMs(), 14 * DAY, "Custom 14-day duration must persist across reload");
  assert.equal(reloaded.getAutoPenUnit(), "day", "Custom unit preference must persist across reload");
  reloaded.state.stateSnap = { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] };
  reloaded.state.superSnap = makeSnap(simNow);
  reloaded.releaseTopicToMeadow("idle-topic", simNow);
  simNow += 13 * DAY + 23 * HOUR;
  reloaded.recompute("after-13d23h-under-14d");
  assert.ok(reloaded.getModel().meadowTopics.some((t) => t.key === "idle-topic"), "Custom 14-day threshold must keep stopped topic on meadow at 13d23h");
  simNow += 2 * HOUR;
  reloaded.recompute("after-14d1h-over-14d");
  assert.ok(reloaded.getModel().barnTopics.some((t) => t.key === "idle-topic"), "Custom 14-day threshold must auto-pen stopped topic once 14 days elapse");

  // 5. Setting "不自动" (0) keeps released/idle meadow sheep indefinitely even after 400 days!
  reloaded.setAutoPenIdleMs(0);
  reloaded.releaseTopicToMeadow("idle-topic", simNow);
  simNow += 400 * DAY;
  reloaded.recompute("after-400d-disabled");
  assert.ok(reloaded.getModel().meadowTopics.some((t) => t.key === "idle-topic"), "autoPenIdleMs=0 (不自动) must keep stopped sheep on meadow indefinitely");

  // 6. UI, CSS cascade isolation & multi-line decision button guardrails
  assert.ok(drawerSrc.includes("barn-autopen-select") && drawerSrc.includes("停工话题羊自动回羊圈"));
  assert.ok(drawerSrc.includes("barn-autopen-custom-num") && drawerSrc.includes("barn-autopen-custom-unit") && drawerSrc.includes("barn-autopen-custom-apply"));
  assert.equal(
    drawerSrc.includes('className = "select barn-autopen-select"'),
    false,
    "barn-autopen-select must not inherit .select width:100% / padding:6px 9px"
  );
  const globalSelectIdx = cssSrc.indexOf(".input, .select, .textarea");
  const autopenSelectIdx = cssSrc.indexOf(".barn-autopen-bar .barn-autopen-select");
  assert.ok(globalSelectIdx >= 0 && autopenSelectIdx > globalSelectIdx, ".barn-autopen-select rule must appear after global .select rule");
  assert.ok(drawerSrc.includes("decision-opt-btn") && drawerSrc.includes("decision-opt-row"));
  assert.match(
    cssSrc,
    /\.btn\.decision-opt-btn\s*\{[^}]*height:\s*auto;[^}]*min-height:\s*32px;[^}]*padding:\s*7px 12px;[^}]*border-radius:\s*10px;[^}]*line-height:\s*1\.45;[^}]*white-space:\s*normal;[^}]*word-break:\s*break-word;/s,
    "Decision option buttons must allow multi-line wrapping with generous padding, auto height & rounded-rectangle radius"
  );
});

test("PR #4 review fixes: renameTopic protocol, WebP-only sprites, embed back-link, opt-in geo & zero unlisted plugins", async () => {
  const staticDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../static");
  const pluginDir = path.resolve(staticDir, "..");

  // 1. renameTopic matches Collie v0.4.14 DisallowUnknownFields():
  //    - First submit sends { from, to, reject_merge: true } (never undeclared `merge`)
  //    - Confirmed merge sends { from, to } (omits reject_merge & never sends `merge: true`)
  const seenCalls = [];
  const origFetch = globalThis.fetch;
  try {
    let nextStatus = 200;
    let nextBody = { ok: true };
    globalThis.fetch = async (url, init) => {
      seenCalls.push({ url, method: init?.method, body: init?.body ? JSON.parse(init.body) : null });
      return {
        ok: nextStatus >= 200 && nextStatus < 300,
        status: nextStatus,
        headers: { get: (k) => (String(k).toLowerCase() === "content-type" ? "application/json" : null) },
        json: async () => nextBody,
        text: async () => JSON.stringify(nextBody),
      };
    };

    const trustedEv = { isTrusted: true };

    // Untrusted event must be rejected before calling fetch
    await assert.rejects(
      () => actions.renameTopic({ isTrusted: false }, "旧话题", "新话题"),
      /仅接受页面真实点击/
    );
    assert.equal(seenCalls.length, 0);

    // First submit: sends reject_merge: true
    await actions.renameTopic(trustedEv, "旧话题", "新话题");
    assert.equal(seenCalls.length, 1);
    assert.equal(seenCalls[0].url, "../../api/super/topics/organize");
    assert.equal(seenCalls[0].method, "POST");
    assert.deepEqual(seenCalls[0].body, { from: "旧话题", to: "新话题", reject_merge: true });
    assert.equal("merge" in seenCalls[0].body, false);

    // Server returns 409 when target topic already exists -> propagates status 409 without sending undeclared merge field
    nextStatus = 409;
    nextBody = { error: "topic already exists" };
    await assert.rejects(
      () => actions.renameTopic(trustedEv, "旧话题", "已有话题", { confirmMerge: false }),
      (err) => err && err.status === 409
    );
    assert.equal(seenCalls.length, 2);
    assert.deepEqual(seenCalls[1].body, { from: "旧话题", to: "已有话题", reject_merge: true });

    // Confirmed merge: sends { from, to } ONLY (no reject_merge, no undeclared merge)
    nextStatus = 200;
    nextBody = { ok: true, merged: true };
    const mergedRes = await actions.renameTopic(trustedEv, "旧话题", "已有话题", { confirmMerge: true });
    assert.equal(mergedRes.ok, true);
    assert.equal(seenCalls.length, 3);
    assert.deepEqual(seenCalls[2].body, { from: "旧话题", to: "已有话题" });
    assert.equal("reject_merge" in seenCalls[2].body, false);
    assert.equal("merge" in seenCalls[2].body, false);
  } finally {
    globalThis.fetch = origFetch;
  }

  // 2. WebP-only sprite assets: zero PNGs in CORE_SPRITE_PATHS, BACKDROP_PATHS, COAT_SPRITES, or on disk
  for (const [k, rel] of Object.entries({ ...sprites.BACKDROP_PATHS, ...sprites.CORE_SPRITE_PATHS })) {
    assert.ok(rel.endsWith(".webp"), `Sprite ${k} must use WebP (${rel})`);
    const full = path.resolve(staticDir, rel);
    assert.ok(fs.existsSync(full), `Sprite file missing on disk: ${rel}`);
  }
  for (const [coatId, cfg] of Object.entries(sprites.COAT_SPRITES)) {
    for (const [pose, rel] of Object.entries(cfg.sprites || {})) {
      assert.ok(rel.endsWith(".webp"), `Coat ${coatId}.${pose} must use WebP (${rel})`);
      assert.ok(fs.existsSync(path.resolve(staticDir, rel)), `Coat sprite missing: ${rel}`);
    }
  }
  const spriteFilesOnDisk = fs.readdirSync(path.join(staticDir, "assets", "sprites"));
  assert.equal(
    spriteFilesOnDisk.filter((f) => f.endsWith(".png")).length,
    0,
    "All redundant/unused PNG sprite files must be removed"
  );

  // 3. Embedded iframe sidebar hides `.back-link` under [data-embed="1"]
  const cssSrc = fs.readFileSync(path.join(staticDir, "style.css"), "utf8");
  assert.match(cssSrc, /\[data-embed="1"\]\s+\.back-link\s*\{\s*display:\s*none;\s*\}/);

  // 4. Initial page load never auto-prompts browser geolocation (allowGeo opt-in only)
  const appSrc = fs.readFileSync(path.join(staticDir, "app.js"), "utf8");
  assert.ok(appSrc.includes("cfg.allowGeo === true"), "Browser geolocation must be strictly opt-in");
  assert.doesNotMatch(
    appSrc,
    /setTimeout\(\(\)\s*=>\s*\{\s*fetchLiveEnvironment\(\{[^}]*allowGeo:\s*true/s,
    "Initial load must not pass allowGeo: true"
  );

  // 5. Public contract assertions: config_schema & engine maps contain public keys only
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
  const schemaKeys = Array.isArray(manifest.config_schema)
    ? manifest.config_schema.map((f) => f.key)
    : Object.keys(manifest.config_schema || {});
  assert.deepEqual(
    schemaKeys,
    ["port", "default_view"],
    "plugin.json config_schema must strictly expose only public keys"
  );
  const expectedEngines = ["agy", "claude", "codex", "cursor", "other"];
  assert.deepEqual(
    Object.keys(store.ENGINE_META).sort(),
    expectedEngines,
    "ENGINE_META must only contain public engine keys"
  );
  assert.deepEqual(
    Object.keys(sprites.ENGINE_SCARVES).sort(),
    expectedEngines,
    "ENGINE_SCARVES must only contain public engine keys"
  );
});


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
const gameMod = require("../static/game.js");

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

  // Scheduled topic sheep naps in the upper flat plaza band (strictly inside WALKABLE_GROUND_POLYGON)
  const schedNode = lay14.sheepNodes.find((n) => n.key === "话题-2");
  const activeNode = lay14.sheepNodes.find((n) => n.key === "话题-0");
  assert.ok(schedNode && activeNode);
  assert.equal(schedNode.state, "scheduled");
  assert.ok(schedNode.x >= 260 && schedNode.x <= 2524 && schedNode.y >= 640 && schedNode.y < 920, `Scheduled sheep should rest in upper flat plaza, got (${schedNode.x},${schedNode.y})`);
  assert.ok(activeNode.y > schedNode.y, `Active sheep (${activeNode.y}) must sit in front of scheduled sheep (${schedNode.y})`);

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

  // 4. Native coat prefs sync action & 6-coat switcher migrated into System Settings
  const settingsSrc = fs.readFileSync(path.resolve(baseDir, "../static/settings.js"), "utf-8");
  const appSrc = fs.readFileSync(path.resolve(baseDir, "../static/app.js"), "utf-8");
  assert.equal(typeof actions.saveCoatPref, "function");
  assert.ok(settingsSrc.includes("切换边牧毛色") && appSrc.includes("Actions.saveCoatPref"));
  assert.equal(drawerSrc.includes("切换边牧毛色"), false);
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
  assert.equal(layout.isPointInBarnDropZone(layout.LANDMARKS.barn.x + 120, layout.LANDMARKS.barn.y + 120), true);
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
  assert.ok(nWork.y - nIdle.y >= 90 && nIdle.y - nSched.y >= 150, `3-tier depth spacing must be unmistakable (work=${nWork.y}, idle=${nIdle.y}, sched=${nSched.y})`);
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

  // 7d. Continuous one-point perspective linear gradient (scaled to 2x world): far (~0.50x), mid (~0.69-0.78x), foreground (~1.02-1.14x)
  const ws = layout.WORLD_SCALE || 1.45;
  const sFar = layout.depthScale(Math.round(485 * ws));
  const sMid = layout.depthScale(Math.round(645 * ws));
  const sFore = layout.depthScale(Math.round(890 * ws));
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
  const leftCnt = lay10.sheepNodes.filter((n) => n.x < layout.WORLD_W * 0.42).length;
  const rightCnt = lay10.sheepNodes.filter((n) => n.x > layout.WORLD_W * 0.54).length;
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
  assert.ok(drawerSrc.includes("pending-card-body") && drawerSrc.includes("chat-msg-decision-wrap") && drawerSrc.includes("pending-float-bar") && drawerSrc.includes("定位去拍板") && drawerSrc.includes("补充一句"));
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
  assert.ok(appSrc.includes("renderer.cancelDrag") && appSrc.includes("createSearchPalette"));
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
  assert.ok(drawerSrc.includes("barn-autopen-select") && drawerSrc.includes("自动回"));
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


test("R20: Full-DB /api/super/search fallback — dedup/aggregation, debounce/race cancel, empty/error states & cold-topic drawer hydration", async () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const htmlSrc = fs.readFileSync(path.join(dir, "../static/index.html"), "utf8");
  const cssSrc = fs.readFileSync(path.join(dir, "../static/style.css"), "utf8");
  const appSrc = fs.readFileSync(path.join(dir, "../static/app.js"), "utf8");
  const drawerSrc = fs.readFileSync(path.join(dir, "../static/drawer.js"), "utf8");

  // 1. Build local pasture model containing only recent topics (cold topic '示例历史归档Alpha' is outside local window)
  const nowMs = Date.parse("2026-12-18T16:10:00+08:00");
  const localModel = store.computePastureModel({
    nowMs,
    superSnap: {
      router: { alive: true, status: "idle" },
      topics: [
        { topic: "Agent可视化办公室", root_id: "e7000", preview: "草原搜索框改造", latest_at: "2026-12-18T16:05:00+08:00" },
        { topic: "本地旧羊圈话题", root_id: "e6000", preview: "在羊圈里", latest_at: "2026-12-17T01:00:00+08:00" },
      ],
      workers: [{ name: "w-active", status: "working", kind: "claude", topic: "Agent可视化办公室" }],
      entries: [],
    },
    stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
  });
  assert.equal(localModel.meadowTopics.length, 1);
  assert.equal(localModel.barnTopics.length, 1);
  assert.equal(store.searchTopics(localModel, "示例历史归档Alpha").total, 0);

  // 2. aggregateSearchHistoryTopics deduplicates by topic, excludes local meadow+barn topics, ignores non-chat kinds & sorts cleanly
  const searchResp = {
    query: "Alpha",
    total: 8,
    has_more: false,
    scope: "chat",
    results: [
      { id: "e7088", kind: "entry", role: "collie", topic: "Agent可视化办公室", at: "2026-12-18T16:06:55+08:00", snippet: "已派工接入搜索", score: 0.9 },
      { id: "e6001", kind: "entry", role: "user", topic: "本地旧羊圈话题", at: "2026-12-17T01:00:00+08:00", snippet: "已在本地羊圈", score: 0.8 },
      { id: "e5461", kind: "entry", role: "user", topic: "示例历史归档Alpha", at: "2026-12-17T15:48:37+08:00", snippet: "评估迁移旧节点至 Alpha", score: 0.5 },
      { id: "e5910", kind: "entry", role: "collie", topic: "示例历史归档Alpha", at: "2026-12-17T19:31:48+08:00", snippet: "已完成归档与清理   Alpha", score: 0.7 },
      { id: "e5910", kind: "entry", role: "collie", topic: "示例历史归档Alpha", at: "2026-12-17T19:31:48+08:00", snippet: "重复条目应去重", score: 0.7 },
      { id: "e5800", kind: "entry", role: "collie", topic: "季度资源盘点清单", at: "2026-12-17T18:37:21+08:00", snippet: "盘点 63 条 Alpha 记录", score: 0.6 },
      { id: "w-noise", kind: "worker", role: "", topic: "示例历史归档Alpha", at: "2026-12-18T16:00:00+08:00", snippet: "worker 噪音", score: 99 },
      { id: "messages.md", kind: "memory", role: "", topic: "", at: "2026-12-18T16:00:00+08:00", snippet: "memory 噪音", score: 99 },
    ],
  };
  const agg = store.aggregateSearchHistoryTopics(searchResp, localModel, "Alpha");
  assert.equal(agg.length, 2, "Must exclude local meadow+barn topics and non-chat kinds");
  assert.equal(agg[0].key, "示例历史归档Alpha", "Topic title match ('Alpha') must rank before body-only match");
  assert.equal(agg[0].hitCount, 2, "Duplicate entry id e5910 must be deduplicated");
  assert.equal(agg[0].latestAt, "2026-12-17T19:31:48+08:00");
  assert.equal(agg[0].latestSummary, "已完成归档与清理 Alpha");
  assert.equal(agg[0].state, "archive");
  assert.equal(agg[0].stateLabel, "历史归档");
  assert.equal(agg[0].hits.length, 2);
  assert.equal(agg[0].hits[0].id, "e5461", "Hits must be sorted chronologically oldest -> newest");
  assert.equal(agg[0].hits[1].id, "e5910");
  assert.equal(agg[1].key, "季度资源盘点清单");
  assert.equal(agg[1].hitCount, 1);

  // Empty & null payloads degrade cleanly
  assert.deepEqual(store.aggregateSearchHistoryTopics(null, localModel, "xyz"), []);
  assert.deepEqual(store.aggregateSearchHistoryTopics({ results: [] }, localModel, "xyz"), []);
  // Main meadow sheep count remains strictly unpolluted
  assert.equal(localModel.meadowTopics.length, 1);
  assert.equal(localModel.barnTopics.length, 1);

  // 3. createHistorySearchController: debounce coalescing, AbortController cancellation, out-of-order race guard, clear & error
  const fakeTimers = new Map();
  let nextTimerId = 1;
  const fakeSetTimeout = (fn, ms) => {
    const id = nextTimerId++;
    fakeTimers.set(id, { fn, ms });
    return id;
  };
  const fakeClearTimeout = (id) => { fakeTimers.delete(id); };
  const flushTimers = () => {
    const pending = Array.from(fakeTimers.entries());
    fakeTimers.clear();
    for (const [, entry] of pending) entry.fn();
  };

  const calls = [];
  const deferreds = [];
  const updates = [];
  const ctrl = store.createHistorySearchController({
    debounceMs: 260,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    onUpdate: (snap) => updates.push(snap),
    searchFn: (q, signal) => new Promise((resolve, reject) => {
      const rec = { q, signal, aborted: false, resolve, reject };
      if (signal) signal.addEventListener("abort", () => { rec.aborted = true; });
      calls.push(rec);
      deferreds.push(rec);
    }),
  });

  // Rapid typing within 260ms debounce -> only final query executes
  ctrl.schedule("卡");
  ctrl.schedule("示例");
  ctrl.schedule("示例历史归档Alpha");
  assert.equal(calls.length, 0, "No fetch should fire before debounce timer expires");
  assert.equal(ctrl.getState().status, "loading");
  assert.equal(ctrl.getState().query, "示例历史归档Alpha");
  flushTimers();
  assert.equal(calls.length, 1, "Debounced rapid typing must fire exactly 1 request");
  assert.equal(calls[0].q, "示例历史归档Alpha");

  // Start a newer search while req #1 is still in flight -> req #1 must be aborted & late resolution ignored!
  ctrl.schedule("季度资源盘点清单");
  assert.equal(calls[0].aborted, true, "New search must abort previous in-flight request");
  flushTimers();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].q, "季度资源盘点清单");

  // Fast req #2 resolves FIRST, then stale req #1 resolves LATE
  calls[1].resolve({ query: "季度资源盘点清单", results: [{ id: "e5800", topic: "季度资源盘点清单", snippet: "ok" }] });
  await Promise.resolve();
  assert.equal(ctrl.getState().status, "done");
  assert.equal(ctrl.getState().query, "季度资源盘点清单");
  assert.equal(ctrl.getState().rawData.query, "季度资源盘点清单");

  calls[0].resolve({ query: "示例历史归档Alpha", results: [{ id: "e5910", topic: "示例历史归档Alpha", snippet: "stale" }] });
  await Promise.resolve();
  assert.equal(ctrl.getState().query, "季度资源盘点清单", "Stale out-of-order response must never overwrite newer results");
  assert.equal(ctrl.getState().rawData.query, "季度资源盘点清单");

  // Clearing query cancels pending timers & resets to idle
  ctrl.schedule("将要取消");
  assert.equal(fakeTimers.size, 1);
  ctrl.schedule("");
  assert.equal(fakeTimers.size, 0);
  assert.equal(ctrl.getState().status, "idle");
  assert.equal(ctrl.getState().query, "");

  // Network error degrades cleanly to status="error" without throwing
  const errCtrl = store.createHistorySearchController({
    debounceMs: 0,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    searchFn: async () => { throw new Error("Hub offline"); },
  });
  await errCtrl.runNow("断网测试");
  assert.equal(errCtrl.getState().status, "error");
  assert.equal(errCtrl.getState().error, "Hub offline");

  // 4. actions.searchSuperHistory uses same-origin read-only GET /api/super/search?q=...&limit=...
  const origFetch = globalThis.fetch;
  const fetchLog = [];
  globalThis.fetch = async (url, init) => {
    fetchLog.push({ url, init });
    return {
      ok: true,
      status: 200,
      headers: { get: (h) => (String(h).toLowerCase() === "content-type" ? "application/json" : null) },
      json: async () => ({ query: "示例历史归档Alpha", results: [], total: 0, has_more: false, scope: "chat" }),
    };
  };
  try {
    const emptyOut = await actions.searchSuperHistory("   ");
    assert.equal(emptyOut.results.length, 0);
    assert.equal(fetchLog.length, 0, "Empty query must not issue HTTP request");

    const ac = new AbortController();
    const out = await actions.searchSuperHistory("示例历史归档Alpha", { limit: 50, signal: ac.signal });
    assert.equal(out.query, "示例历史归档Alpha");
    assert.equal(fetchLog.length, 1);
    assert.equal(fetchLog[0].url, "../../api/super/search?q=%E7%A4%BA%E4%BE%8B%E5%8E%86%E5%8F%B2%E5%BD%92%E6%A1%A3Alpha&limit=50");
    assert.equal(fetchLog[0].init.method, "GET");
    assert.equal(fetchLog[0].init.credentials, "same-origin");
    assert.equal(fetchLog[0].init.mode, "same-origin");
  } finally {
    globalThis.fetch = origFetch;
  }

  // 5. Clicking a historical cold topic opens the topic drawer, hydrates real messages via /api/super/topics/view, and falls back to search hits on error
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
      scrollHeight: 600,
      clientHeight: 420,
      offsetWidth: 410,
      offsetHeight: 540,
      parentElement: null,
      append(...items) {
        for (const it of items) {
          if (typeof it === "string") {
            node.children.push({ nodeType: 3, textContent: it });
          } else if (it && typeof it === "object") {
            if (it._isFrag) {
              for (const ch of it.children) { ch.parentNode = node; node.children.push(ch); }
            } else {
              it.parentNode = node;
              node.children.push(it);
            }
          }
        }
      },
      appendChild(it) { node.append(it); return it; },
      prepend(it) { if (it && typeof it === "object") { it.parentNode = node; node.children.unshift(it); } },
      replaceChildren(...items) { node.children = []; node.append(...items); },
      remove() {
        if (node.parentNode) {
          const i = node.parentNode.children.indexOf(node);
          if (i >= 0) node.parentNode.children.splice(i, 1);
          node.parentNode = null;
        }
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      removeAttribute(k) { attrs.delete(k); },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      querySelector(sel) {
        const match = (n) => {
          if (!n || typeof n !== "object") return false;
          if (sel.startsWith(".")) return String(n.className || "").split(/\s+/).includes(sel.slice(1));
          return false;
        };
        const walk = (n) => {
          for (const ch of (n.children || [])) {
            if (match(ch)) return ch;
            const found = walk(ch);
            if (found) return found;
          }
          return null;
        };
        return walk(node);
      },
      querySelectorAll(sel) {
        const out = [];
        const cls = sel.startsWith(".") ? sel.slice(1) : "";
        const walk = (n) => {
          for (const ch of (n.children || [])) {
            if (cls && String(ch.className || "").split(/\s+/).includes(cls)) out.push(ch);
            walk(ch);
          }
        };
        walk(node);
        return out;
      },
      contains(target) {
        if (target === node) return true;
        return node.children.some((c) => c && typeof c.contains === "function" && c.contains(target));
      },
      scrollTo(arg) { node.scrollTop = typeof arg === "object" ? Number(arg.top || 0) : Number(arg || 0); },
      getBoundingClientRect() { return { left: 0, top: 0, width: 1280, height: 800 }; },
    };
    return node;
  };
  const collectText = (n) => {
    if (!n) return "";
    if (typeof n === "string") return n;
    let out = n.textContent ? String(n.textContent) : "";
    if (n.innerHTML) out += " " + String(n.innerHTML);
    for (const ch of (n.children || [])) out += " " + collectText(ch);
    return out;
  };

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRAF = globalThis.requestAnimationFrame;
  const fakeDoc = {
    documentElement: makeNode("html"),
    body: makeNode("body"),
    activeElement: null,
    createElement: (tag) => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t ?? "") }),
    createDocumentFragment: () => {
      const f = {
        _isFrag: true,
        children: [],
        append(...xs) {
          for (const x of xs) {
            if (typeof x === "string") f.children.push({ nodeType: 3, textContent: x });
            else if (x && x._isFrag) f.children.push(...x.children);
            else if (x) f.children.push(x);
          }
        },
        appendChild(x) { f.append(x); return x; },
      };
      return f;
    },
    getElementById: () => null,
  };
  globalThis.document = fakeDoc;
  globalThis.window = { innerWidth: 1280, innerHeight: 800, addEventListener() {} };
  globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };

  try {
    const liveStore = store.createLiveStore({ storage: null, now: () => nowMs });
    liveStore.state.stateSnap = { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] };
    liveStore.state.superSnap = {
      router: { alive: true, status: "idle" },
      topics: [{ topic: "Agent可视化办公室", root_id: "e7000", preview: "主草原活跃话题", latest_at: "2026-12-18T16:05:00+08:00" }],
      workers: [{ name: "w-active", status: "working", kind: "claude", topic: "Agent可视化办公室" }],
      entries: [],
    };
    liveStore.recompute("seed");
    assert.equal(liveStore.getModel().meadowTopics.length, 1);

    const rootEl = makeNode("div");
    rootEl.parentElement = makeNode("div");
    const titleEl = makeNode("h2");
    const subEl = makeNode("div");
    const extraEl = makeNode("span");
    const bodyEl = makeNode("div");
    const footEl = makeNode("div");

    const fetchedTopics = [];
    const coldDrawer = drawer.createDrawer({
      root: rootEl,
      arrowEl: makeNode("div"),
      titleEl,
      subEl,
      extraEl,
      bodyEl,
      footEl,
      closeBtn: makeNode("button"),
      storage: null,
      store: liveStore,
      actions: {
        fetchTopicView: async (topicTitle) => {
          fetchedTopics.push(topicTitle);
          if (topicTitle === "示例历史归档Alpha") {
            return {
              topic: {
                root_id: "e5461",
                latest_at: "2026-12-17T19:31:48+08:00",
                topic: "示例历史归档Alpha",
                title: "示例历史归档Alpha",
                preview: "已完成归档与清理",
              },
              entries: [
                { id: "e5461", role: "user", topic: "示例历史归档Alpha", at: "2026-12-17T15:48:37+08:00", text: "评估示例归档 Alpha 迁移方案的可行性" },
                { id: "e5910", role: "collie", topic: "示例历史归档Alpha", at: "2026-12-17T19:31:48+08:00", text: "sample-archive-alpha 已完成归档与清理" },
              ],
            };
          }
          throw Object.assign(new Error("topic not found"), { status: 404 });
        },
        fetchTopicViewByEntry: async () => {
          throw Object.assign(new Error("not found"), { status: 404 });
        },
      },
      toast: () => {},
    });

    // Open cold topic '示例历史归档Alpha' (NOT in liveStore.getModel().allPens!)
    coldDrawer.open("topic", "示例历史归档Alpha", { anchor: { x: 400, y: 200 }, archiveTopic: agg[0] });
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(coldDrawer.isOpen(), true, "Opening historical cold topic must keep drawer open");
    assert.deepEqual(fetchedTopics, ["示例历史归档Alpha"]);
    assert.ok(collectText(titleEl).includes("示例历史归档Alpha"));
    assert.ok(collectText(extraEl).includes("历史归档"));
    assert.ok(collectText(subEl).includes("共 2 条消息"), `Expected message count in subtitle, got: ${subEl.textContent}`);
    const renderedMsgs = bodyEl.querySelectorAll(".chat-msg");
    assert.equal(renderedMsgs.length, 2, "Must render full real conversation entries from /api/super/topics/view");
    assert.ok(collectText(renderedMsgs[0]).includes("评估示例归档 Alpha 迁移方案"));
    assert.ok(collectText(renderedMsgs[1]).includes("sample-archive-alpha 已完成归档与清理"));
    assert.equal(liveStore.getModel().meadowTopics.length, 1, "Opening cold topic must never pollute main meadow sheep count");

    // Fallback when /api/super/topics/view returns 404: render search hit snippets instead of empty screen
    coldDrawer.open("topic", "季度资源盘点清单", { anchor: { x: 400, y: 200 }, archiveTopic: agg[1] });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(coldDrawer.isOpen(), true);
    const fbMsgs = bodyEl.querySelectorAll(".chat-msg");
    assert.equal(fbMsgs.length, 1, "404 fallback must display search hit snippets rather than blank drawer");
    assert.ok(collectText(fbMsgs[0]).includes("盘点 63 条 Alpha 记录"));
    assert.equal(liveStore.getModel().meadowTopics.length, 1);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.requestAnimationFrame = prevRAF;
  }

  // 6. Security & UI guardrails (CSP-clean, zero innerHTML, archive badge styling)
  assert.equal(/\sstyle=/.test(htmlSrc), false, "index.html must remain free of inline styles");
  assert.equal(/\.\s*innerHTML\b/.test(appSrc), false, "app.js must never assign/read .innerHTML (XSS guard)");
  assert.equal(/\.\s*innerHTML\b/.test(drawerSrc), false, "drawer.js must never assign/read .innerHTML (XSS guard)");
  const searchSrc = fs.readFileSync(path.join(dir, "../static/search.js"), "utf8");
  assert.equal(/\.\s*innerHTML\b/.test(searchSrc), false, "search.js must never assign/read .innerHTML (XSS guard)");
  assert.ok(cssSrc.includes(".badge.archive") && cssSrc.includes(".search-drop-item.is-archive") && cssSrc.includes(".barn-archive-row"));
  assert.ok(appSrc.includes("createSearchPalette") && appSrc.includes("searchCollieCmdK"));
  assert.ok(drawerSrc.includes("barnHistorySearch") && drawerSrc.includes("buildArchiveTopicPen"));
});

test("R21: Topic Popover selection-quote reply (1:1 Collie native cleaning, ownership, positioning, draft bar, payload & lifecycle)", async () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const htmlSrc = fs.readFileSync(path.join(dir, "../static/index.html"), "utf8");
  const cssSrc = fs.readFileSync(path.join(dir, "../static/style.css"), "utf8");
  const drawerSrc = fs.readFileSync(path.join(dir, "../static/drawer.js"), "utf8");
  const actionsSrc = fs.readFileSync(path.join(dir, "../static/actions.js"), "utf8");
  const appSrc = fs.readFileSync(path.join(dir, "../static/app.js"), "utf8");

  // 1. cleanSelectionQuoteText & formatExcerptQuotes (1:1 parity with Collie Go cleanQuoteExcerpt & JS helper)
  assert.equal(drawer.cleanSelectionQuoteText(""), "");
  assert.equal(drawer.cleanSelectionQuoteText("   \r\n\t \x00\x07\x1b  "), "");
  assert.equal(
    drawer.cleanSelectionQuoteText("  缓存淘汰阈值建议设为 256MB，\r\n\t避免高频抖动。\x00   "),
    "缓存淘汰阈值建议设为 256MB， 避免高频抖动。"
  );
  assert.equal(
    actions.cleanSelectionQuoteText("  第一行\n\t第二行\x00   第三列  "),
    "第一行 第二行 第三列"
  );
  const exact300 = "测".repeat(300);
  assert.equal(drawer.cleanSelectionQuoteText(exact300), exact300);
  assert.equal(Array.from(drawer.cleanSelectionQuoteText(exact300)).length, 300);

  const over340 = "字".repeat(340);
  const clipped = drawer.cleanSelectionQuoteText(over340);
  assert.equal(Array.from(clipped).length, 300, "Overlong excerpt must cap at 300 runes");
  assert.ok(clipped.endsWith("…"), "Truncated excerpt must end with ellipsis");

  // Surrogate-pair safe rune slicing (e.g. astral code points)
  const overEmoji = "😀".repeat(305);
  const clippedEmoji = drawer.cleanSelectionQuoteText(overEmoji);
  assert.equal(Array.from(clippedEmoji).length, 300);
  assert.ok(clippedEmoji.endsWith("…"));

  assert.equal(drawer.formatExcerptQuotes("256MB 阈值"), "“256MB 阈值”");
  assert.equal(drawer.formatExcerptQuotes("   "), "");

  // 2. actions.buildSayPayload (100% Collie POST /api/super/say protocol parity)
  const plainPayload = actions.buildSayPayload({
    text: "普通回复",
    topic: "缓存优化",
    clientMsgId: "cid-plain",
  });
  assert.deepEqual(plainPayload, {
    text: "普通回复",
    topic: "缓存优化",
    client_msg_id: "cid-plain",
  });
  assert.equal("re" in plainPayload, false);
  assert.equal("quote_text" in plainPayload, false);

  const quotePayload = actions.buildSayPayload({
    text: "为什么是 256MB 而不是 512MB？",
    re: "e101",
    quoteText: "  缓存淘汰阈值建议设为 256MB，\n\t避免高频抖动。\x00 ",
    topic: "缓存优化",
    clientMsgId: "cid-quote",
  });
  assert.deepEqual(quotePayload, {
    text: "为什么是 256MB 而不是 512MB？",
    re: "e101",
    quote_text: "缓存淘汰阈值建议设为 256MB， 避免高频抖动。",
    topic: "缓存优化",
    client_msg_id: "cid-quote",
  });

  // Coexistence with image attachments (and attachments-only + quote)
  const quoteWithFiles = actions.buildSayPayload({
    text: "看下截图",
    files: [{ path: "/tmp/a.png" }],
    re: "e101",
    quoteText: "高并发查询与缓存失效",
    topic: "示例服务拆分排查",
    clientMsgId: "cid-qfile",
  });
  assert.equal(quoteWithFiles.text, "看下截图\n\n附件：\n/tmp/a.png");
  assert.equal(quoteWithFiles.re, "e101");
  assert.equal(quoteWithFiles.quote_text, "高并发查询与缓存失效");

  const filesOnlyQuote = actions.buildSayPayload({
    text: "",
    files: [{ path: "/tmp/b.png" }],
    re: "e101",
    quoteText: "高并发查询与缓存失效",
    clientMsgId: "cid-fonly",
  });
  assert.equal(filesOnlyQuote.text, "附件：\n/tmp/b.png");
  assert.equal(filesOnlyQuote.re, "e101");
  assert.equal(filesOnlyQuote.quote_text, "高并发查询与缓存失效");

  // Whitespace-only quote_text degrades to re-only; orphan quote_text without re is omitted
  const blankQuote = actions.buildSayPayload({ text: "收到", re: "e101", quoteText: "  \n\t\x00 ", clientMsgId: "cid-blank" });
  assert.equal(blankQuote.re, "e101");
  assert.equal("quote_text" in blankQuote, false);

  const orphanQuote = actions.buildSayPayload({ text: "收到", quoteText: "孤立摘录", clientMsgId: "cid-orphan" });
  assert.equal("re" in orphanQuote, false);
  assert.equal("quote_text" in orphanQuote, false);

  // Empty text + no files must still throw even with re + quoteText (matches Collie Hub 400)
  assert.throws(() => actions.buildSayPayload({ text: "   ", files: [], re: "e101", quoteText: "摘录" }));

  // 3. computeSelectionPopPosition (viewport boundary clamping & top/bottom flip)
  const topPos = drawer.computeSelectionPopPosition({
    rect: { left: 400, top: 260, bottom: 280, width: 120, height: 20 },
    scrollRect: { top: 100, bottom: 600 },
    popW: 104,
    popH: 34,
    viewW: 1280,
    viewH: 800,
  });
  assert.equal(topPos.placement, "top");
  assert.equal(topPos.left, 408);
  assert.equal(topPos.top, 218);

  const flipBottom = drawer.computeSelectionPopPosition({
    rect: { left: 30, top: 108, bottom: 128, width: 40, height: 20 },
    scrollRect: { top: 100, bottom: 600 },
    popW: 104,
    popH: 34,
    viewW: 1280,
    viewH: 800,
  });
  assert.equal(flipBottom.placement, "bottom", "Must flip below selection when top room is insufficient");
  assert.equal(flipBottom.left, 12, "Must clamp left within viewport margin");
  assert.equal(flipBottom.top, 136);

  const rightClamp = drawer.computeSelectionPopPosition({
    rect: { left: 1220, top: 300, bottom: 320, width: 50, height: 20 },
    scrollRect: { top: 100, bottom: 600 },
    popW: 104,
    popH: 34,
    viewW: 1280,
    viewH: 800,
  });
  assert.equal(rightClamp.left, 1280 - 104 - 12, "Must clamp right within viewport margin");

  const outOfScroll = drawer.computeSelectionPopPosition({
    rect: { left: 400, top: 50, bottom: 80, width: 120, height: 30 },
    scrollRect: { top: 100, bottom: 600 },
    popW: 104,
    popH: 34,
    viewW: 1280,
    viewH: 800,
  });
  assert.equal(outOfScroll, null, "Must hide floating button when selection scrolls outside scroll container");

  // 4. resolveSelectionQuoteTarget & end-to-end Topic Popover DOM lifecycle
  const makeNode = (tag) => {
    const cls = new Set();
    const attrs = new Map();
    const listeners = new Map();
    const node = {
      nodeType: 1,
      tagName: String(tag || "div").toUpperCase(),
      className: "",
      dataset: {},
      style: {},
      children: [],
      childNodes: [],
      parentNode: null,
      parentElement: null,
      previousSibling: null,
      lastChild: null,
      textContent: "",
      value: "",
      hidden: false,
      disabled: false,
      title: "",
      scrollTop: 0,
      scrollHeight: 240,
      clientHeight: 240,
      offsetWidth: 104,
      offsetHeight: 34,
      focused: false,
      classList: {
        add: (...xs) => { for (const x of xs) if (x) cls.add(x); node.className = [...cls].join(" "); },
        remove: (...xs) => { for (const x of xs) cls.delete(x); node.className = [...cls].join(" "); },
        toggle: (x, f) => {
          const on = f === undefined ? !cls.has(x) : Boolean(f);
          if (on) cls.add(x); else cls.delete(x);
          node.className = [...cls].join(" ");
          return on;
        },
        contains: (x) => cls.has(x),
      },
      setAttribute: (k, v) => {
        attrs.set(k, String(v));
        if (k === "class") { cls.clear(); String(v).split(/\s+/).filter(Boolean).forEach((c) => cls.add(c)); node.className = [...cls].join(" "); }
      },
      getAttribute: (k) => attrs.get(k) ?? null,
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      dispatchEvent: (ev) => {
        const evt = {
          defaultPrevented: false,
          preventDefault() { this.defaultPrevented = true; },
          stopPropagation() { this._stopped = true; },
          ...ev,
        };
        for (const fn of (listeners.get(evt.type) || [])) fn(evt);
        return evt;
      },
      focus: () => { node.focused = true; },
      syncLinks: () => {
        node.childNodes = node.children;
        for (let i = 0; i < node.children.length; i++) {
          const ch = node.children[i];
          ch.parentNode = node;
          ch.parentElement = node;
          ch.previousSibling = i > 0 ? node.children[i - 1] : null;
        }
        node.lastChild = node.children.length ? node.children[node.children.length - 1] : null;
      },
      append: (...xs) => {
        for (const x of xs) {
          if (x && x._isFrag) {
            for (const fx of x.children) node.children.push(fx);
          } else if (x) {
            node.children.push(x);
          }
        }
        node.syncLinks();
      },
      appendChild: (x) => { node.append(x); return x; },
      replaceChildren: (...xs) => { node.children = []; node.append(...xs); },
      matches: (sel) => {
        const parts = String(sel || "").split(",").map((p) => p.trim()).filter(Boolean);
        return parts.some((part) => {
          const tokens = part.split(/\s+/).filter(Boolean);
          const matchSingle = (el, tok) => {
            if (!el || el.nodeType !== 1) return false;
            const clsList = String(el.className || "").split(/\s+/).filter(Boolean);
            let rest = tok;
            const attrMatch = rest.match(/\[([^\]=]+)\]/g) || [];
            for (const am of attrMatch) {
              const attrName = am.slice(1, -1);
              if (attrName === "data-entry-id" && !el.dataset?.entryId) return false;
              if (attrName === "contenteditable" && !el.isContentEditable) return false;
              rest = rest.replace(am, "");
            }
            const dotParts = rest.split(".");
            const tagPart = dotParts[0];
            if (tagPart && tagPart.toUpperCase() !== el.tagName) return false;
            for (let i = 1; i < dotParts.length; i++) {
              if (dotParts[i] && !clsList.includes(dotParts[i])) return false;
            }
            return true;
          };
          if (!matchSingle(node, tokens[tokens.length - 1])) return false;
          let cur = node.parentElement;
          for (let i = tokens.length - 2; i >= 0; i--) {
            let hit = false;
            while (cur) {
              if (matchSingle(cur, tokens[i])) { hit = true; cur = cur.parentElement; break; }
              cur = cur.parentElement;
            }
            if (!hit) return false;
          }
          return true;
        });
      },
      closest: (sel) => {
        let cur = node;
        while (cur) {
          if (cur.nodeType === 1 && typeof cur.matches === "function" && cur.matches(sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelectorAll: (sel) => {
        const out = [];
        const walk = (cur) => {
          for (const ch of (cur.children || [])) {
            if (ch.nodeType === 1 && typeof ch.matches === "function" && ch.matches(sel)) out.push(ch);
            walk(ch);
          }
        };
        walk(node);
        return out;
      },
      querySelector: (sel) => node.querySelectorAll(sel)[0] || null,
      contains: (target) => {
        if (target === node) return true;
        return (node.children || []).some((c) => c === target || (c && typeof c.contains === "function" && c.contains(target)));
      },
      scrollTo: (arg) => { node.scrollTop = typeof arg === "object" ? Number(arg.top || 0) : Number(arg || 0); },
      getBoundingClientRect: () => ({ left: 100, top: 80, width: 410, height: 500, bottom: 580, right: 510 }),
    };
    const origClassSetter = Object.getOwnPropertyDescriptor(node, "className");
    Object.defineProperty(node, "className", {
      get: () => [...cls].join(" "),
      set: (v) => {
        cls.clear();
        String(v || "").split(/\s+/).filter(Boolean).forEach((c) => cls.add(c));
      },
      enumerable: true,
    });
    void origClassSetter;
    return node;
  };

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRAF = globalThis.requestAnimationFrame;
  const selPopEl = makeNode("div");
  selPopEl.className = "sel-quote-pop";
  const selBtnEl = makeNode("button");
  selBtnEl.className = "sel-quote-btn";
  selPopEl.append(selBtnEl);

  const docListeners = new Map();
  const fakeDoc = {
    documentElement: makeNode("html"),
    body: makeNode("body"),
    activeElement: null,
    createElement: (tag) => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t ?? ""), parentElement: null, parentNode: null }),
    createDocumentFragment: () => {
      const f = {
        _isFrag: true,
        children: [],
        append(...xs) {
          for (const x of xs) {
            if (x && x._isFrag) f.children.push(...x.children);
            else if (x) f.children.push(x);
          }
        },
        appendChild(x) { f.append(x); return x; },
      };
      return f;
    },
    getElementById: (id) => (id === "sel-quote-pop" ? selPopEl : id === "sel-quote-btn" ? selBtnEl : null),
    addEventListener: (ev, fn) => {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
  };
  let mockSelection = null;
  globalThis.document = fakeDoc;
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    getSelection: () => mockSelection,
    matchMedia: () => ({ matches: false }),
  };
  globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };

  try {
    const liveStore = store.createLiveStore({ storage: null });
    liveStore.state.identitySnap = { assistant_name: "Nexus", default_name: "Collie" };
    liveStore.state.stateSnap = { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] };
    liveStore.state.superSnap = {
      router: { alive: true, status: "idle" },
      topics: [
        { topic: "示例服务拆分排查", root_id: "e1", preview: "已量化闭环", latest_at: "2026-12-18T16:00:00+08:00" },
        { topic: "另一话题", root_id: "e9", preview: "别的话题", latest_at: "2026-12-18T15:50:00+08:00" },
      ],
      workers: [],
      entries: [
        { id: "e0", role: "event", topic: "示例服务拆分排查", at: "2026-12-18T15:55:00+08:00", text: "sample-worker-cpu-rca 已停止" },
        { id: "e1", role: "collie", topic: "示例服务拆分排查", at: "2026-12-18T15:56:00+08:00", text: "高并发查询与缓存失效是主要瓶颈。" },
        {
          id: "e2",
          role: "user",
          topic: "示例服务拆分排查",
          at: "2026-12-18T15:58:00+08:00",
          text: "那优先调 EMR 需要改配置吗？",
          re: { entry: "e1", who: "Collie", text: "高并发查询与缓存失效", excerpt: true },
        },
        { id: "e9", role: "collie", topic: "另一话题", at: "2026-12-18T15:50:00+08:00", text: "另一话题内容" },
      ],
    };
    liveStore.recompute("seed");

    const rootEl = makeNode("div");
    rootEl.parentElement = makeNode("div");
    const titleEl = makeNode("h2");
    const subEl = makeNode("div");
    const extraEl = makeNode("span");
    const bodyEl = makeNode("div");
    const footEl = makeNode("div");

    const sayCalls = [];
    let failNextSay = false;
    const d = drawer.createDrawer({
      root: rootEl,
      arrowEl: makeNode("div"),
      titleEl,
      subEl,
      extraEl,
      bodyEl,
      footEl,
      closeBtn: makeNode("button"),
      storage: null,
      store: liveStore,
      actions: {
        fetchTopicView: async () => ({ entries: [] }),
        whistleSay: async (_ev, params) => {
          const payload = actions.buildSayPayload(params);
          if (failNextSay) {
            failNextSay = false;
            throw new Error("模拟网络抖动");
          }
          sayCalls.push({ params, payload });
          return { entry: "e99" };
        },
      },
      toast: () => {},
    });

    d.open("topic", "示例服务拆分排查", { anchor: { x: 400, y: 200 } });
    const feedEl = bodyEl.querySelector(".chat-feed");
    const msgs = feedEl.querySelectorAll(".chat-msg");
    assert.equal(msgs.length, 3);

    // Excerpt quote pill rendered on message e2 (with petName "Nexus" and “...”)
    const reChip = msgs[2].querySelector(".chat-msg-re.is-excerpt");
    assert.ok(reChip, "Message with e.re.excerpt must render .chat-msg-re.is-excerpt");
    assert.equal(reChip.querySelector(".re-who").textContent, "Nexus");
    assert.equal(reChip.querySelector(".re-snip").textContent, "“高并发查询与缓存失效”");

    const eventBody = msgs[0].querySelector(".chat-msg-body");
    const collieBody = msgs[1].querySelector(".chat-msg-body");
    const userBody = msgs[2].querySelector(".chat-msg-body");
    const collieHead = msgs[1].querySelector(".chat-msg-head");

    const makeSel = (text, startContainer, endContainer, startOffset = 0, endOffset = 5, commonAncestor = collieBody) => ({
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: startContainer,
      toString: () => text,
      getRangeAt: () => ({
        startContainer,
        endContainer,
        startOffset,
        endOffset,
        commonAncestorContainer: commonAncestor,
        getBoundingClientRect: () => ({ left: 160, top: 220, bottom: 240, width: 140, height: 20 }),
      }),
      removeAllRanges() { this.isCollapsed = true; this.rangeCount = 0; },
    });

    const penEntries = liveStore.getModel().allPens.find((p) => p.key === "示例服务拆分排查").entries;

    // 4a. Reject single-char selection (< 2 runes)
    assert.equal(
      drawer.resolveSelectionQuoteTarget({
        selection: makeSel("混", collieBody, collieBody),
        activeElement: null,
        feedEl,
        entries: penEntries,
        petName: "Nexus",
        topicTitle: "示例服务拆分排查",
        isOpen: true,
      }),
      null,
      "Single character selection must be ignored"
    );

    // 4b. Reject event message ("动态", role="event") matching Hub sayQuoteLocked
    assert.equal(
      drawer.resolveSelectionQuoteTarget({
        selection: makeSel("sample-worker-cpu-rca 已停止", eventBody, eventBody),
        activeElement: null,
        feedEl,
        entries: penEntries,
        petName: "Nexus",
        topicTitle: "示例服务拆分排查",
        isOpen: true,
      }),
      null,
      "Event entries (动态) must not be quotable"
    );

    // 4c. Reject excluded chrome (.chat-msg-head, .chat-msg-re)
    assert.equal(
      drawer.resolveSelectionQuoteTarget({
        selection: makeSel("Nexus 3m前", collieHead, collieHead),
        activeElement: null,
        feedEl,
        entries: penEntries,
        petName: "Nexus",
        topicTitle: "示例服务拆分排查",
        isOpen: true,
      }),
      null,
      "Selection inside .chat-msg-head must be rejected"
    );
    assert.equal(
      drawer.resolveSelectionQuoteTarget({
        selection: makeSel("高并发查询与缓存失效", reChip, reChip),
        activeElement: null,
        feedEl,
        entries: penEntries,
        petName: "Nexus",
        topicTitle: "示例服务拆分排查",
        isOpen: true,
      }),
      null,
      "Selection inside .chat-msg-re must be rejected"
    );

    // 4d. Reject cross-message selection
    assert.equal(
      drawer.resolveSelectionQuoteTarget({
        selection: makeSel("跨两条消息的内容", collieBody, userBody, 0, 5, feedEl),
        activeElement: null,
        feedEl,
        entries: penEntries,
        petName: "Nexus",
        topicTitle: "示例服务拆分排查",
        isOpen: true,
      }),
      null,
      "Cross-message selection must be rejected"
    );

    // 4e. Reject while activeElement is textarea with selection, or during drag-resize / lightbox
    assert.equal(
      drawer.resolveSelectionQuoteTarget({
        selection: makeSel("高并发查询", collieBody, collieBody),
        activeElement: { tagName: "TEXTAREA", selectionStart: 0, selectionEnd: 3 },
        feedEl,
        entries: penEntries,
        petName: "Nexus",
        topicTitle: "示例服务拆分排查",
        isOpen: true,
      }),
      null
    );
    assert.equal(
      drawer.resolveSelectionQuoteTarget({
        selection: makeSel("高并发查询", collieBody, collieBody),
        activeElement: null,
        feedEl,
        entries: penEntries,
        petName: "Nexus",
        topicTitle: "示例服务拆分排查",
        isOpen: true,
        isResizing: true,
      }),
      null
    );

    // 4f. Valid selection inside Collie message -> resolves cleanly with petName "Nexus"
    const colTarget = drawer.resolveSelectionQuoteTarget({
      selection: makeSel("高并发查询与缓存失效", collieBody, collieBody),
      activeElement: null,
      feedEl,
      entries: penEntries,
      petName: "Nexus",
      topicTitle: "示例服务拆分排查",
      isOpen: true,
    });
    assert.ok(colTarget);
    assert.equal(colTarget.entryId, "e1");
    assert.equal(colTarget.who, "Nexus");
    assert.equal(colTarget.excerpt, "高并发查询与缓存失效");
    assert.equal(colTarget.topic, "示例服务拆分排查");

    // 4g. Valid selection inside User message -> resolves with who "你"
    const usrTarget = drawer.resolveSelectionQuoteTarget({
      selection: makeSel("优先调 EMR", userBody, userBody),
      activeElement: null,
      feedEl,
      entries: penEntries,
      petName: "Nexus",
      topicTitle: "示例服务拆分排查",
      isOpen: true,
    });
    assert.ok(usrTarget);
    assert.equal(usrTarget.entryId, "e2");
    assert.equal(usrTarget.who, "你");

    // 4h. Triple-click endOffset === 0 boundary resolves cleanly to previous sibling inside .chat-msg-body
    const p1 = makeNode("p");
    const t1 = fakeDoc.createTextNode("段落一内容");
    p1.append(t1);
    const p2 = makeNode("p");
    const t2 = fakeDoc.createTextNode("段落二内容");
    p2.append(t2);
    collieBody.replaceChildren(p1, p2);
    const tripleSel = makeSel("段落一内容", t1, t2, 0, 0, collieBody);
    const tripleTarget = drawer.resolveSelectionQuoteTarget({
      selection: tripleSel,
      activeElement: null,
      feedEl,
      entries: penEntries,
      petName: "Nexus",
      topicTitle: "示例服务拆分排查",
      isOpen: true,
    });
    assert.ok(tripleTarget && tripleTarget.entryId === "e1", "Triple-click endOffset=0 boundary must resolve inside message body");

    // 4i. Floating button appears on mouseup -> click binds .re-draft & focuses replyInput
    mockSelection = makeSel("高并发查询与缓存失效", t1, t1, 0, 5, collieBody);
    for (const fn of (docListeners.get("mouseup") || [])) fn({ target: collieBody });
    assert.equal(selPopEl.classList.contains("is-open"), true, "Floating 引用回复 button must open after valid selection");
    assert.equal(d.hasOpenSelectionQuote(), true);

    selBtnEl.dispatchEvent({ type: "click" });
    assert.equal(selPopEl.classList.contains("is-open"), false, "Clicking 引用回复 must close floating capsule");
    const reDraftEl = footEl.querySelector(".re-draft");
    const replyInput = footEl.querySelector(".reply-textarea");
    const replyForm = footEl.querySelector(".reply-composer");
    assert.equal(reDraftEl.hidden, false, ".re-draft must be visible after quoting");
    assert.equal(reDraftEl.classList.contains("is-excerpt"), true);
    assert.equal(reDraftEl.querySelector(".re-who").textContent, "Nexus");
    assert.equal(reDraftEl.querySelector(".re-t").textContent, "“高并发查询与缓存失效”");
    assert.equal(replyInput.focused, true, "Quoting must focus composer input");
    assert.deepEqual(d.getReplyQuote(), {
      entry: "e1",
      role: "collie",
      who: "Nexus",
      text: "高并发查询与缓存失效",
      excerpt: true,
      topic: "示例服务拆分排查",
      mode: "quote",
    });

    // 4j. Clicking × clears quote while preserving typed draft
    replyInput.value = "已经打了一半字";
    reDraftEl.querySelector(".re-cancel").dispatchEvent({ type: "click" });
    assert.equal(d.getReplyQuote(), null);
    assert.equal(reDraftEl.hidden, true);
    assert.equal(replyInput.value, "已经打了一半字", "Canceling quote must preserve typed draft");

    // 4k. Escape inside replyInput clears active quote without losing draft
    d.setReplyQuote(usrTarget, { focus: false });
    assert.equal(d.getReplyQuote()?.entry, "e2");
    assert.equal(reDraftEl.querySelector(".re-who").textContent, "你");
    const escEvt = replyInput.dispatchEvent({ type: "keydown", key: "Escape", isComposing: false, keyCode: 27 });
    assert.equal(escEvt.defaultPrevented, true);
    assert.equal(d.getReplyQuote(), null, "Escape in composer must clear active quote");
    assert.equal(replyInput.value, "已经打了一半字");

    // 4l. Failed send preserves active quote (rollback safety); successful send posts exact re + quote_text & clears quote!
    d.setReplyQuote(colTarget, { focus: false });
    replyInput.value = "这个争抢怎么治理？";
    failNextSay = true;
    replyForm.querySelector(".reply-send-btn").dispatchEvent({ type: "click", isTrusted: true });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(d.getReplyQuote()?.entry, "e1", "Failed send must preserve active quote for retry");
    assert.equal(reDraftEl.hidden, false);

    replyForm.querySelector(".reply-send-btn").dispatchEvent({ type: "click", isTrusted: true });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(sayCalls.length, 1);
    assert.equal(sayCalls[0].payload.text, "这个争抢怎么治理？");
    assert.equal(sayCalls[0].payload.re, "e1");
    assert.equal(sayCalls[0].payload.quote_text, "高并发查询与缓存失效");
    assert.equal(sayCalls[0].payload.topic, "示例服务拆分排查");
    assert.equal(d.getReplyQuote(), null, "Successful send must auto-clear active quote");
    assert.equal(reDraftEl.hidden, true);
    assert.equal(replyInput.value, "");

    // 4m. Switching topic & closing popover auto-clear active quote and floating capsule
    d.setReplyQuote(colTarget, { focus: false });
    assert.equal(d.getReplyQuote()?.entry, "e1");
    d.open("topic", "另一话题", { anchor: { x: 400, y: 200 } });
    assert.equal(d.getReplyQuote(), null, "Switching topic must auto-clear active quote");

    d.setReplyQuote({ entryId: "e9", role: "collie", excerpt: "另一话题内容", topic: "另一话题" }, { focus: false });
    assert.equal(d.getReplyQuote()?.entry, "e9");
    d.close();
    assert.equal(d.getReplyQuote(), null, "Closing popover must auto-clear active quote");
    assert.equal(d.hasOpenSelectionQuote(), false);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.requestAnimationFrame = prevRAF;
  }

  // 5. Security, CSP & CSS guardrails
  assert.ok(htmlSrc.includes('id="sel-quote-pop"') && htmlSrc.includes('id="sel-quote-btn"') && htmlSrc.includes("引用回复"));
  assert.equal(/\sstyle=/.test(htmlSrc), false, "index.html must remain free of inline styles (strict CSP)");
  assert.equal(/\.\s*innerHTML\b/.test(drawerSrc), false, "drawer.js must never use .innerHTML");
  assert.equal(/\.\s*innerHTML\b/.test(actionsSrc), false, "actions.js must never use .innerHTML");
  assert.equal(/\.\s*innerHTML\b/.test(appSrc), false, "app.js must never use .innerHTML");
  assert.ok(cssSrc.includes(".chat-msg-body {\n  user-select: text;"), "Message body must override .stage-wrap user-select: none");
  assert.ok(cssSrc.includes(".popover.resizing,\n.popover.resizing *"), "Drag-resize must lock user-select: none so handles never select text");
  assert.ok(cssSrc.includes(".sel-quote-pop") && cssSrc.includes(".sel-quote-btn") && cssSrc.includes(".re-draft"));
});

test("R22: Visitor peer dogs — parsing, online/offline, 0-peer empty state, zero-overlap layout, manual DM send & XSS guards", async () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const Store = store;
  const Layout = layout;
  const Actions = actions;
  const Drawer = drawer;
  const nowMs = Date.parse("2026-12-18T10:00:00Z");

  // 1. Peer online detection matches Collie internal/collie/peer.go Summary() verbatim
  assert.equal(
    Store.isPeerOnline({ status: "active", link_mode: "push", last_ok_at: "2026-12-18T09:52:00Z" }, true, nowMs),
    true,
    "push peer with last_ok_at within 15m must be online"
  );
  assert.equal(
    Store.isPeerOnline({ status: "active", link_mode: "push", last_ok_at: "2026-12-18T09:40:00Z" }, true, nowMs),
    false,
    "push peer with last_ok_at older than 15m must be offline"
  );
  assert.equal(
    Store.isPeerOnline({ status: "active", link_mode: "pull_server", pull_online: true }, true, nowMs),
    true,
    "pull_server peer with pull_online=true must be online"
  );
  assert.equal(
    Store.isPeerOnline({ status: "active", link_mode: "pull_client", pull_online: false }, true, nowMs),
    false,
    "pull_client peer with pull_online=false must be offline"
  );
  assert.equal(
    Store.isPeerOnline({ status: "paused", link_mode: "push", last_ok_at: "2026-12-18T09:59:00Z" }, true, nowMs),
    false,
    "paused peer must not be online"
  );
  assert.equal(
    Store.isPeerOnline({ status: "active", link_mode: "push", last_ok_at: "2026-12-18T09:59:00Z" }, false, nowMs),
    false,
    "when global peers inbox is disabled, peers must be offline"
  );

  // 2. Peer normalization: paired peers only, unread greeting bubble, strict isolation from main pasture counts
  const peersSnap = {
    enabled: true,
    hub_name: "本机边牧",
    summary: { total: 5, active: 2, online: 1, paused: 1, pending_incoming: 1, revoked: 1, enabled: true },
    peers: [
      {
        id: "alice",
        hub_id: "hub_alice",
        name: "Alice 的小柴",
        note: "前端搭子",
        mode: "advise",
        status: "active",
        link_mode: "push",
        today_count: 2,
        last_ok_at: "2026-12-18T09:55:00Z",
        last_active_at: "2026-12-18T09:56:00Z",
      },
      {
        id: "bob",
        hub_id: "hub_bob",
        name: "Bob 的二哈",
        mode: "notify",
        status: "active",
        link_mode: "push",
        today_count: 0,
        last_ok_at: "2026-12-18T08:00:00Z",
      },
      {
        id: "carol",
        hub_id: "hub_carol",
        name: "Carol（已暂停）",
        mode: "propose",
        status: "paused",
        link_mode: "pull_server",
        pull_online: true,
      },
      {
        id: "stranger_pending",
        hub_id: "hub_pending",
        name: "待审批陌生人",
        status: "pending_incoming",
      },
      {
        id: "old_revoked",
        hub_id: "hub_revoked",
        name: "已解除好友",
        status: "revoked_by_peer",
      },
    ],
  };

  const modelWithPeers = Store.computePastureModel({
    superSnap: {
      workers: [{ name: "w1", label: "任务羊", kind: "claude", status: "working", topic: "主草原话题" }],
      entries: [],
      pending: [],
    },
    stateSnap: { agents: [] },
    peersSnap,
    peerLastRead: { alice: Date.parse("2026-12-18T09:50:00Z") },
    peerLatestMessages: {
      alice: {
        msg_id: "m1",
        direction: "in",
        kind: "fyi",
        body: "汪！今天草原天气真好呀",
        created_at: "2026-12-18T09:56:00Z",
      },
    },
    nowMs,
  });

  assert.equal(modelWithPeers.peers.length, 3, "Only active/paused paired peers appear (pending/revoked excluded)");
  assert.equal(modelWithPeers.peers[0].id, "alice", "Online peer sorts first");
  assert.equal(modelWithPeers.peers[0].online, true);
  assert.equal(modelWithPeers.peers[0].hasUnread, true);
  assert.equal(modelWithPeers.peers[0].greetingText, "汪！今天草原天气真好呀");
  assert.equal(modelWithPeers.peers[1].online, false);
  assert.equal(modelWithPeers.peers[2].online, false);
  // Strict count isolation
  assert.equal(modelWithPeers.counts.working, 1, "Peers must never pollute working count");
  assert.equal(modelWithPeers.counts.live, 1, "Peers must never pollute live agent count");
  assert.equal(modelWithPeers.counts.meadowTopics, 1, "Peers must never pollute meadow topic count");
  assert.equal(modelWithPeers.counts.barn, 0, "Peers must never pollute barn count");

  // 3. Zero-peer empty state keeps pasture completely clean
  const modelNoPeers = Store.computePastureModel({
    superSnap: { workers: [], entries: [], pending: [] },
    stateSnap: { agents: [] },
    peersSnap: { enabled: true, peers: [] },
    nowMs,
  });
  assert.deepEqual(modelNoPeers.peers, []);
  const emptyLayout = Layout.computeLayout(modelNoPeers, "topic", { hostCoat: "border-collie" });
  assert.deepEqual(emptyLayout.peerNodes, [], "0 peers must produce 0 visitor peerNodes");

  // 4. Spatial layout: online in visitor meadow, offline at fence strip, zero overlap with sheep/camps/mailbox/peers
  const busyModel = Store.computePastureModel({
    superSnap: {
      workers: [
        { name: "w1", label: "羊1", kind: "claude", status: "working", topic: "话题A", machine: "" },
        { name: "w2", label: "羊2", kind: "codex", status: "working", topic: "话题B", machine: "remote-1" },
        { name: "w3", label: "羊3", kind: "agy", status: "idle", topic: "话题C", machine: "" },
      ],
      machines: [
        { id: "", name: "本机", local: true, online: true },
        { id: "remote-1", name: "远端机", local: false, online: true },
      ],
      entries: [],
      pending: [],
    },
    stateSnap: { agents: [] },
    peersSnap,
    nowMs,
  });

  for (const mode of ["topic", "machine"]) {
    const lay = Layout.computeLayout(busyModel, mode, { hostCoat: "border-collie" });
    assert.equal(lay.peerNodes.length, 3);
    const aliceNode = lay.peerNodes.find((n) => n.id === "alice");
    const bobNode = lay.peerNodes.find((n) => n.id === "bob");
    assert.ok(aliceNode && aliceNode.online && aliceNode.roamRx > 0, "Online peer should roam in visitor zone");
    assert.ok(bobNode && !bobNode.online && bobNode.roamRx === 0, "Offline peer should rest quietly with 0 roam radius");
    assert.notEqual(aliceNode.coatId, "border-collie", "Visitor peer coat prefers distinct coat from host Collie");

    for (const pn of lay.peerNodes) {
      const distMb = Math.hypot(pn.x - lay.mailbox.footX, pn.y - lay.mailbox.footY);
      assert.ok(distMb >= 120, `Peer ${pn.id} in ${mode} mode must clear mailbox (dist=${distMb.toFixed(1)})`);
      for (const sn of lay.sheepNodes) {
        const distSheep = Math.hypot(pn.x - sn.x, pn.y - sn.y);
        assert.ok(distSheep >= 80, `Peer ${pn.id} in ${mode} mode must not overlap sheep ${sn.key} (dist=${distSheep.toFixed(1)})`);
      }
    }
    for (let i = 0; i < lay.peerNodes.length; i++) {
      for (let j = i + 1; j < lay.peerNodes.length; j++) {
        const a = lay.peerNodes[i];
        const b = lay.peerNodes[j];
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        assert.ok(dist >= 34, `Peers ${a.id} and ${b.id} must not stack (dist=${dist.toFixed(1)})`);
      }
    }
  }

  // 5. Manual DM sending: strict isTrusted guard, body validation, native /api/super/say approval flow
  const prevFetch = globalThis.fetch;
  const fetchCalls = [];
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, init });
    return {
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      json: async () => ({ entry: { id: "e_peer_99" }, trigger: { id: "t_peer_99" } }),
    };
  };
  try {
    await assert.rejects(
      () => Actions.sendPeerMessage({ isTrusted: false }, "alice", "hello"),
      /仅接受页面真实点击/,
      "Untrusted event must be rejected"
    );
    await assert.rejects(
      () => Actions.sendPeerMessage({ isTrusted: true }, "alice", "   "),
      /请输入私信内容/,
      "Empty body must be rejected"
    );
    await assert.rejects(
      () => Actions.sendPeerMessage({ isTrusted: true }, "alice", "x".repeat(16001)),
      /16 KB/,
      "Oversized body must be rejected"
    );
    assert.equal(fetchCalls.length, 0, "Rejected calls must never hit network");

    const res = await Actions.sendPeerMessage(
      { isTrusted: true },
      "alice",
      "中午一起吃狗粮吗？",
      { peerName: "小柴", clientMsgId: "pasture_peer_dm_test1" }
    );
    assert.equal(res.mode, "collie_approval");
    assert.equal(res.peer_id, "alice");
    assert.equal(res.entry.id, "e_peer_99");
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, "../../api/super/say");
    assert.equal(fetchCalls[0].init.method, "POST");
    assert.equal(fetchCalls[0].init.credentials, "same-origin");
    const sentBody = JSON.parse(fetchCalls[0].init.body);
    assert.deepEqual(sentBody, {
      text: "给「小柴」（peer_id: alice）发消息：中午一起吃狗粮吗？",
      client_msg_id: "pasture_peer_dm_test1",
    });

    const resPlain = await Actions.sendPeerMessage({ isTrusted: true }, "alice", "汪！");
    assert.equal(resPlain.mode, "collie_approval");
    assert.equal(fetchCalls.length, 2);
    assert.equal(fetchCalls[1].url, "../../api/super/say");
    const sentPlain = JSON.parse(fetchCalls[1].init.body);
    assert.equal(sentPlain.text, "给「alice」发消息：汪！");
    assert.match(sentPlain.client_msg_id, /^pasture_peer_dm_/);
    assert.equal(fetchCalls.some((c) => c.url.includes("/peers/") && c.url.endsWith("/send")), false);
  } finally {
    globalThis.fetch = prevFetch;
  }

  // 6. Drawer peer DM modal XSS & safe Markdown rendering + manual-only send verification
  const makeNode = (tag) => {
    const listeners = new Map();
    const attrs = new Map();
    const classes = new Set();
    const node = {
      tagName: String(tag || "div").toUpperCase(),
      children: [],
      textContent: "",
      value: "",
      placeholder: "",
      disabled: false,
      rows: 2,
      dataset: {},
      style: {},
      className: "",
      classList: {
        add: (...cs) => cs.forEach((c) => { if (c) classes.add(c); }),
        remove: (...cs) => cs.forEach((c) => classes.delete(c)),
        toggle: (c, f) => (f ? classes.add(c) : classes.delete(c)),
        contains: (c) => classes.has(c),
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      removeAttribute(k) { attrs.delete(k); },
      append(...xs) {
        for (const x of xs) {
          if (x === null || x === undefined) continue;
          if (typeof x === "string") {
            node.children.push({ tagName: "#TEXT", textContent: x, children: [] });
          } else {
            node.children.push(x);
          }
        }
      },
      appendChild(x) { node.append(x); return x; },
      replaceChildren(...xs) { node.children = []; node.append(...xs); },
      addEventListener(t, fn) {
        if (!listeners.has(t)) listeners.set(t, []);
        listeners.get(t).push(fn);
      },
      dispatchEvent(ev) {
        const e = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...ev };
        for (const fn of listeners.get(ev.type) || []) fn(e);
        return e;
      },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 420, height: 500, right: 420, bottom: 500 }),
      scrollTo() {},
    };
    return node;
  };
  const walkText = (n) => {
    if (!n) return "";
    let s = n.textContent || "";
    for (const c of n.children || []) s += walkText(c);
    return s;
  };
  const walkAll = (n, out = []) => {
    if (!n) return out;
    out.push(n);
    for (const c of n.children || []) walkAll(c, out);
    return out;
  };

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = {
    createElement: (t) => makeNode(t),
    createElementNS: (_ns, t) => makeNode(t),
    createTextNode: (t) => ({ tagName: "#TEXT", textContent: String(t ?? ""), children: [] }),
    createDocumentFragment: () => makeNode("#FRAGMENT"),
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.window = { innerWidth: 1280, innerHeight: 800, addEventListener() {} };

  const xssName = "<script>alert('name')</script>小柴";
  const xssBody = "你好 <img src=x onerror=alert(1)> 以及 [点我](javascript:alert(2)) 和 **安全加粗**";
  let markedReadPeer = "";
  const mockStore = {
    getModel: () => ({
      ...modelWithPeers,
      peers: [{ ...modelWithPeers.peers[0], name: xssName }],
    }),
    markPeerRead: (pid) => { markedReadPeer = pid; },
    recordPeerLatestMessage: () => {},
    setOpenTopicKey: () => {},
  };
  const dmSent = [];
  const mockActions = {
    fetchPeerMessages: async () => ({
      peer: { id: "alice", name: xssName, status: "active" },
      total: 1,
      has_more: false,
      messages: [
        { msg_id: "m_xss", direction: "in", kind: "fyi", body: xssBody, created_at: "2026-12-18T09:56:00Z" },
      ],
    }),
    sendPeerMessage: async (ev, pid, text) => {
      if (!ev || ev.isTrusted !== true) throw new Error("untrusted");
      dmSent.push({ pid, text });
      return { msg_id: "m_out_1", status: "delivered", created_at: "2026-12-18T10:02:00Z" };
    },
  };

  try {
    const root = makeNode("div");
    const titleEl = makeNode("h2");
    const subEl = makeNode("div");
    const extraEl = makeNode("span");
    const bodyEl = makeNode("div");
    const footEl = makeNode("div");
    const d = Drawer.createDrawer({
      root,
      arrowEl: makeNode("div"),
      titleEl,
      subEl,
      extraEl,
      bodyEl,
      footEl,
      store: mockStore,
      actions: mockActions,
      toast: () => {},
    });

    assert.equal(Drawer.isWidenableViewType("peer"), true, "Peer DM popover must support widening");
    d.open("peer", "alice", { anchor: { x: 320, y: 500 } });
    assert.equal(markedReadPeer, "alice", "Opening peer DM must mark peer read");
    await new Promise((r) => setTimeout(r, 15));

    const allBodyNodes = walkAll(bodyEl);
    assert.equal(allBodyNodes.some((n) => n.tagName === "SCRIPT" || n.tagName === "IMG"), false, "XSS tags must never become DOM elements");
    const mdNode = allBodyNodes.find((n) => n.className === "md-body");
    assert.ok(mdNode, "Peer DM message must render via safe Markdown container");
    const renderedHtml = String(mdNode.innerHTML || "");
    assert.ok(renderedHtml.includes("<strong>安全加粗</strong>"), "Safe Markdown bold must render cleanly");
    assert.ok(renderedHtml.includes("&lt;img"), "Raw HTML tags must be entity-escaped");
    assert.equal(/<script\b|<img\b|href\s*=\s*["']?\s*javascript:/i.test(renderedHtml), false, "XSS tags and javascript: links must be neutralized");
    assert.ok(walkText(titleEl).includes(xssName), "Peer name must render literally via textContent");

    // Manual send only: untrusted click is ignored, trusted click sends once
    const ta = walkAll(footEl).find((n) => n.tagName === "TEXTAREA");
    const sendBtn = walkAll(footEl).find((n) => n.tagName === "BUTTON");
    assert.ok(ta && sendBtn, "DM composer textarea and send button must exist");
    ta.value = "手动问候一声！";
    ta.dispatchEvent({ type: "input" });
    sendBtn.dispatchEvent({ type: "click", isTrusted: false });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(dmSent.length, 0, "Untrusted click must never send peer DM");

    sendBtn.dispatchEvent({ type: "click", isTrusted: true });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(dmSent.length, 1, "Trusted click must send peer DM once");
    assert.deepEqual(dmSent[0], { pid: "alice", text: "手动问候一声！" });
    d.close();
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }

  // 7. Zero innerHTML guard across all modified JS files
  for (const rel of ["static/actions.js", "static/store.js", "static/layout.js", "static/renderer.js", "static/drawer.js", "static/app.js"]) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.equal(/\.\s*innerHTML\b/.test(src), false, `${rel} must never use .innerHTML`);
  }
});

test("R23: Full historical topics in 羊圈 default list — /api/super/topics merge, dedup, zero meadow pollution, time-range filter, pagination & cold hydration", async () => {
  const nowMs = Date.parse("2026-12-18T18:00:00+08:00");
  const isoAgo = (ms) => new Date(nowMs - ms).toISOString();
  const HOUR = 3600 * 1000;
  const DAY = 24 * HOUR;

  // 1. normalizeAllHistoryTopics filters blanks/__free__, deduplicates, and sorts descending
  const norm = store.normalizeAllHistoryTopics({
    topics: [
      { topic: "", entries: 447, workers: 0, timers: 0, pinned: false, last_at: isoAgo(1000) },
      { topic: "   ", entries: 10, last_at: isoAgo(2000) },
      { topic: "__free__", entries: 5, last_at: isoAgo(3000) },
      { topic: "示例历史归档Alpha", entries: 22, workers: 3, timers: 0, pinned: false, last_at: isoAgo(26 * HOUR) },
      { topic: "示例历史归档Alpha", entries: 20, workers: 2, timers: 0, pinned: false, last_at: isoAgo(48 * HOUR) },
      { topic: "古老归档话题", entries: 4, workers: 0, timers: 0, pinned: true, last_at: isoAgo(45 * DAY) },
    ],
  });
  assert.equal(norm.length, 2, "Must ignore blank/__free__ and deduplicate identical topics");
  assert.equal(norm[0].title, "示例历史归档Alpha");
  assert.equal(norm[0].entryCount, 22);
  assert.equal(norm[0].isArchive, true);
  assert.equal(norm[0].stateLabel, "历史归档");
  assert.equal(norm[1].title, "古老归档话题");
  assert.equal(norm[1].pinned, true);

  // 2. computePastureModel merges /api/super + 65 cold historical topics without polluting meadowTopics / allPens
  const coldList = [];
  for (let i = 1; i <= 65; i++) {
    coldList.push({
      topic: i === 12 ? "示例历史归档Alpha" : `历史冷话题-${String(i).padStart(2, "0")}`,
      entries: 5 + i,
      workers: i % 3,
      timers: 0,
      pinned: false,
      last_at: i <= 10 ? isoAgo(12 * HOUR + i * 60000) : (i <= 25 ? isoAgo(3 * DAY + i * 60000) : (i <= 45 ? isoAgo(15 * DAY + i * 60000) : isoAgo(40 * DAY + i * 60000))),
    });
  }
  const allTopicsSnap = {
    topics: [
      { topic: "主草原活跃话题", entries: 99, workers: 4, timers: 0, pinned: false, last_at: isoAgo(5 * 60000) },
      { topic: "近期羊圈话题", entries: 42, workers: 1, timers: 0, pinned: true, last_at: isoAgo(10 * HOUR) },
      ...coldList,
    ],
  };

  const superSnap = {
    router: { alive: true, status: "idle" },
    pinned_topics: ["近期羊圈话题"],
    topics: [
      { topic: "主草原活跃话题", root_id: "e100", preview: "正在执行", latest_at: isoAgo(5 * 60000) },
      { topic: "近期羊圈话题", root_id: "e90", preview: "近期已停工", latest_at: isoAgo(10 * HOUR), pinned: true },
    ],
    workers: [
      { name: "w-live", status: "working", kind: "claude", topic: "主草原活跃话题" },
    ],
    entries: [
      { id: "e90", role: "collie", topic: "近期羊圈话题", at: isoAgo(10 * HOUR), text: "近期羊圈完整汇报" },
    ],
  };

  const m = store.computePastureModel({
    superSnap,
    stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
    allTopicsSnap,
    nowMs,
  });

  assert.equal(m.meadowTopics.length, 1, "Cold historical topics must NEVER pollute main meadow sheep count");
  assert.equal(m.allPens.length, 2, "allPens must stay strictly scoped to /api/super live/recent topics");
  assert.equal(m.barnTopics.length, 66, "Barn must include 1 recent barn topic + 65 cold historical topics (deduped against meadow)");
  assert.equal(m.counts.barn, 66);
  assert.equal(m.counts.barnRecentTopics, 1);
  assert.equal(m.counts.barnArchiveTopics, 65);
  assert.equal(m.counts.allTopicsTotal, 67);

  // Recent barn topic retains live metadata (pinned, preview, !isArchive) AND gets enriched entryCount
  const recentRow = m.barnTopics.find((t) => t.key === "近期羊圈话题");
  assert.ok(recentRow);
  assert.equal(Boolean(recentRow.isArchive), false, "Recent /api/super topic must not be overwritten as cold archive");
  assert.equal(recentRow.pinned, true);
  assert.equal(recentRow.preview, "近期已停工");
  assert.equal(recentRow.entryCount, 42);
  assert.equal(m.barnTopics[0].key, "近期羊圈话题", "Pinned recent topic should lead barn list");

  // Cold topic '示例历史归档Alpha' is present in default barn list with archive badge
  const alphaTopic = m.barnTopics.find((t) => t.key === "示例历史归档Alpha");
  assert.ok(alphaTopic, "Cold topic 示例历史归档Alpha must appear in default barn list");
  assert.equal(alphaTopic.isArchive, true);
  assert.equal(alphaTopic.stateLabel, "历史归档");
  assert.equal(alphaTopic.entryCount, 17);

  // Reverse-chronological order among non-pinned barn topics
  const nonPinned = m.barnTopics.filter((t) => !t.pinned);
  for (let i = 1; i < nonPinned.length; i++) {
    assert.ok(nonPinned[i - 1].latestMsgMs >= nonPinned[i].latestMsgMs, "Cold topics must be sorted by last_at descending");
  }

  // 3. Time-range filter covers all / 24h / 7d / 30d / older cleanly
  assert.equal(store.filterBarnTopicsByRange(m.barnTopics, "all", nowMs).length, 66);
  assert.equal(store.filterBarnTopicsByRange(m.barnTopics, "24h", nowMs).length, 11); // 1 recent (10h) + 10 cold (12h+)
  assert.equal(store.filterBarnTopicsByRange(m.barnTopics, "7d", nowMs).length, 26);  // 11 + 15 cold (3d+)
  assert.equal(store.filterBarnTopicsByRange(m.barnTopics, "30d", nowMs).length, 46); // 26 + 20 cold (15d+)
  assert.equal(store.filterBarnTopicsByRange(m.barnTopics, "older", nowMs).length, 20); // 20 cold (40d+)

  // 4. aggregateSearchHistoryTopics with excludeKeys avoids title duplicates while keeping body-only hits in cold topics
  const searchPayload = {
    query: "Alpha",
    results: [
      { id: "e5461", kind: "entry", topic: "示例历史归档Alpha", role: "user", at: isoAgo(26 * HOUR), snippet: "标题已命中", score: 10 },
      { id: "e5001", kind: "entry", topic: "历史冷话题-50", role: "collie", at: isoAgo(40 * DAY), snippet: "正文里提到了 Alpha 归档", score: 8 },
    ],
  };
  const bodyOnly = store.aggregateSearchHistoryTopics(searchPayload, m, "Alpha", {
    maxItems: 20,
    excludeKeys: new Set(["示例历史归档Alpha"]),
  });
  assert.equal(bodyOnly.length, 1, "Title-matched cold topic must be deduped via excludeKeys while body-only hit remains");
  assert.equal(bodyOnly[0].key, "历史冷话题-50");

  // 5. Barn drawer DOM test: default full list, pagination (>50), time-range pills, XSS safety & click-to-hydrate
  const makeNode = (tag) => {
    const cls = new Set();
    const attrs = new Map();
    const listeners = new Map();
    let _className = "";
    const node = {
      nodeType: 1,
      tagName: String(tag || "div").toUpperCase(),
      get className() { return _className; },
      set className(v) {
        _className = String(v || "");
        cls.clear();
        for (const c of _className.split(/\s+/)) if (c) cls.add(c);
      },
      dataset: {},
      style: {},
      children: [],
      parentNode: null,
      parentElement: null,
      textContent: "",
      value: "",
      title: "",
      isConnected: true,
      classList: {
        add: (...xs) => { for (const x of xs) if (x) cls.add(x); _className = [...cls].join(" "); },
        remove: (...xs) => { for (const x of xs) cls.delete(x); _className = [...cls].join(" "); },
        toggle: (x, f) => {
          const on = f === undefined ? !cls.has(x) : Boolean(f);
          if (on) cls.add(x); else cls.delete(x);
          _className = [...cls].join(" ");
          return on;
        },
        contains: (x) => cls.has(x),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      addEventListener: (t, fn) => {
        if (!listeners.has(t)) listeners.set(t, []);
        listeners.get(t).push(fn);
      },
      dispatchEvent: (ev) => {
        const evt = { preventDefault() {}, stopPropagation() {}, ...ev };
        for (const fn of (listeners.get(evt.type) || [])) fn(evt);
        return evt;
      },
      append: (...xs) => {
        for (const x of xs) {
          if (x && x._isFrag) node.children.push(...x.children);
          else if (x) { x.parentNode = node; x.parentElement = node; node.children.push(x); }
        }
      },
      appendChild: (x) => { node.append(x); return x; },
      replaceChildren: (...xs) => { node.children = []; node.append(...xs); },
      remove: () => {
        if (node.parentNode) {
          const idx = node.parentNode.children.indexOf(node);
          if (idx >= 0) node.parentNode.children.splice(idx, 1);
          node.parentNode = null;
        }
      },
      querySelector: (sel) => {
        const c = sel.startsWith(".") ? sel.slice(1) : "";
        const walk = (n) => {
          for (const ch of (n.children || [])) {
            if (c && String(ch.className || "").split(/\s+/).includes(c)) return ch;
            const hit = walk(ch);
            if (hit) return hit;
          }
          return null;
        };
        return walk(node);
      },
      querySelectorAll: (sel) => {
        const out = [];
        const c = sel.startsWith(".") ? sel.slice(1) : "";
        const walk = (n) => {
          for (const ch of (n.children || [])) {
            if (c && String(ch.className || "").split(/\s+/).includes(c)) out.push(ch);
            walk(ch);
          }
        };
        walk(node);
        return out;
      },
      contains: (t) => t === node || node.children.some((c) => c && typeof c.contains === "function" && c.contains(t)),
      scrollTo: () => {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 800 }),
    };
    return node;
  };
  const collectText = (n) => {
    if (!n) return "";
    if (typeof n === "string") return n;
    return [n.textContent || "", n.innerHTML || "", ...(n.children || []).map(collectText)].join(" ");
  };

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRAF = globalThis.requestAnimationFrame;
  globalThis.document = {
    documentElement: makeNode("html"),
    body: makeNode("body"),
    activeElement: null,
    createElement: (t) => makeNode(t),
    createElementNS: (_ns, t) => makeNode(t),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t ?? "") }),
    createDocumentFragment: () => ({ _isFrag: true, children: [], append(...xs) { this.children.push(...xs); }, appendChild(x) { this.children.push(x); return x; } }),
    getElementById: () => null,
  };
  globalThis.window = { innerWidth: 1280, innerHeight: 800, addEventListener() {} };
  globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };

  try {
    const liveStore = store.createLiveStore({ storage: null, now: () => nowMs });
    liveStore.state.stateSnap = { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] };
    liveStore.state.superSnap = superSnap;
    liveStore.state.allTopicsSnap = {
      topics: [
        ...allTopicsSnap.topics,
        { topic: "<img src=x onerror=alert(1)>恶意话题", entries: 3, last_at: isoAgo(11 * HOUR) },
      ],
    };
    liveStore.recompute("seed-all");

    const rootEl = makeNode("div");
    rootEl.parentElement = makeNode("div");
    const titleEl = makeNode("h2");
    const subEl = makeNode("div");
    const extraEl = makeNode("span");
    const bodyEl = makeNode("div");
    const footEl = makeNode("div");
    const hydratedCalls = [];

    const barnDrawer = drawer.createDrawer({
      root: rootEl,
      arrowEl: makeNode("div"),
      titleEl,
      subEl,
      extraEl,
      bodyEl,
      footEl,
      closeBtn: makeNode("button"),
      storage: null,
      store: liveStore,
      actions: {
        fetchTopicView: async (topicTitle) => {
          hydratedCalls.push(topicTitle);
          return {
            topic: { topic: topicTitle, latest_at: isoAgo(26 * HOUR) },
            entries: [{ id: "e5461", role: "user", topic: topicTitle, at: isoAgo(26 * HOUR), text: "冷话题完整对话恢复成功" }],
          };
        },
        searchSuperHistory: async () => ({ query: "", results: [], total: 0 }),
      },
      toast: () => {},
    });

    barnDrawer.open("barn", "", { anchor: { x: 400, y: 200 } });
    assert.ok(collectText(subEl).includes("67"), "Barn header must reflect full 67 historical topics");
    assert.equal(bodyEl.querySelectorAll(".barn-archive-row").length, 49, "Initial page must render 1 recent + 49 archive = 50 items");
    const moreBtn = bodyEl.querySelector(".barn-more-btn");
    assert.ok(moreBtn && collectText(moreBtn).includes("17"), "Pagination button must show remaining 17 topics");

    // Click '显示更多' to reveal remaining topics
    moreBtn.dispatchEvent({ type: "click" });
    assert.equal(bodyEl.querySelectorAll(".barn-archive-row").length, 66, "All 66 archive topics must be browsable without searching");
    assert.equal(bodyEl.querySelector(".barn-more-btn"), null, "Pagination button disappears once all topics are shown");

    // XSS safety: malicious topic name rendered via textContent, zero IMG nodes
    assert.ok(collectText(bodyEl).includes("<img src=x onerror=alert(1)>恶意话题"));
    const allNodes = [];
    const walkNodes = (n) => { for (const c of (n.children || [])) { allNodes.push(c); walkNodes(c); } };
    walkNodes(bodyEl);
    assert.equal(allNodes.some((n) => n.tagName === "IMG" || n.tagName === "SCRIPT"), false);

    // Time-range pill click ('older') filters list accurately
    const olderPill = bodyEl.querySelectorAll(".barn-range-pill").find((b) => b.dataset.range === "older");
    assert.ok(olderPill);
    olderPill.dispatchEvent({ type: "click" });
    assert.equal(bodyEl.querySelectorAll(".barn-archive-row").length, 20, "'更早' pill must filter to 20 topics >30d old");

    // Switch back to 'all', click '示例历史归档Alpha' row -> hydrates full history via /api/super/topics/view
    const allPill = bodyEl.querySelectorAll(".barn-range-pill").find((b) => b.dataset.range === "all");
    allPill.dispatchEvent({ type: "click" });
    const alphaRow = bodyEl.querySelectorAll(".barn-archive-row").find((b) => collectText(b).includes("示例历史归档Alpha"));
    assert.ok(alphaRow, "示例历史归档Alpha must be visible in default barn list");
    alphaRow.dispatchEvent({ type: "click" });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(hydratedCalls, ["示例历史归档Alpha"]);
    assert.ok(collectText(bodyEl).includes("冷话题完整对话恢复成功"));
    assert.equal(liveStore.getModel().meadowTopics.length, 1, "Opening cold topic from barn must never pollute meadow sheep count");
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.requestAnimationFrame = prevRAF;
  }
});

test("PR #8 review fixes: CSS vars & barn clipping, peer spacing, DM race/unread/no-local-probe, peer revocation & barn summary", async () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const Store = store;
  const Layout = layout;
  const Markdown = markdown;
  const Drawer = drawer;

  // 1. CSS hygiene: zero undefined CSS custom properties + dark-mode contrast + barn clipping guards
  const css = fs.readFileSync(path.join(ROOT, "static/style.css"), "utf8");
  const definedVars = new Set(Array.from(css.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g), (m) => m[1]));
  const undefinedVars = Array.from(css.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g), (m) => m[1]).filter(
    (name) => !definedVars.has(name)
  );
  assert.deepEqual(undefinedVars, [], `style.css must have zero undefined CSS custom properties, found: ${undefinedVars.join(", ")}`);
  assert.match(css, /\.barn-range-pill\.active\s*\{[^}]*color:\s*var\(--on-accent\)/, ".barn-range-pill.active must use var(--on-accent)");
  assert.match(css, /\.btn\.barn-archive-row\s*\{[^}]*height:\s*auto[^}]*min-height:\s*44px[^}]*justify-content:\s*flex-start[^}]*align-items:\s*stretch/s);
  assert.match(css, /\.barn-autopen-bar\s*\{[^}]*flex-shrink:\s*0/s, ".barn-autopen-bar must set flex-shrink: 0");
  assert.match(css, /\.popover-body\s*>\s*\*\s*\{[^}]*flex-shrink:\s*0/s, ".popover-body direct children must not shrink");

  // 2. Peer layout: 2 online + 1 offline peers stay well-separated and clear of trough & sheep,
  // with online[0] and offline[0] horizontally staggered so unread bubbles never cover offline peers
  assert.ok(Layout.PEER_VISITOR_SLOTS[0].x >= 290, `First online peer slot x (${Layout.PEER_VISITOR_SLOTS[0].x}) must be >= 290`);
  assert.ok(Layout.PEER_OFFLINE_SLOTS[0].x >= 480, `First offline peer slot x (${Layout.PEER_OFFLINE_SLOTS[0].x}) must be >= 480`);
  assert.ok(
    Math.abs(Layout.PEER_OFFLINE_SLOTS[0].x - Layout.PEER_VISITOR_SLOTS[0].x) >= 150,
    `First online (${Layout.PEER_VISITOR_SLOTS[0].x}) and offline (${Layout.PEER_OFFLINE_SLOTS[0].x}) peer slots must be horizontally staggered`
  );

  // Speech bubble horizontal viewport clamp prevents left/right clipping under 1440x900 viewport
  const cam1440 = camera.createCamera({ worldW: Layout.WORLD_W, worldH: Layout.WORLD_H });
  cam1440.setViewport(1440, 900);
  cam1440.fitWorld(false);
  const visLeft = Math.max(0, cam1440.screenToWorld(0, 0).x);
  const visRight = Math.min(Layout.WORLD_W, cam1440.screenToWorld(1440, 0).x);
  const wideBubbleW = 280;
  const clampedLeftBx = rendererMod.clampBubbleX(Layout.PEER_VISITOR_SLOTS[0].x, wideBubbleW, visLeft, visRight, 12);
  assert.ok(clampedLeftBx >= visLeft + 12, `Bubble left (${clampedLeftBx}) must stay >= visLeft + 12 (${visLeft + 12})`);
  assert.ok(cam1440.worldToScreen(clampedLeftBx, 740).x >= 0, "Bubble left edge must never clip past 1440x900 canvas left bound");
  const extremeLeftBx = rendererMod.clampBubbleX(120, wideBubbleW, visLeft, visRight, 12);
  assert.ok(extremeLeftBx >= visLeft + 12, `Extreme-left bubble (${extremeLeftBx}) must clamp to >= visLeft + 12 (${visLeft + 12})`);
  const extremeRightBx = rendererMod.clampBubbleX(1850, wideBubbleW, visLeft, visRight, 12);
  assert.ok(extremeRightBx + wideBubbleW <= visRight - 12, `Extreme-right bubble right edge (${extremeRightBx + wideBubbleW}) must clamp to <= visRight - 12 (${visRight - 12})`);

  const peerNodes = Layout.computePeerNodes(
    [
      { id: "p_on_1", name: "小柴一号", online: true, status: "active" },
      { id: "p_on_2", name: "二哈二号", online: true, status: "active" },
      { id: "p_off_1", name: "布偶离线", online: false, status: "active" },
    ],
    {
      sheepNodes: [{ x: 560, y: 878 }, { x: 455, y: 718 }],
      islands: [],
      hostCoat: "border-collie",
    }
  );
  assert.equal(peerNodes.length, 3);
  assert.ok(peerNodes[0].x >= 290, `First online peer node x (${peerNodes[0].x}) must stay >= 290`);
  assert.ok(
    Math.abs(peerNodes[2].x - peerNodes[0].x) >= 150,
    `First online (${peerNodes[0].x}) and first offline (${peerNodes[2].x}) peer nodes must stay in distinct columns`
  );
  for (const pn of peerNodes) {
    assert.ok(pn.y >= 742, `Peer ${pn.id} y=${pn.y} must stay clear below water-trough (y=657)`);
  }
  for (let i = 0; i < peerNodes.length; i++) {
    for (let j = i + 1; j < peerNodes.length; j++) {
      const dx = Math.abs(peerNodes[i].x - peerNodes[j].x);
      const dy = Math.abs(peerNodes[i].y - peerNodes[j].y);
      const ell = Math.hypot(dx / 120, dy / 64);
      assert.ok(ell >= 0.95, `Peers ${peerNodes[i].id} and ${peerNodes[j].id} overlap too closely (dx=${dx.toFixed(1)}, dy=${dy.toFixed(1)})`);
    }
  }

  // 3. Self-sent outbound DM never triggers false unread via last_active_at fallback
  const nowMs = Date.parse("2026-12-18T10:00:00Z");
  const modelOut = Store.computePastureModel({
    superSnap: { workers: [], entries: [], pending: [] },
    stateSnap: { agents: [] },
    peersSnap: {
      enabled: true,
      peers: [
        {
          id: "alice",
          name: "Alice 的小柴",
          status: "active",
          link_mode: "push",
          last_ok_at: "2026-12-18T09:58:00Z",
          last_active_at: "2026-12-18T09:59:30Z",
        },
      ],
    },
    peerLastRead: { alice: Date.parse("2026-12-18T09:55:00Z") },
    peerLatestMessages: {
      alice: {
        msg_id: "m_out_1",
        direction: "out",
        kind: "fyi",
        body: "我自己刚发的消息",
        created_at: "2026-12-18T09:59:30Z",
      },
    },
    nowMs,
  });
  assert.equal(modelOut.peers[0].hasUnread, false, "Outbound self-sent DM must NOT trigger hasUnread via last_active_at");

  // 4. Markdown local media guard: allowLocalMedia: false blocks local image extraction & fetchImageBlobUrl
  const fakeDom = () => {
    const makeEl = (tag) => {
      const node = {
        tagName: String(tag).toUpperCase(),
        className: "",
        textContent: "",
        innerHTML: "",
        title: "",
        value: "",
        disabled: false,
        placeholder: "",
        style: {},
        dataset: {},
        attrs: {},
        children: [],
        parentNode: null,
        listeners: {},
        isConnected: true,
        classList: {
          _set: new Set(),
          add(...c) { c.forEach((x) => this._set.add(x)); },
          remove(...c) { c.forEach((x) => this._set.delete(x)); },
          toggle(c, f) { if (f === undefined) { if (this._set.has(c)) this._set.delete(c); else this._set.add(c); } else if (f) this._set.add(c); else this._set.delete(c); },
          contains(c) { return this._set.has(c); },
        },
        setAttribute(k, v) { this.attrs[k] = String(v); },
        getAttribute(k) { return this.attrs[k] || null; },
        appendChild(ch) { ch.parentNode = this; this.children.push(ch); return ch; },
        append(...chs) { chs.forEach((c) => this.appendChild(typeof c === "string" ? { tagName: "#TEXT", textContent: c, children: [] } : c)); },
        replaceChildren(...chs) { this.children = []; this.append(...chs); },
        addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); },
        dispatchEvent(ev) {
          for (const fn of (this.listeners[ev.type] || [])) fn(ev);
        },
        querySelectorAll(sel) {
          const out = [];
          const cls = sel.startsWith(".") ? sel.slice(1) : null;
          const walk = (n) => {
            for (const c of (n.children || [])) {
              const classes = String(c.className || "").split(/\s+/).filter(Boolean);
              if (cls ? classes.includes(cls) : c.tagName === sel.toUpperCase()) out.push(c);
              walk(c);
            }
          };
          walk(this);
          return out;
        },
        querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
        contains(target) {
          let cur = target;
          while (cur) { if (cur === this) return true; cur = cur.parentNode; }
          return false;
        },
        focus() {},
        blur() {},
        getBoundingClientRect() { return { left: 0, top: 0, width: 420, height: 420, right: 420, bottom: 420 }; },
      };
      return node;
    };
    return makeEl;
  };
  const makeEl = fakeDom();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRAF = globalThis.requestAnimationFrame;
  globalThis.document = {
    body: makeEl("body"),
    createElement: makeEl,
    createElementNS: (_ns, t) => makeEl(t),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t ?? ""), children: [] }),
    createDocumentFragment: () => ({ _isFrag: true, children: [], append(...xs) { this.children.push(...xs); }, appendChild(x) { this.children.push(x); return x; } }),
    getElementById: () => null,
    activeElement: null,
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.window = { innerWidth: 1440, innerHeight: 900, addEventListener() {} };
  globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };

  try {
    let probeCalls = 0;
    const mdBox = makeEl("div");
    Markdown.renderMarkdownInto(mdBox, "看看这张图 /tmp/secret.png\n\n[附件: /Users/test/private.png]", {
      allowLocalMedia: false,
      fetchImageBlobUrl: async () => { probeCalls++; return "blob:evil"; },
    });
    assert.equal(probeCalls, 0, "allowLocalMedia:false must never call fetchImageBlobUrl");
    assert.equal(mdBox.querySelectorAll(".md-gallery").length, 0, "allowLocalMedia:false must not render .md-gallery");

    // 5. Drawer peer DM: no local image probe, cross-view send race safety, markPeerRead on send/load, & peer revocation in refreshIfOpen
    const liveStore = Store.createLiveStore({ storage: null, now: () => nowMs });
    liveStore.state.stateSnap = { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] };
    liveStore.state.superSnap = { workers: [], entries: [], pending: [] };
    liveStore.state.peersSnap = {
      enabled: true,
      hub_name: "本机边牧",
      peers: [
        { id: "alice", name: "Alice", status: "active", link_mode: "push", last_ok_at: "2026-12-18T09:58:00Z" },
        { id: "bob", name: "Bob", status: "active", link_mode: "push", last_ok_at: "2026-12-18T09:58:00Z" },
      ],
    };
    liveStore.recompute("seed-peers");

    let resolveSend = null;
    const fetchCalls = [];
    const imageFetchCalls = [];
    const root = makeEl("div");
    root.parentElement = makeEl("div");
    const titleEl = makeEl("div");
    const subEl = makeEl("div");
    const extraEl = makeEl("div");
    const bodyEl = makeEl("div");
    const footEl = makeEl("div");

    const peerDrawer = Drawer.createDrawer({
      root,
      arrowEl: makeEl("div"),
      titleEl,
      subEl,
      extraEl,
      bodyEl,
      footEl,
      closeBtn: makeEl("button"),
      storage: null,
      store: liveStore,
      actions: {
        fetchImageBlobUrl: async (p) => { imageFetchCalls.push(p); return "blob:never"; },
        fetchPeerMessages: async (pid) => {
          fetchCalls.push(pid);
          return {
            peer: { id: pid, name: pid === "alice" ? "Alice" : "Bob", status: "active" },
            messages: [
              {
                msg_id: `msg_${pid}_1`,
                direction: "in",
                kind: "fyi",
                body: `来自 ${pid} 的探测 /etc/hosts.png`,
                created_at: "2026-12-18T09:59:00Z",
              },
            ],
            total: 1,
            has_more: false,
          };
        },
        sendPeerMessage: async () => new Promise((res) => { resolveSend = res; }),
      },
      toast: () => {},
    });

    peerDrawer.open("peer", "alice", { anchor: { x: 300, y: 400 } });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(imageFetchCalls.length, 0, "Peer DM rendering must NEVER probe local /api/file images");
    assert.equal(liveStore.getModel().peers.find((p) => p.id === "alice").hasUnread, false, "loadPeerMessages must mark open peer read");

    // Start sending to Alice, then switch to Bob BEFORE Alice's send resolves
    const taAlice = footEl.querySelector(".peer-dm-input");
    const sendBtnAlice = footEl.querySelector(".peer-dm-send");
    taAlice.value = "你好 Alice";
    taAlice.dispatchEvent({ type: "input" });
    sendBtnAlice.dispatchEvent({ type: "click", isTrusted: true });

    const collectText = (n) => {
      if (!n) return "";
      let s = String(n.textContent || "");
      for (const c of (n.children || [])) s += collectText(c);
      return s;
    };

    // Switch to Bob while Alice's send is in-flight
    peerDrawer.open("peer", "bob", { anchor: { x: 360, y: 400 } });
    await new Promise((r) => setTimeout(r, 15));
    const fetchCountBeforeResolve = fetchCalls.length;
    assert.ok(collectText(titleEl).includes("Bob"), "Drawer must now show Bob");

    // Resolve Alice's in-flight send
    resolveSend({ msg_id: "sent_alice_1", status: "delivered", created_at: "2026-12-18T10:00:00Z" });
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(collectText(titleEl).includes("Bob"), "Stale Alice send resolve must not overwrite Bob popover");
    assert.equal(fetchCalls.length, fetchCountBeforeResolve, "Stale Alice send resolve must not trigger loadPeerMessages('alice')");
    assert.equal(liveStore.getModel().peers.find((p) => p.id === "alice").hasUnread, false, "Completed outbound send to Alice must keep hasUnread=false");

    // Revoke Bob while Bob's popover is open -> refreshIfOpen updates header and disables composer
    liveStore.state.peersSnap = {
      enabled: true,
      hub_name: "本机边牧",
      peers: [{ id: "alice", name: "Alice", status: "active", link_mode: "push", last_ok_at: "2026-12-18T09:58:00Z" }],
    };
    liveStore.recompute("revoke-bob");
    peerDrawer.refreshIfOpen();
    assert.ok(collectText(subEl).includes("已解除"), "refreshIfOpen must show revoked subtitle when open peer disappears");
    assert.equal(footEl.querySelector(".peer-dm-input").disabled, true, "refreshIfOpen must disable DM input when open peer disappears");
    assert.equal(footEl.querySelector(".peer-dm-send").disabled, true, "refreshIfOpen must disable DM send button when open peer disappears");

    // 6. Barn search summaryEl includes remote archive hit count
    const barnRoot = makeEl("div");
    barnRoot.parentElement = makeEl("div");
    const barnDrawer = Drawer.createDrawer({
      root: barnRoot,
      arrowEl: makeEl("div"),
      titleEl: makeEl("div"),
      subEl: makeEl("div"),
      extraEl: makeEl("div"),
      bodyEl,
      footEl: makeEl("div"),
      closeBtn: makeEl("button"),
      storage: null,
      store: liveStore,
      actions: {
        searchSuperHistory: async (q) => ({
          query: q,
          total: 2,
          results: [
            { id: "r1", topic: "远程冷话题A", at: "2026-11-01T10:00:00Z", text: "命中关键字alpha" },
            { id: "r2", topic: "远程冷话题B", at: "2026-11-02T10:00:00Z", text: "再次命中alpha" },
          ],
        }),
      },
      toast: () => {},
    });
    barnDrawer.open("barn", "", { tab: "topics", anchor: { x: 400, y: 200 } });
    const filterInput = bodyEl.querySelector(".input");
    filterInput.value = "alpha";
    filterInput.dispatchEvent({ type: "input" });
    await new Promise((r) => setTimeout(r, 320));
    const summaryEl = bodyEl.querySelector(".barn-list-summary");
    assert.ok(summaryEl && summaryEl.textContent.includes("命中 2") && summaryEl.textContent.includes("全库正文 2"),
      `Barn summaryEl must include remote archive hits, got: ${summaryEl ? summaryEl.textContent : null}`);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.requestAnimationFrame = prevRAF;
  }
});

test("R24: Quota primary provider selection, generic 24H/7d note cost summary & privacy hide mask", () => {
  // 1. formatCurrencyAmount formatting (¥ and $)
  assert.equal(store.formatCurrencyAmount(0, "priced"), "¥0");
  assert.equal(store.formatCurrencyAmount(0.004, "priced"), "<¥0.01");
  assert.equal(store.formatCurrencyAmount(0.45, "priced"), "¥0.45");
  assert.equal(store.formatCurrencyAmount(12.5, "priced"), "¥12.5");
  assert.equal(store.formatCurrencyAmount(12.0, "priced"), "¥12");
  assert.equal(store.formatCurrencyAmount(2209.756, "priced"), "¥2,210");
  assert.equal(store.formatCurrencyAmount(7449.414, "partial"), "¥7,449+");
  assert.equal(store.formatCurrencyAmount(12.5, "priced", "$"), "$12.5");
  assert.equal(store.formatCurrencyAmount(-1, "priced"), "");

  // 2. redactCostNote masks all concrete ¥/$ amounts when hideCost=true and preserves text when false
  const rawNote = "24h ¥2,210 · 7d ¥7,449+ · 滚动窗口额度";
  assert.equal(store.redactCostNote(rawNote, false), rawNote);
  const redacted = store.redactCostNote(rawNote, true);
  assert.ok(!redacted.includes("2,210") && !redacted.includes("7,449"), "Redacted note must not contain concrete amounts");
  assert.ok(redacted.includes("¥••••") && redacted.includes("滚动窗口额度"));

  // 3. Multi-provider primary selection + fallback logic
  const quotaSnap = {
    updated_at: "2026-12-18T14:05:08Z",
    agents: [
      {
        kind: "claude",
        name: "Claude",
        plan: "Max",
        status: "ok",
        note: rawNote,
        pools: [{ group: "default", windows: [{ id: "5h", label: "5小时", remaining_pct: 62, resets_at: "2026-12-18T18:00:00Z" }, { id: "7d", label: "7天", remaining_pct: 48 }] }],
      },
      {
        kind: "codex",
        name: "Codex",
        plan: "Pro",
        status: "ok",
        pools: [{ group: "default", windows: [{ id: "5h", label: "5小时", remaining_pct: 84, reset_at: "2026-12-18T14:05:10Z" }, { id: "7d", label: "7天", remaining_pct: 79 }] }],
      },
    ],
  };

  // Auto default picks first provider with windows
  const qAuto = store.extractPrimaryQuota(quotaSnap, { primaryProvider: "auto" });
  assert.equal(qAuto.available, true);
  assert.equal(qAuto.primaryKind, "claude");
  assert.equal(qAuto.primaryShortName, "Claude");
  assert.equal(qAuto.fallbackActive, false);
  assert.equal(qAuto.costSummary.available, true);
  assert.equal(qAuto.costSummary.source, "quota-note");
  assert.equal(qAuto.costDisplay.visible, true);
  assert.equal(qAuto.costDisplay.text, "24h ¥2,210 · 7d ¥7,449+");

  // Explicit Codex primary selection + 7d disabled
  const qCodex = store.extractPrimaryQuota(quotaSnap, { primaryProvider: "codex", showCost24h: true, showCost7d: false, hideCost: false });
  assert.equal(qCodex.primaryKind, "codex");
  assert.equal(qCodex.primaryName, "Codex");
  assert.equal(qCodex.w5h.remaining_pct, 84);
  assert.equal(qCodex.w5h.resets_at, "2026-12-18T14:05:10Z", "reset_at normalized to resets_at");
  assert.equal(qCodex.w7d.remaining_pct, 79);
  assert.equal(qCodex.fallbackActive, false);
  assert.equal(qCodex.costDisplay.text, "24h ¥2,210", "7d disabled must omit 7d cost");

  // Missing preferred provider gracefully falls back while preserving saved preference
  const qFallback = store.extractPrimaryQuota(quotaSnap, { primaryProvider: "cursor" });
  assert.equal(qFallback.primaryKind, "claude");
  assert.equal(qFallback.fallbackActive, true);
  assert.equal(qFallback.missingPreferredProvider, "cursor");

  // Privacy hideCost=true removes ALL concrete digits from summary
  const qHidden = store.extractPrimaryQuota(quotaSnap, { primaryProvider: "auto", showCost24h: true, showCost7d: true, hideCost: true });
  assert.equal(qHidden.costDisplay.visible, true);
  assert.equal(qHidden.costDisplay.hidden, true);
  assert.ok(!qHidden.costDisplay.text.includes("2,210") && !qHidden.costDisplay.text.includes("7,449"));
  assert.equal(qHidden.costDisplay.text, "24h ¥•••• · 7d ¥••••");

  // Cleanly unavailable when no provider note carries cost info
  const qNoCost = store.extractPrimaryQuota({ agents: [quotaSnap.agents[1]] }, null);
  assert.equal(qNoCost.available, true);
  assert.equal(qNoCost.primaryKind, "codex");
  assert.equal(qNoCost.costSummary.available, false);
  assert.equal(qNoCost.costDisplay.visible, false);

  // 4. Persistence across reloads via createLiveStore(storage) + Drawer DOM interactions
  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
    removeItem: (k) => { mem.delete(k); },
  };
  const live1 = store.createLiveStore({ storage: fakeStorage });
  live1.state.quotaSnap = quotaSnap;
  live1.recompute("seed-quota");
  assert.equal(live1.getModel().quota.primaryKind, "claude");

  live1.setQuotaPrefs({ primaryProvider: "codex", showCost24h: true, showCost7d: true, hideCost: true });
  assert.equal(live1.getModel().quota.primaryKind, "codex");
  assert.equal(live1.getModel().quota.prefs.hideCost, true);

  const live2 = store.createLiveStore({ storage: fakeStorage });
  live2.state.quotaSnap = quotaSnap;
  live2.recompute("reload-quota");
  assert.equal(live2.getModel().quota.primaryKind, "codex", "Primary provider preference must survive reload");
  assert.equal(live2.getModel().quota.prefs.hideCost, true, "hideCost preference must survive reload");

  // 5. Drawer renderTrough DOM test: Provider selector, 24H/7d toggles, privacy mask (zero leaked digits)
  const makeNode = (tag) => {
    const listeners = new Map();
    const cls = new Set();
    const attrs = new Map();
    const node = {
      tagName: String(tag || "div").toUpperCase(),
      id: "",
      type: "",
      value: "",
      title: "",
      htmlFor: "",
      textContent: "",
      disabled: false,
      style: {},
      dataset: {},
      children: [],
      parentElement: null,
      get className() { return Array.from(cls).join(" "); },
      set className(v) { cls.clear(); String(v || "").split(/\s+/).filter(Boolean).forEach((c) => cls.add(c)); },
      classList: {
        add: (...xs) => xs.forEach((x) => cls.add(x)),
        remove: (...xs) => xs.forEach((x) => cls.delete(x)),
        toggle: (x, f) => { const on = f === undefined ? !cls.has(x) : Boolean(f); if (on) cls.add(x); else cls.delete(x); return on; },
        contains: (x) => cls.has(x),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      removeAttribute: (k) => attrs.delete(k),
      append(...xs) { for (const x of xs) if (x !== null && x !== undefined) this.appendChild(typeof x === "string" ? { nodeType: 3, textContent: x, children: [] } : x); },
      appendChild(x) { if (!x) return x; x.parentElement = this; this.children.push(x); return x; },
      replaceChildren(...xs) { this.children = []; this.append(...xs); },
      addEventListener(t, fn) { if (!listeners.has(t)) listeners.set(t, []); listeners.get(t).push(fn); },
      dispatchEvent(ev) { for (const fn of (listeners.get(ev.type) || [])) fn(ev); },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        const out = [];
        const walk = (n) => {
          for (const c of (n.children || [])) {
            if (sel.startsWith("#") ? c.id === sel.slice(1) : sel.startsWith(".") ? (c.classList && c.classList.contains(sel.slice(1))) : c.tagName === sel.toUpperCase()) {
              out.push(c);
            }
            walk(c);
          }
        };
        walk(this);
        return out;
      },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 800 }),
    };
    return node;
  };
  const collectAllTextAndTitles = (n) => {
    if (!n) return "";
    return [n.textContent || "", n.title || "", ...(n.children || []).map(collectAllTextAndTitles)].join(" ");
  };

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRAF = globalThis.requestAnimationFrame;
  globalThis.document = {
    documentElement: makeNode("html"),
    body: makeNode("body"),
    activeElement: null,
    createElement: (t) => makeNode(t),
    createElementNS: (_ns, t) => makeNode(t),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t ?? ""), children: [] }),
    createDocumentFragment: () => ({ children: [], append(...xs) { this.children.push(...xs); }, appendChild(x) { this.children.push(x); return x; } }),
    getElementById: () => null,
  };
  globalThis.window = { innerWidth: 1280, innerHeight: 800, addEventListener() {} };
  globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };

  try {
    const rootEl = makeNode("div");
    rootEl.parentElement = makeNode("div");
    const titleEl = makeNode("h2");
    const subEl = makeNode("div");
    const extraEl = makeNode("span");
    const bodyEl = makeNode("div");
    const footEl = makeNode("div");

    const qDrawer = drawer.createDrawer({
      root: rootEl,
      arrowEl: makeNode("div"),
      titleEl,
      subEl,
      extraEl,
      bodyEl,
      footEl,
      closeBtn: makeNode("button"),
      storage: null,
      store: live2,
      actions: { refreshQuota: async () => ({}) },
      toast: () => {},
    });

    qDrawer.open("trough", "", { anchor: { x: 300, y: 400 } });
    const hiddenDump = collectAllTextAndTitles(bodyEl) + " " + collectAllTextAndTitles(subEl);
    assert.ok(hiddenDump.includes("Codex"), "Drawer must highlight persisted Codex primary provider");
    assert.ok(hiddenDump.includes("¥••••"), "Hidden cost mode must display privacy mask");
    assert.ok(!hiddenDump.includes("2,210") && !hiddenDump.includes("7,449"), "Hidden cost mode must leak ZERO concrete amounts in text or tooltips");

    const hideBtn = bodyEl.querySelector("#quota-toggle-hide-cost");
    assert.ok(hideBtn);
    hideBtn.dispatchEvent({ type: "click" });
    const visibleDump = collectAllTextAndTitles(bodyEl);
    assert.ok(visibleDump.includes("¥2,210") && visibleDump.includes("¥7,449+"), "Unhiding cost must show real 24H & 7d amounts");

    const toggle7d = bodyEl.querySelector("#quota-toggle-cost-7d");
    toggle7d.dispatchEvent({ type: "click" });
    const only24Dump = collectAllTextAndTitles(bodyEl);
    assert.ok(only24Dump.includes("¥2,210"));
    assert.equal(bodyEl.querySelectorAll(".quota-cost-kv").length, 1, "Disabling 7d cost must leave only 1 cost tile");

    const selectEl = bodyEl.querySelector("#quota-primary-provider");
    assert.ok(selectEl);
    globalThis.document.activeElement = selectEl;
    selectEl.value = "claude";
    selectEl.dispatchEvent({ type: "change" });
    assert.equal(live2.getModel().quota.primaryKind, "claude");
    assert.ok(collectAllTextAndTitles(subEl).includes("Claude"));

    globalThis.document.activeElement = null;
    qDrawer.refreshIfOpen();
    assert.ok(collectAllTextAndTitles(subEl).includes("Claude"));
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.requestAnimationFrame = prevRAF;
  }
});

test("R25: Drag topic sheep to custom meadow position — bounds/perspective clamping, persistence, state coordination & barn-drop preservation", () => {
  // 1. Sky/HUD & edge clamping + landmark collision resolution + perspective scaling
  const skyDrop = layout.clampTopicDropPosition(960, 40);
  assert.ok(skyDrop.y >= layout.SHEEP_DROP_BOUNDS.minY, `Sky drop y=${skyDrop.y} must clamp below horizon/HUD`);
  assert.ok(Math.abs(skyDrop.scale - layout.depthScale(skyDrop.y)) < 1e-6, "Scale must match depthScale(y)");

  const edgeDrop = layout.clampTopicDropPosition(-500, 2000);
  assert.ok(edgeDrop.x >= layout.SHEEP_DROP_BOUNDS.minX && edgeDrop.x <= layout.SHEEP_DROP_BOUNDS.maxX);
  assert.ok(edgeDrop.y >= layout.SHEEP_DROP_BOUNDS.minY && edgeDrop.y <= layout.SHEEP_DROP_BOUNDS.maxY);

  // Drop inside mailbox collider -> slides cleanly out of collider
  const mb = layout.LANDMARKS.mailbox;
  const mbDrop = layout.clampTopicDropPosition(mb.footX, mb.footY);
  assert.ok(Math.hypot(mbDrop.x - mb.footX, mbDrop.y - mb.footY) >= 120, "Drop on mailbox must resolve outside collider");

  // Perspective scale increases smoothly from upper courtyard to foreground
  const farSpot = layout.clampTopicDropPosition(1450, 935);
  const midSpot = layout.clampTopicDropPosition(1450, 1140);
  const nearSpot = layout.clampTopicDropPosition(1450, 1365);
  assert.ok(farSpot.scale < midSpot.scale && midSpot.scale < nearSpot.scale, "Perspective scale must increase with Y");

  // 2. Barn drop zone remains intact
  assert.equal(layout.isPointInBarnDropZone(layout.LANDMARKS.barn.x + 80, layout.LANDMARKS.barn.y + 80, layout.LANDMARKS.barn), true);
  assert.equal(layout.isPointInBarnDropZone(960, 740, layout.LANDMARKS.barn), false);

  // 3. Persistence across reload + state coordination for idle, scheduled, attention & working sheep
  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
    removeItem: (k) => { mem.delete(k); },
  };
  const nowMs = Date.now();
  const superSnap = {
    router: { alive: true, status: "working" },
    topics: [
      { topic: "卧倒羊话题", root_id: "r1", latest_at: new Date(nowMs - 60_000).toISOString() },
      { topic: "定时熟睡羊", root_id: "r2", latest_at: new Date(nowMs - 60_000).toISOString(), has_waiting_timer: true, waiting_timer_next_run: new Date(nowMs + 600_000).toISOString() },
      { topic: "走动羊话题", root_id: "r3", latest_at: new Date(nowMs - 10_000).toISOString() },
    ],
    workers: [
      { name: "w-run", status: "working", kind: "claude", topic: "走动羊话题" },
    ],
    timers_count: 1,
  };
  const stateSnap = { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] };

  const live1 = store.createLiveStore({ storage: fakeStorage, now: () => nowMs });
  let dirtyEvents = 0;
  live1.subscribe(({ terrainDirty }) => { if (terrainDirty) dirtyEvents++; });
  live1.state.superSnap = superSnap;
  live1.state.stateSnap = stateSnap;
  live1.recompute("init");
  const baseDirty = dirtyEvents;

  const pIdle = layout.clampTopicDropPosition(620, 820);
  const pSched = layout.clampTopicDropPosition(1040, 720);
  const pWork = layout.clampTopicDropPosition(1360, 620);
  live1.setCustomSheepPosition("卧倒羊话题", pIdle);
  live1.setCustomSheepPosition("定时熟睡羊", pSched);
  live1.setCustomSheepPosition("走动羊话题", pWork);
  assert.ok(dirtyEvents > baseDirty, "Setting custom sheep position must mark terrainDirty for layout recompute");

  // Reload into fresh store backed by same storage
  const live2 = store.createLiveStore({ storage: fakeStorage, now: () => nowMs });
  live2.state.superSnap = superSnap;
  live2.state.stateSnap = stateSnap;
  live2.recompute("reload");

  const model2 = live2.getModel();
  assert.deepEqual(model2.customSheepPositions["卧倒羊话题"], { x: pIdle.x, y: pIdle.y });
  assert.deepEqual(model2.customSheepPositions["定时熟睡羊"], { x: pSched.x, y: pSched.y });
  assert.deepEqual(model2.customSheepPositions["走动羊话题"], { x: pWork.x, y: pWork.y });

  const lay = layout.computeLayout(model2, "topic", { stickySpots: layout.createStickySpots() });
  const nIdle = lay.sheepNodes.find((n) => n.key === "卧倒羊话题");
  const nSched = lay.sheepNodes.find((n) => n.key === "定时熟睡羊");
  const nWork = lay.sheepNodes.find((n) => n.key === "走动羊话题");
  assert.ok(nIdle && nSched && nWork);

  // Idle & scheduled sheep strictly lock at custom drop coordinates with zero drift
  assert.equal(nIdle.customPlaced, true);
  assert.equal(nIdle.locked, true);
  assert.equal(nIdle.x, pIdle.x);
  assert.equal(nIdle.y, pIdle.y);
  assert.equal(nIdle.roamRx, 0);

  assert.equal(nSched.customPlaced, true);
  assert.equal(nSched.locked, true);
  assert.equal(nSched.x, pSched.x);
  assert.equal(nSched.y, pSched.y);
  assert.equal(nSched.roamRx, 0);

  // Working sheep anchors around new drop spot with local roam radius & no forced foreground depthBand
  assert.equal(nWork.customPlaced, true);
  assert.equal(nWork.locked, true);
  assert.equal(nWork.homeX, pWork.x);
  assert.equal(nWork.homeY, pWork.y);
  assert.equal(nWork.depthBand, null);
  assert.ok(nWork.roamRx > 0 && nWork.roamRy > 0);

  // Reset single topic position & verify persistence update
  assert.equal(live2.clearCustomSheepPosition("卧倒羊话题"), true);
  assert.equal(live2.getCustomSheepPosition("卧倒羊话题"), null);
  const layReset = layout.computeLayout(live2.getModel(), "topic", { stickySpots: layout.createStickySpots() });
  assert.equal(layReset.sheepNodes.find((n) => n.key === "卧倒羊话题").customPlaced, false);

  // Sending a custom-placed topic into Barn clears its stored meadow custom position
  assert.equal(live2.sendTopicToPen("定时熟睡羊"), true);
  assert.equal(live2.getCustomSheepPosition("定时熟睡羊"), null);

  // Reset all clears remaining custom positions
  assert.equal(live2.clearAllCustomSheepPositions(), true);
  assert.deepEqual(live2.getCustomSheepPositions(), {});

  // 4. Verify renderer drag/drop threshold & z-order/reset wiring in renderer.js source
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const rendererSrc = fs.readFileSync(path.resolve(testDir, "../static/renderer.js"), "utf-8");
  assert.ok(rendererSrc.includes("onMoveTopicSheep"), "renderer.js must expose onMoveTopicSheep callback");
  assert.ok(rendererSrc.includes("onResetTopicSheepPosition"), "renderer.js must expose onResetTopicSheepPosition callback");
  assert.ok(rendererSrc.includes("clampTopicDropPosition"), "renderer.js must clamp drop coordinates via LayoutMod.clampTopicDropPosition");
  assert.ok(rendererSrc.includes("drag.overBarn") && rendererSrc.includes("onDropTopicToBarn"), "Barn drop hotzone must remain prioritized");
  assert.ok(rendererSrc.includes("contextmenu"), "Right-click reset handler must be wired on canvas");
  assert.ok(rendererSrc.includes("SHEEP_DRAG_THRESHOLD_PX"), "Drag threshold must guard against accidental popover click");
});

test("R26: Inline pending decisions on original bubble, Collie native 「补充一句」 protocol, zero duplicate body & offscreen floating banner", async () => {
  const now = Date.now();
  const baseDir = path.dirname(fileURLToPath(import.meta.url));

  // 1. Exact Collie native POST /api/super/say payload alignment (no invented note/comment fields!)
  const sampleCard = {
    id: "e501",
    entryId: "e501",
    topic: "Agent可视化办公室",
    kind: "opt",
    isAttention: true,
    isReview: false,
    options: ["把青青草原里的（限流中）文案改掉", "明白意思就行，不用改"],
  };
  const pickPayload = actions.buildDecisionPickPayload(sampleCard, 0, { clientMsgId: "cid_pick_1" });
  assert.deepEqual(pickPayload, {
    re: "e501",
    text: "把青青草原里的（限流中）文案改掉",
    pick: true,
    topic: "Agent可视化办公室",
    client_msg_id: "cid_pick_1",
  });
  assert.equal("note" in pickPayload, false);
  assert.equal("comment" in pickPayload, false);

  const replyPayload = actions.buildDecisionReplyPayload(sampleCard, "  改掉文案，顺手保留超限红标  ", { clientMsgId: "cid_note_1" });
  assert.deepEqual(replyPayload, {
    re: "e501",
    text: "改掉文案，顺手保留超限红标",
    in_place: true,
    topic: "Agent可视化办公室",
    client_msg_id: "cid_note_1",
  });
  assert.equal("pick" in replyPayload, false, "「补充一句」 must NOT send pick:true (matches Collie native submitInlineDecision)");
  assert.equal("note" in replyPayload, false, "Must not invent non-native note field");
  assert.equal("comment" in replyPayload, false, "Must not invent non-native comment field");
  assert.throws(() => actions.buildDecisionReplyPayload(sampleCard, "   "), /补充/);

  // Mock fetch to verify real actions.replyDecision & actions.pickDecision wire payloads end-to-end
  const prevFetch = globalThis.fetch;
  const fetchCalls = [];
  globalThis.fetch = async (url, init = {}) => {
    fetchCalls.push({ url: String(url), method: init.method || "GET", body: init.body ? JSON.parse(init.body) : null });
    if (String(url).endsWith("/super")) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        json: async () => ({
          pending: [{ id: "e501", kind: "opt", options: sampleCard.options }],
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      json: async () => ({ entry: "e502", trigger: "tr1", in_place: true }),
    };
  };
  try {
    await actions.replyDecision({ isTrusted: true }, sampleCard, "只保留真超限提示");
    const postReply = fetchCalls.find((c) => c.method === "POST" && c.url.endsWith("/super/say"));
    assert.ok(postReply, "replyDecision must POST /api/super/say");
    assert.equal(postReply.body.re, "e501");
    assert.equal(postReply.body.text, "只保留真超限提示");
    assert.equal(postReply.body.in_place, true);
    assert.equal(postReply.body.topic, "Agent可视化办公室");
    assert.equal("pick" in postReply.body, false);
    assert.equal("note" in postReply.body, false);

    fetchCalls.length = 0;
    await actions.pickDecision({ isTrusted: true }, sampleCard, 1);
    const postPick = fetchCalls.find((c) => c.method === "POST" && c.url.endsWith("/super/say"));
    assert.ok(postPick, "pickDecision must POST /api/super/say");
    assert.equal(postPick.body.re, "e501");
    assert.equal(postPick.body.text, "明白意思就行，不用改");
    assert.equal(postPick.body.pick, true);
    assert.equal(postPick.body.topic, "Agent可视化办公室");

    await assert.rejects(() => actions.replyDecision({ isTrusted: false }, sampleCard, "伪造事件"), /真实点击/);
  } finally {
    globalThis.fetch = prevFetch;
  }

  // 2. Pure helpers: selectShownTopicEntries, computePendingFloatState, isInlineNoteCancelKey, receded guard
  const twentyEntries = Array.from({ length: 20 }, (_, i) => ({ id: `e${i + 1}`, role: "collie", text: `msg ${i + 1}` }));
  const shownWithOlderPending = drawer.selectShownTopicEntries(twentyEntries, new Set(["e2"]), 16, new Set(["e3"]));
  assert.equal(shownWithOlderPending[0].id, "e2", "Older active pending entry must remain in feed");
  assert.equal(shownWithOlderPending[1].id, "e3", "Session-resolved older entry must remain pinned during current open session");
  assert.equal(shownWithOlderPending.length, 18);

  const scroller = { top: 100, bottom: 500 };
  assert.equal(drawer.computePendingFloatState(scroller, []).visible, false);
  assert.equal(
    drawer.computePendingFloatState(scroller, [{ entryId: "e501", isAttention: true, decisionRect: { top: 320, bottom: 420 } }]).visible,
    false,
    "Floating banner stays hidden when pending bubble decision controls are in viewport"
  );
  const aboveState = drawer.computePendingFloatState(scroller, [
    { entryId: "e501", isAttention: true, decisionRect: { top: -80, bottom: 95 } },
    { entryId: "e505", isAttention: true, decisionRect: { top: -20, bottom: 102 } },
  ]);
  assert.equal(aboveState.visible, true);
  assert.equal(aboveState.count, 2);
  assert.equal(aboveState.direction, "up");
  assert.equal(aboveState.targetEntryId, "e501");
  assert.equal(aboveState.label, "待你拍板（2 条）· ↑ 定位去拍板");

  const belowState = drawer.computePendingFloatState(scroller, [
    { entryId: "e509", isAttention: true, decisionRect: { top: 510, bottom: 600 } },
  ]);
  assert.equal(belowState.visible, true);
  assert.equal(belowState.direction, "down");
  assert.equal(belowState.label, "待你拍板（1 条）· ↓ 定位去拍板");

  const reviewOff = drawer.computePendingFloatState(scroller, [
    { entryId: "e510", isAttention: false, decisionRect: { top: -40, bottom: 50 } },
  ]);
  assert.equal(reviewOff.visible, true);
  assert.equal(reviewOff.label, "未勾选便签（1 条）· ↑ 定位查看");

  assert.equal(drawer.isInlineNoteCancelKey({ key: "Escape" }), true);
  assert.equal(drawer.isInlineNoteCancelKey({ key: "Escape", isComposing: true }), false);
  assert.equal(drawer.isInlineNoteCancelKey({ key: "Enter" }), false);

  // Receded decision must NOT be rendered as resolved receipt
  const recededEntry = { id: "e600", role: "collie", text: "旧问题", options: ["A", "B"], pick: { state: "receded" } };
  assert.equal(drawer.resolveEntryDecision(recededEntry, [recededEntry], null, new Set(["e600"])), null);

  // 3. Full Topic Popover DOM lifecycle: inline options + 「补充一句」 + zero duplicate body + floating banner + persistent receipts
  const makeClassList = (init = []) => {
    const set = new Set(init);
    return {
      add: (...cs) => cs.forEach((c) => set.add(c)),
      remove: (...cs) => cs.forEach((c) => set.delete(c)),
      toggle: (c, force) => {
        if (force === undefined) { if (set.has(c)) { set.delete(c); return false; } set.add(c); return true; }
        if (force) set.add(c); else set.delete(c);
        return Boolean(force);
      },
      contains: (c) => set.has(c),
    };
  };
  const walkAll = (n, out = []) => {
    if (!n) return out;
    out.push(n);
    for (const c of n.children || []) walkAll(c, out);
    return out;
  };
  const walkText = (n) => {
    if (!n) return "";
    let out = (n.textContent || "") + (n.innerHTML || "");
    for (const c of n.children || []) out += walkText(c);
    return out;
  };
  const matchesSimpleSel = (n, sel) => {
    if (!n || !n.tagName) return false;
    return sel.split(",").some((part) => {
      const p = part.trim();
      if (!p) return false;
      const clsMatches = [...p.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map((m) => m[1]);
      const tagMatch = p.match(/^([a-zA-Z0-9]+)/);
      if (tagMatch && n.tagName.toLowerCase() !== tagMatch[1].toLowerCase()) return false;
      for (const c of clsMatches) {
        if (!n.classList || !n.classList.contains(c)) return false;
      }
      return true;
    });
  };
  const makeNode = (tag = "div") => {
    const listeners = new Map();
    const attrs = new Map();
    let _cls = "";
    const cl = makeClassList();
    const node = {
      tagName: tag.toUpperCase(),
      get className() { return _cls; },
      set className(v) {
        _cls = String(v || "");
        for (const c of _cls.split(/\s+/).filter(Boolean)) cl.add(c);
      },
      classList: cl,
      dataset: {},
      style: {},
      children: [],
      textContent: "",
      value: "",
      hidden: false,
      disabled: false,
      scrollTop: 0,
      scrollHeight: 600,
      clientHeight: 400,
      offsetWidth: 420,
      offsetHeight: 540,
      parentElement: null,
      _rect: { left: 0, top: 100, width: 420, height: 400, right: 420, bottom: 500 },
      _scrollIntoViewCalls: [],
      append(...items) {
        for (const it of items) {
          if (it && typeof it === "object") {
            if (it._isFrag) {
              for (const ch of it.children) { ch.parentNode = node; ch.parentElement = node; node.children.push(ch); }
            } else {
              it.parentNode = node;
              it.parentElement = node;
              node.children.push(it);
            }
          }
        }
      },
      appendChild(it) { this.append(it); return it; },
      prepend(it) { if (it && typeof it === "object") { it.parentNode = node; it.parentElement = node; node.children.unshift(it); } },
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
        const e = {
          defaultPrevented: false,
          propagationStopped: false,
          preventDefault() { this.defaultPrevented = true; },
          stopPropagation() { this.propagationStopped = true; },
          ...payload,
        };
        for (const fn of (listeners.get(evt) || [])) fn(e);
        return e;
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      removeAttribute(k) { attrs.delete(k); },
      querySelector(sel) {
        return walkAll(node).slice(1).find((c) => matchesSimpleSel(c, sel)) || null;
      },
      querySelectorAll(sel) {
        return walkAll(node).slice(1).filter((c) => matchesSimpleSel(c, sel));
      },
      getBoundingClientRect() { return node._rect; },
      scrollIntoView(opts) { node._scrollIntoViewCalls.push(opts); },
      scrollTo(opts) { node.scrollTop = typeof opts === "object" ? Number(opts.top || 0) : Number(opts || 0); },
      focus() { node._focused = true; },
      contains(other) { return walkAll(node).includes(other); },
    };
    return node;
  };

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.document = {
    createElement: (t) => makeNode(t),
    createElementNS: (_ns, t) => makeNode(t),
    createTextNode: (t) => ({ tagName: "#TEXT", textContent: String(t ?? ""), children: [] }),
    createDocumentFragment: () => { const f = makeNode("#FRAGMENT"); f._isFrag = true; return f; },
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.window = { innerWidth: 1280, innerHeight: 800, addEventListener() {} };
  globalThis.requestAnimationFrame = () => 1;

  try {
    const uniqueDecisionText = "要不要顺手把青青草原里容易误导的（限流中）文案改掉？UNIQUE_BODY_7539";
    const uniqueSecondText = "第二条待拍板确认项 UNIQUE_SECOND_7539";
    const mem = new Map();
    const live = store.createLiveStore({
      storage: { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)) },
    });
    live.state.stateSnap = { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] };
    live.state.superSnap = {
      router: { alive: true, status: "idle" },
      topics: [{ topic: "Agent可视化办公室", root_id: "r7539", latest_at: new Date(now).toISOString() }],
      pending: [
        { id: "e701", kind: "opt", topic: "Agent可视化办公室", summary: "截断摘要…", options: ["改掉文案", "保持现状"] },
        { id: "e702", kind: "opt", topic: "Agent可视化办公室", summary: "第二条截断…", options: ["方案甲", "方案乙"] },
      ],
      entries: [
        { id: "e701", role: "collie", topic: "Agent可视化办公室", at: new Date(now - 60_000).toISOString(), text: uniqueDecisionText, options: ["改掉文案", "保持现状"] },
        { id: "e702", role: "collie", topic: "Agent可视化办公室", at: new Date(now - 10_000).toISOString(), text: uniqueSecondText, options: ["方案甲", "方案乙"] },
      ],
      workers: [],
    };
    live.recompute("init-r26");

    const stage = makeNode("div");
    stage._rect = { left: 0, top: 0, width: 1280, height: 800, right: 1280, bottom: 800 };
    const root = makeNode("div");
    root.parentElement = stage;
    const bodyEl = makeNode("div");
    bodyEl._rect = { left: 100, top: 100, width: 420, height: 400, right: 520, bottom: 500 };
    const footEl = makeNode("div");

    const sentReplies = [];
    const sentPicks = [];
    const drw = drawer.createDrawer({
      root,
      arrowEl: makeNode("div"),
      titleEl: makeNode("h2"),
      subEl: makeNode("div"),
      extraEl: makeNode("span"),
      bodyEl,
      footEl,
      widenBtn: makeNode("button"),
      closeBtn: makeNode("button"),
      storage: { getItem: () => null, setItem() {} },
      store: live,
      actions: {
        fetchTopicView: async () => null,
        fetchEntryById: async () => ({ entry: null, entries: [] }),
        replyDecision: async (ev, card, text, opts) => {
          sentReplies.push({ trusted: ev.isTrusted, cardId: card.id, text, topic: opts?.topic });
          return { entry: "e799", in_place: true };
        },
        pickDecision: async (ev, card, idx, opts) => {
          sentPicks.push({ trusted: ev.isTrusted, cardId: card.id, idx, label: card.options[idx], topic: opts?.topic });
          return { entry: card.id, picked: true };
        },
        dismissCard: async () => ({ ok: true }),
      },
      toast: () => {},
    });

    drw.open("topic", "Agent可视化办公室");

    // (a) Zero duplicate body rendering: uniqueDecisionText appears strictly ONCE in bodyEl, and .topic-pending-wrap is hidden & empty!
    const allBodyText = walkText(bodyEl);
    const occurrences = allBodyText.split(uniqueDecisionText).length - 1;
    assert.equal(occurrences, 1, "Original pending message body must be rendered strictly ONCE (never duplicated in a bottom card)");
    const pendingWrap = bodyEl.querySelector(".topic-pending-wrap");
    assert.ok(pendingWrap && pendingWrap.classList.contains("hidden") && pendingWrap.children.length === 0, "Bottom .topic-pending-wrap must stay hidden & empty when entries are in feed");

    // (b) Both original message bubbles embed .chat-msg-decision-wrap with option buttons & 「补充一句」 toggle
    const msg701 = bodyEl.querySelectorAll(".chat-msg").find((m) => m.dataset.entryId === "e701");
    const msg702 = bodyEl.querySelectorAll(".chat-msg").find((m) => m.dataset.entryId === "e702");
    assert.ok(msg701 && msg702, "Both original pending messages rendered in chat feed");
    const decWrap701 = msg701.querySelector(".chat-msg-decision-wrap");
    assert.ok(decWrap701, "Decision controls must be embedded directly at bottom of original bubble");
    const toggleBtn = decWrap701.querySelector(".decision-note-toggle");
    const inlineForm = decWrap701.querySelector(".decision-inline-form");
    const ta = decWrap701.querySelector(".decision-inline-ta");
    const sendBtn = decWrap701.querySelector(".decision-inline-send");
    assert.ok(toggleBtn && walkText(toggleBtn).includes("补充一句"));
    assert.equal(inlineForm.hidden, true);
    assert.equal(ta.placeholder, "补充一句…", "Placeholder must match Collie native 「补充一句…」 verbatim");
    assert.equal(sendBtn.disabled, true);

    // (c) Floating banner visibility: hidden when bubbles are inside viewport; appears when scrolled out of viewport!
    const floatBar = footEl.querySelector(".pending-float-bar");
    assert.ok(floatBar, "Compact single-line floating banner must exist in popover footer");
    msg701._rect = { left: 100, top: 150, width: 400, height: 140, right: 500, bottom: 290 };
    decWrap701._rect = { left: 100, top: 230, width: 400, height: 60, right: 500, bottom: 290 };
    const decWrap702 = msg702.querySelector(".chat-msg-decision-wrap");
    msg702._rect = { left: 100, top: 310, width: 400, height: 140, right: 500, bottom: 450 };
    decWrap702._rect = { left: 100, top: 390, width: 400, height: 60, right: 500, bottom: 450 };
    bodyEl.dispatch("scroll");
    assert.equal(floatBar.hidden, true, "Floating banner must be hidden when all pending bubbles are in viewport");

    // Scroll e701 above viewport top (bottom = 80 <= scroller.top + 8)
    decWrap701._rect = { left: 100, top: -20, width: 400, height: 100, right: 500, bottom: 80 };
    bodyEl.dispatch("scroll");
    assert.equal(floatBar.hidden, false, "Floating banner must appear when pending bubble scrolls out of viewport");
    assert.equal(walkText(floatBar), "待你拍板（1 条）· ↑ 定位去拍板");
    assert.equal(walkText(floatBar).includes(uniqueDecisionText), false, "Floating banner must NEVER duplicate body text");

    // Clicking floating banner smoothly scrolls to original bubble e701 and pulses highlight
    floatBar.dispatch("click", { isTrusted: true });
    assert.equal(msg701._scrollIntoViewCalls.length, 1);
    assert.deepEqual(msg701._scrollIntoViewCalls[0], { behavior: "smooth", block: "center" });
    assert.equal(msg701.classList.contains("msg-locate-pulse"), true);

    // (d) Open 「补充一句」 inline input, verify IME/Shift+Enter/Esc/draft/SSE preservation, then Enter submit!
    toggleBtn.dispatch("click", { isTrusted: true });
    assert.equal(toggleBtn.hidden, true);
    assert.equal(inlineForm.hidden, false);
    assert.equal(ta._focused, true);

    ta.value = "文案改掉，顺便加上单测";
    ta.dispatch("input");
    assert.equal(sendBtn.disabled, false);

    // Shift+Enter and IME Enter must NOT submit
    ta.dispatch("keydown", { key: "Enter", shiftKey: true, isTrusted: true });
    ta.dispatch("keydown", { key: "Enter", isComposing: true, isTrusted: true });
    assert.equal(sentReplies.length, 0);

    // Esc collapses back to pill with draft preserved & stops propagation (does not close popover)
    const escEv = ta.dispatch("keydown", { key: "Escape", isTrusted: true });
    assert.equal(escEv.propagationStopped, true, "Esc inside 「补充一句」 must stopPropagation so popover stays open");
    assert.equal(inlineForm.hidden, true);
    assert.equal(toggleBtn.hidden, false);
    assert.equal(toggleBtn.querySelector(".draft-dot").hidden, false, "Collapsed toggle pill must show draft dot when draft exists");

    // Re-open & verify SSE incremental refresh preserves DOM node + typed draft!
    toggleBtn.dispatch("click", { isTrusted: true });
    drw.refreshIfOpen();
    assert.equal(bodyEl.querySelectorAll(".chat-msg").find((m) => m.dataset.entryId === "e701"), msg701, "SSE refresh must reuse existing pending .chat-msg node without tearing down open 「补充一句」 input");
    assert.equal(ta.value, "文案改掉，顺便加上单测");

    // Press trusted Enter -> submits native replyDecision & transitions e701 bubble to persistent 「✓ 已补充：…」 receipt!
    ta.dispatch("keydown", { key: "Enter", isTrusted: true });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(sentReplies.length, 1);
    assert.deepEqual(sentReplies[0], {
      trusted: true,
      cardId: "e701",
      text: "文案改掉，顺便加上单测",
      topic: "Agent可视化办公室",
    });
    const settledMsg701 = bodyEl.querySelectorAll(".chat-msg").find((m) => m.dataset.entryId === "e701");
    assert.ok(settledMsg701, "Original bubble e701 stays in feed after 「补充一句」 submit");
    assert.equal(settledMsg701.querySelector(".chat-msg-decision-wrap"), null, "Inline controls replaced by receipt once resolved");
    const receipt701 = settledMsg701.querySelector(".decision-picked-bar");
    assert.ok(receipt701 && walkText(receipt701).includes("✓ 已补充：文案改掉，顺便加上单测"));
    // And floating banner is now hidden since e701 is settled and e702 is in viewport!
    assert.equal(floatBar.hidden, true);

    // (e) Click option 1 on e702 -> submits native pickDecision & persists 「✓ 已选择：方案甲」 on original bubble!
    const optBtn0 = bodyEl.querySelectorAll(".chat-msg").find((m) => m.dataset.entryId === "e702").querySelector(".decision-opt-btn");
    optBtn0.dispatch("click", { isTrusted: true });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(sentPicks.length, 1);
    assert.deepEqual(sentPicks[0], {
      trusted: true,
      cardId: "e702",
      idx: 0,
      label: "方案甲",
      topic: "Agent可视化办公室",
    });
    const settledMsg702 = bodyEl.querySelectorAll(".chat-msg").find((m) => m.dataset.entryId === "e702");
    const receipt702 = settledMsg702.querySelector(".decision-picked-bar");
    assert.ok(receipt702 && walkText(receipt702).includes("✓ 已选择：方案甲"));

    // Verify CSS rules exist for inline decision controls & floating banner
    const cssSrc = fs.readFileSync(path.resolve(baseDir, "../static/style.css"), "utf-8");
    assert.ok(cssSrc.includes(".chat-msg-decision-wrap") && cssSrc.includes(".decision-note-toggle") && cssSrc.includes(".decision-inline-form") && cssSrc.includes(".pending-float-bar"));
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.requestAnimationFrame = prevRaf;
  }
});

test("R27: Whistle composer aligns with Collie native #super-composer (.cbox + .cbar + collapsible dispatch pill), auto-focuses on open & keeps image paste/pick", async () => {
  const baseDir = path.dirname(fileURLToPath(import.meta.url));

  // 1. Pure helper: formatWhistleDispatchPill matches Collie native updateDispatchBar copy
  const defCollapsed = drawer.formatWhistleDispatchPill({
    expanded: false,
    defaultMachineId: "hub",
    machineId: "hub",
    machineName: "devbox_2.1",
    kind: "",
    topic: "",
  });
  assert.equal(defCollapsed.hasOverride, false);
  assert.equal(defCollapsed.label, "派活 · 默认");

  const defExpanded = drawer.formatWhistleDispatchPill({
    expanded: true,
    defaultMachineId: "hub",
    machineId: "hub",
    kind: "",
    topic: "",
  });
  assert.equal(defExpanded.label, "派活");

  const ovCollapsed = drawer.formatWhistleDispatchPill({
    expanded: false,
    defaultMachineId: "hub",
    machineId: "gpu-box",
    machineName: "GPU节点",
    kind: "codex",
    topic: "性能压测",
  });
  assert.equal(ovCollapsed.hasOverride, true);
  assert.equal(ovCollapsed.label, "本次 · GPU节点 · Codex · #性能压测");

  const ovExpanded = drawer.formatWhistleDispatchPill({
    expanded: true,
    defaultMachineId: "hub",
    machineId: "hub",
    kind: "claude",
    topic: "",
  });
  assert.equal(ovExpanded.hasOverride, true);
  assert.equal(ovExpanded.label, "本次派活");

  // 2. Full DOM lifecycle for Whistle Popover ("发起新话题" default tab)
  const makeClassList = (init = []) => {
    const set = new Set(init);
    return {
      add: (...cs) => cs.forEach((c) => set.add(c)),
      remove: (...cs) => cs.forEach((c) => set.delete(c)),
      toggle: (c, force) => {
        if (force === undefined) { if (set.has(c)) { set.delete(c); return false; } set.add(c); return true; }
        if (force) set.add(c); else set.delete(c);
        return Boolean(force);
      },
      contains: (c) => set.has(c),
    };
  };
  const walkAll = (n, out = []) => {
    if (!n) return out;
    out.push(n);
    for (const c of n.children || []) walkAll(c, out);
    return out;
  };
  const walkText = (n) => {
    if (!n) return "";
    let out = n.textContent || "";
    for (const c of n.children || []) out += walkText(c);
    return out;
  };
  const matchesSimpleSel = (n, sel) => {
    if (!n || !n.tagName) return false;
    return sel.split(",").some((part) => {
      const p = part.trim();
      if (!p) return false;
      const clsMatches = [...p.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map((m) => m[1]);
      const tagMatch = p.match(/^([a-zA-Z0-9]+)/);
      if (tagMatch && n.tagName.toLowerCase() !== tagMatch[1].toLowerCase()) return false;
      for (const c of clsMatches) {
        if (!n.classList || !n.classList.contains(c)) return false;
      }
      return true;
    });
  };
  let activeEl = null;
  const makeNode = (tag = "div") => {
    const listeners = new Map();
    const attrs = new Map();
    let _cls = "";
    const cl = makeClassList();
    const node = {
      tagName: tag.toUpperCase(),
      get className() { return _cls; },
      set className(v) {
        _cls = String(v || "");
        for (const c of _cls.split(/\s+/).filter(Boolean)) cl.add(c);
      },
      classList: cl,
      dataset: {},
      style: {},
      children: [],
      textContent: "",
      value: "",
      hidden: false,
      disabled: false,
      scrollHeight: 48,
      offsetWidth: 420,
      offsetHeight: 520,
      parentElement: null,
      _focusCount: 0,
      append(...items) {
        for (const it of items) {
          if (it && typeof it === "object") {
            if (it._isFrag) {
              for (const ch of it.children) { ch.parentNode = node; ch.parentElement = node; node.children.push(ch); }
            } else {
              it.parentNode = node;
              it.parentElement = node;
              node.children.push(it);
            }
          }
        }
      },
      appendChild(it) {
        this.append(it);
        if (node.tagName === "SELECT" && it && it.tagName === "OPTION") {
          if (it.selected || node.children.length === 1) node.value = it.value;
        }
        return it;
      },
      replaceChildren(...items) { node.children = []; node.append(...items); },
      addEventListener(evt, fn) {
        if (!listeners.has(evt)) listeners.set(evt, []);
        listeners.get(evt).push(fn);
      },
      dispatch(evt, payload = {}) {
        const e = {
          defaultPrevented: false,
          propagationStopped: false,
          preventDefault() { this.defaultPrevented = true; },
          stopPropagation() { this.propagationStopped = true; },
          ...payload,
        };
        for (const fn of (listeners.get(evt) || [])) fn(e);
        return e;
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      removeAttribute(k) { attrs.delete(k); },
      querySelector(sel) {
        return walkAll(node).slice(1).find((c) => matchesSimpleSel(c, sel)) || null;
      },
      querySelectorAll(sel) {
        return walkAll(node).slice(1).filter((c) => matchesSimpleSel(c, sel));
      },
      getBoundingClientRect() { return { left: 0, top: 0, width: 1280, height: 800, right: 1280, bottom: 800 }; },
      focus() { node._focusCount += 1; activeEl = node; },
      click() { node._clicked = true; },
      contains(other) { return walkAll(node).includes(other); },
    };
    return node;
  };

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCreateObjUrl = URL.createObjectURL;
  const prevRevokeObjUrl = URL.revokeObjectURL;
  const rafQueue = [];
  globalThis.document = {
    body: makeNode("body"),
    get activeElement() { return activeEl; },
    createElement: (t) => makeNode(t),
    createElementNS: (_ns, t) => makeNode(t),
    createTextNode: (t) => ({ tagName: "#TEXT", textContent: String(t ?? ""), children: [] }),
    createDocumentFragment: () => { const f = makeNode("#FRAGMENT"); f._isFrag = true; return f; },
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.window = { innerWidth: 1280, innerHeight: 800, addEventListener() {} };
  globalThis.requestAnimationFrame = (fn) => { rafQueue.push(fn); return rafQueue.length; };
  URL.createObjectURL = () => "blob:mock-whistle-img";
  URL.revokeObjectURL = () => {};

  try {
    const live = store.createLiveStore({
      storage: { getItem: () => null, setItem() {} },
    });
    live.state.stateSnap = {
      agents: [],
      machines: [
        { id: "hub", name: "devbox_2.1", local: true, online: true },
        { id: "gpu-2", name: "gpu-node", local: false, online: true },
      ],
    };
    live.state.identitySnap = { assistant_name: "Bingo" };
    live.state.superSnap = {
      router: { alive: true, status: "idle", kind: "agy", model: "gemini-4-neon" },
      topics: [],
      pending: [],
      entries: [],
      workers: [],
    };
    live.recompute("init-r27");

    const stage = makeNode("div");
    const root = makeNode("div");
    root.parentElement = stage;
    const bodyEl = makeNode("div");
    const footEl = makeNode("div");
    const whistleSent = [];
    const uploaded = [];

    const SettingsMod = require("../static/settings.js");
    const testSettings = SettingsMod.createSettingsManager({ storage: null });
    const drwWithSettings = drawer.createDrawer({
      root,
      arrowEl: makeNode("div"),
      titleEl: makeNode("h2"),
      subEl: makeNode("div"),
      extraEl: makeNode("span"),
      bodyEl,
      footEl,
      widenBtn: makeNode("button"),
      closeBtn: makeNode("button"),
      storage: { getItem: () => null, setItem() {} },
      store: live,
      settings: testSettings,
      actions: {
        whistleSay: async (ev, params) => {
          whistleSent.push({ trusted: Boolean(ev && ev.isTrusted), ...params });
          return { entry: "e901" };
        },
        uploadFile: async (_blob, name) => {
          uploaded.push(name);
          return { path: `/tmp/uploads/${name}`, name, size: 128 };
        },
      },
      toast: () => {},
    });

    // Open whistle popover (default tab: say — minimal bottom-center single input box)
    drwWithSettings.open("whistle", "", { tab: "say" });

    const cbox = bodyEl.querySelector(".whistle-cbox");
    const ta = bodyEl.querySelector(".whistle-textarea");
    const attachBtn = bodyEl.querySelector(".whistle-attach-btn");
    const closeInlineBtn = bodyEl.querySelector(".whistle-close-btn");
    const sendBtn = bodyEl.querySelector(".whistle-send-btn");
    assert.ok(cbox && ta && attachBtn && closeInlineBtn && sendBtn, "Minimal single-input .whistle-cbox/.whistle-cbar structure must render");
    const dispatchPill = bodyEl.querySelector(".whistle-dispatch-pill");
    const dispatchControls = bodyEl.querySelector(".whistle-dispatch-controls");
    assert.ok(dispatchPill, "Collie-aligned 派活 · 默认 pill must render in whistle .cbar");
    assert.equal(dispatchPill.getAttribute("aria-expanded"), "false", "Dispatch controls start collapsed by default");
    assert.ok(dispatchControls && dispatchControls.hidden === true, "Dispatch controls hidden until toggled");
    assert.equal(bodyEl.querySelector(".tab-btn"), null, "Mode switch tabs must be removed from whistle composer");
    assert.equal(bodyEl.querySelector("details"), null, "Topic count / recent entries collapsibles must be removed");
    assert.equal(root.dataset.placement, "bottom-center", "Whistle popover must be fixed at bottom-center");

    // (a) Simplified layout: NO verbose labels or config clutter
    const allText = walkText(bodyEl);
    assert.equal(allText.includes("话题名称（可选，留空由 Collie 自动归类）"), false, "Verbose topic label must be removed");
    assert.equal(allText.includes("偏好引擎（可选）"), false, "Verbose engine label must be removed");
    assert.equal(allText.includes("新话题内容（支持 Ctrl/Cmd+V 粘贴图片）"), false, "Verbose task label must be removed");
    assert.equal(allText.includes("全部话题"), false, "All-topics count collapsible must be removed");
    assert.equal(ta.placeholder, "告诉 Bingo 你要做什么…");

    // (b) Auto-focus immediately on open!
    assert.equal(activeEl, ta, "Opening whistle popover must auto-focus the main composer textarea immediately");
    assert.ok(ta._focusCount >= 1);

    // (c) Direct type + Enter submits immediately with clean defaults (no forced machine/kind/topic)
    assert.equal(sendBtn.disabled, true);
    ta.value = "帮我查一下线上告警";
    ta.dispatch("input");
    assert.equal(sendBtn.disabled, false);

    // Shift+Enter and IME Enter do NOT submit
    ta.dispatch("keydown", { key: "Enter", shiftKey: true, isTrusted: true });
    ta.dispatch("keydown", { key: "Enter", isComposing: true, isTrusted: true });
    assert.equal(whistleSent.length, 0);

    ta.dispatch("keydown", { key: "Enter", isTrusted: true });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(whistleSent.length, 1);
    assert.equal(whistleSent[0].trusted, true);
    assert.equal(whistleSent[0].text, "帮我查一下线上告警");
    assert.equal(whistleSent[0].machine, "");
    assert.equal(whistleSent[0].kind, "");
    assert.equal(whistleSent[0].topic, "");
    assert.equal(ta.value, "");
    assert.equal(activeEl, ta, "Focus remains in textarea after send");

    // (d) System Settings defaultDispatchMachine & defaultDispatchKind flow seamlessly into whistleSay!
    testSettings.set("defaultDispatchMachine", "gpu-2");
    testSettings.set("defaultDispatchKind", "codex");
    drwWithSettings.open("whistle", "", { tab: "say", topic: "压测排查" });
    const ta2 = bodyEl.querySelector(".whistle-textarea");
    const sendBtn2 = bodyEl.querySelector(".whistle-send-btn");
    ta2.value = "跑一轮吞吐回归";
    ta2.dispatch("input");
    ta2.dispatch("keydown", { key: "Enter", isTrusted: true });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(whistleSent.length, 2);
    assert.equal(whistleSent[1].machine, "gpu-2");
    assert.equal(whistleSent[1].kind, "codex");
    assert.equal(whistleSent[1].topic, "压测排查");

    // Resetting settings restores clean defaults
    testSettings.reset();

    // (e) Image paste & attach button still work cleanly
    const fakeImg = { name: "screen.png", type: "image/png" };
    ta2.dispatch("paste", {
      clipboardData: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => fakeImg }],
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(uploaded, ["screen.png"]);
    assert.equal(sendBtn2.disabled, false, "Image attachment alone enables send button");

    const formEl = bodyEl.querySelector(".whistle-composer");
    assert.equal(formEl.tagName, "DIV", "whistle composer is a div group, not a form");
    sendBtn2.dispatch("click", { isTrusted: true });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(whistleSent.length, 3);
    assert.equal(whistleSent[2].files.length, 1);
    assert.equal(whistleSent[2].files[0].path, "/tmp/uploads/screen.png");

    // Verify CSS styles for minimal bottom-center whistle composer exist
    const cssSrc = fs.readFileSync(path.resolve(baseDir, "../static/style.css"), "utf-8");
    assert.ok(cssSrc.includes(".whistle-cbox") && cssSrc.includes(".whistle-cbar") && cssSrc.includes(".whistle-close-btn") && cssSrc.includes(".whistle-send-btn") && cssSrc.includes(".popover.popover-whistle-say"));
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.requestAnimationFrame = prevRaf;
    URL.createObjectURL = prevCreateObjUrl;
    URL.revokeObjectURL = prevRevokeObjUrl;
  }
});

test("R28: Unified Wind Coupling (windmill, grass/flowers, trees, clouds, sparse leaves), CSS vars & Eco/reduced-motion pause", () => {
  const baseDir = path.dirname(fileURLToPath(import.meta.url));

  // 1. Continuous monotonic wind coupling across calm -> breeze -> fresh -> strong -> gale
  const w0 = weather.computeWindCoupling(0);
  const w2 = weather.computeWindCoupling(2);
  const w9 = weather.computeWindCoupling(9);
  const w15 = weather.computeWindCoupling(15);
  const w22 = weather.computeWindCoupling(22);
  const w36 = weather.computeWindCoupling(36);
  const w55 = weather.computeWindCoupling(55);

  assert.equal(w0.windTier, "calm");
  assert.equal(w0.windmillSpeedMul, 0, "Dead calm (0 km/h) must stop windmill cleanly");
  assert.equal(w0.treeAmp, 0, "Dead calm must keep tree canopies still");
  assert.equal(w0.leafRate, 0, "Low wind must not spawn blowing leaves");

  assert.equal(w2.windTier, "calm");
  assert.ok(w2.treeAmp < 0.12, "2 km/h calm keeps tree motion minimal");
  assert.equal(w2.leafRate, 0);

  assert.equal(w9.windTier, "breeze");
  assert.ok(w9.treeAmp >= 0.30, "9 km/h everyday breeze must visibly sway tree canopies");
  assert.equal(w9.leafRate, 0, "Breeze (<20 km/h) must not spawn blowing leaves");

  assert.equal(w15.windTier, "fresh");
  assert.equal(w15.leafRate, 0, "15 km/h (<20 km/h) must not spawn blowing leaves");

  assert.equal(w22.windTier, "fresh");
  assert.ok(w22.leafRate > 0 && w22.leafRate < 0.3, "22 km/h begins sparse leaf drift");

  assert.equal(w36.windTier, "strong");
  assert.ok(w36.leafRate > 0.5 && w36.leafRate <= 1);
  assert.equal(w55.windTier, "gale");

  // Strict monotonicity across key wind speeds
  const seq = [w0, w2, w9, w15, w22, w36, w55];
  for (let i = 1; i < seq.length; i++) {
    assert.ok(seq[i].windmillSpeedMul >= seq[i - 1].windmillSpeedMul, "windmillSpeedMul must be monotonic");
    assert.ok(seq[i].grassAmp >= seq[i - 1].grassAmp, "grassAmp must be monotonic");
    assert.ok(seq[i].grassLean >= seq[i - 1].grassLean, "grassLean must be monotonic");
    assert.ok(seq[i].grassFreq >= seq[i - 1].grassFreq, "grassFreq must be monotonic");
    assert.ok(seq[i].treeAmp >= seq[i - 1].treeAmp, "treeAmp must be monotonic");
    assert.ok(seq[i].cloudDriftMul >= seq[i - 1].cloudDriftMul, "cloudDriftMul must be monotonic");
  }
  assert.ok(w36.windmillSpeedMul > w15.windmillSpeedMul && w15.windmillSpeedMul > w2.windmillSpeedMul);
  assert.ok(w36.grassAmp > w15.grassAmp && w15.grassAmp > w2.grassAmp);
  assert.ok(w36.treeAmp > w15.treeAmp && w15.treeAmp > w2.treeAmp);

  // 2. CSS custom properties reflect active wind tier and freeze cleanly when paused (Eco Mode / reduced-motion)
  const cssCalm = weather.computeWindCssVars(w2, false);
  const cssFresh = weather.computeWindCssVars(w15, false);
  const cssStrong = weather.computeWindCssVars(w36, false);
  const cssPaused = weather.computeWindCssVars(w36, true);

  assert.equal(cssCalm.vars["--wind-play-state"], "running");
  assert.equal(cssFresh.vars["--wind-play-state"], "running");
  assert.equal(cssStrong.vars["--wind-play-state"], "running");
  assert.ok(parseFloat(cssStrong.vars["--wind-duration"]) < parseFloat(cssFresh.vars["--wind-duration"]));
  assert.ok(parseFloat(cssFresh.vars["--wind-duration"]) < parseFloat(cssCalm.vars["--wind-duration"]));
  assert.ok(parseFloat(cssStrong.vars["--wind-amp"]) > parseFloat(cssFresh.vars["--wind-amp"]));
  assert.ok(parseFloat(cssStrong.vars["--wind-lean"]) > parseFloat(cssCalm.vars["--wind-lean"]));
  assert.ok(parseFloat(cssStrong.vars["--wind-windmill-duration"]) < parseFloat(cssCalm.vars["--wind-windmill-duration"]));

  assert.equal(cssPaused.paused, true);
  assert.equal(cssPaused.vars["--wind-play-state"], "paused");
  assert.equal(cssPaused.vars["--wind-duration"], "0s");
  assert.equal(cssPaused.vars["--wind-amp"], "0deg");
  assert.equal(cssPaused.vars["--wind-lean"], "0deg");
  assert.equal(cssPaused.vars["--wind-tree-amp"], "0deg");
  assert.equal(cssPaused.vars["--wind-windmill-duration"], "0s");

  // 3. WeatherEngine setWindOverride smoothly transitions & restores live /api/environment wind
  const eng = weather.createWeatherEngine("auto");
  eng.setEnvironment({
    time: { period: "day", period_label: "白天" },
    weather: { condition: "clear", label: "晴朗", wind_speed_kmh: 12, intensity: 0.4 },
  });
  let st = eng.snap({ theme: "light" });
  assert.equal(st.windKmh, 12);
  assert.equal(st.windTier, "breeze");

  eng.setWindOverride(36);
  // Smooth step should move partially without jumping instantaneously
  const mid = eng.step(0.08, { theme: "light" });
  assert.ok(mid.windKmh > 12 && mid.windKmh < 36, "Wind override must ramp smoothly without jump");
  st = eng.snap({ theme: "light" });
  assert.equal(st.windKmh, 36);
  assert.equal(st.windTier, "strong");
  assert.equal(st.windOverrideKmh, 36);

  eng.setWindOverride(null);
  st = eng.snap({ theme: "light" });
  assert.equal(st.windKmh, 12, "Clearing wind override must restore live environment wind");
  assert.equal(st.windOverrideKmh, null);

  // 4. Leaf particle kind is registered inside strict MAX_ECO_PARTICLES budget
  assert.ok(creatures.ECO_KINDS.has("leaf"), "leaf must be tracked in ECO_KINDS");
  assert.ok(Array.isArray(weather.WIND_PREVIEW_OPTIONS) && weather.WIND_PREVIEW_OPTIONS.length === 4);

  // 5. Static HTML/CSS/JS integrity checks (wind preview grid, CSS vars, Eco/reduced-motion rules)
  const htmlSrc = fs.readFileSync(path.resolve(baseDir, "../static/index.html"), "utf-8");
  const cssSrc = fs.readFileSync(path.resolve(baseDir, "../static/style.css"), "utf-8");
  const rendererSrc = fs.readFileSync(path.resolve(baseDir, "../static/renderer.js"), "utf-8");
  assert.ok(htmlSrc.includes('id="wp-wind-grid"') && htmlSrc.includes('id="wp-clear-wind"'));
  assert.ok(cssSrc.includes("--wind-duration") && cssSrc.includes("--wind-amp") && cssSrc.includes("--wind-lean") && cssSrc.includes(':root[data-eco-mode="1"]'));
  assert.ok(rendererSrc.includes("drawWindGrassLayer") && rendererSrc.includes("drawWindTreesLayer") && rendererSrc.includes("isWindAnimActive"));
});

test("R29: Cloudless backdrops + pixel-accurate mountain/tree foreground occlusion matte + multi-variant watercolor clouds", () => {
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const assetsDir = path.resolve(baseDir, "../static/assets");
  const rendererSrc = fs.readFileSync(path.resolve(baseDir, "../static/renderer.js"), "utf-8");

  // 1. Both day & night foreground occlusion masks are registered in SpritesMod and exist on disk
  assert.equal(sprites.BACKDROP_PATHS.fgMaskDay, "./assets/backdrop-fg-mask-day.webp");
  assert.equal(sprites.BACKDROP_PATHS.fgMaskNight, "./assets/backdrop-fg-mask-night.webp");
  assert.ok(fs.existsSync(path.join(assetsDir, "backdrop-day.webp")), "backdrop-day.webp must exist");
  assert.ok(fs.existsSync(path.join(assetsDir, "backdrop-night.webp")), "backdrop-night.webp must exist");
  assert.ok(fs.existsSync(path.join(assetsDir, "backdrop-fg-mask-day.webp")), "backdrop-fg-mask-day.webp must exist");
  assert.ok(fs.existsSync(path.join(assetsDir, "backdrop-fg-mask-night.webp")), "backdrop-fg-mask-night.webp must exist");

  // 2. Renderer uses pixel-accurate foreground occlusion matte (not rough polygon clip) & multi-variant watercolor clouds
  assert.ok(rendererSrc.includes("rebuildSkyForegroundCache"), "renderer must build weather-tinted sky foreground occlusion cache");
  assert.ok(rendererSrc.includes("SKY_OCCLUSION_WORLD_H"), "renderer must composite sky foreground occlusion strip");
  assert.ok(rendererSrc.includes("CLOUD_SHAPES") && rendererSrc.includes("CLOUD_PALETTES") && rendererSrc.includes("resolveCloudPaletteMode"));
  assert.ok(!rendererSrc.includes("Exact distant open-sky clip path"), "legacy hardcoded polygon clip hack must be removed");
});

test("R30: Extensible skin registry, Chinese Shan Shui full asset set, hot-swap asset bank & appearance persistence", async () => {
  const vm = await import("node:vm");
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const staticDir = path.resolve(baseDir, "../static");

  // 1. Extensible built-in skin registry defaults & fallback safety (2 original built-in skins: pasture, shanshui)
  sprites.unregisterExternalSkins();
  assert.equal(sprites.DEFAULT_SKIN_ID, "pasture");
  assert.deepEqual(sprites.SKIN_ORDER, ["pasture", "shanshui"]);
  assert.equal(sprites.resolveSkinId("shanshui"), "shanshui");
  assert.equal(sprites.resolveSkinId("SHANSHUI"), "shanshui");
  assert.equal(sprites.resolveSkinId("nonexistent"), "pasture");
  assert.equal(sprites.resolveSkinId(null), "pasture");
  const skinList = sprites.listSkins();
  assert.equal(skinList.length, 2);
  assert.equal(skinList[0].id, "pasture");
  assert.equal(skinList[1].id, "shanshui");

  // 2. Every registered backdrop, fg-mask & sprite file for every built-in skin exists on disk and is non-empty
  for (const sk of skinList) {
    for (const [k, rel] of Object.entries(sk.backdrops)) {
      if (!rel) continue;
      const full = path.resolve(staticDir, rel);
      assert.ok(fs.existsSync(full), `Missing ${sk.id} backdrop ${k}: ${rel}`);
      assert.ok(fs.statSync(full).size > 500, `Empty ${sk.id} backdrop ${k}: ${rel}`);
    }
    for (const [k, rel] of Object.entries(sk.sprites)) {
      const full = path.resolve(staticDir, rel);
      assert.ok(fs.existsSync(full), `Missing ${sk.id} sprite ${k}: ${rel}`);
      assert.ok(fs.statSync(full).size > 500, `Empty ${sk.id} sprite ${k}: ${rel}`);
    }
  }

  // 3. AssetBank hot-switches cleanly between pasture and shanshui with distinct paths, palettes & mineral coat filters
  let lastUpdateKey = "";
  const bank = sprites.createAssetBank((key) => { lastUpdateKey = key; }, "pasture");
  assert.equal(bank.getSkinId(), "pasture");
  assert.equal(bank.resolvePath("backdrop-day"), "./assets/backdrop-day.webp");
  assert.equal(bank.resolvePath("sheep-sheet"), "./assets/sprites/sheep-sheet.webp");
  assert.equal(bank.getPalette("light").plaqueBg, sprites.UI_PALETTES.light.plaqueBg);

  bank.setSkin("shanshui");
  assert.equal(bank.getSkinId(), "shanshui");
  assert.equal(lastUpdateKey, "__skin__");
  assert.equal(bank.resolvePath("backdrop-day"), "./assets/skins/shanshui/backdrop-day.webp");
  assert.equal(bank.resolvePath("backdrop-night"), "./assets/skins/shanshui/backdrop-night.webp");
  assert.equal(bank.resolvePath("backdrop-fg-mask-day"), "./assets/skins/shanshui/backdrop-fg-mask-day.webp");
  assert.equal(bank.resolvePath("backdrop-fg-mask-night"), "./assets/skins/shanshui/backdrop-fg-mask-night.webp");
  assert.equal(bank.resolvePath("sheep-sheet"), "./assets/skins/shanshui/sprites/sheep-sheet.webp");
  assert.equal(bank.resolvePath("collie-sheet"), "./assets/skins/shanshui/sprites/collie-sheet.webp");
  assert.equal(bank.resolvePath("husky-sheet"), "./assets/skins/shanshui/sprites/husky-sheet.webp");
  assert.equal(bank.resolvePath("windmill-blades"), "./assets/skins/shanshui/sprites/windmill-blades.webp");
  assert.equal(bank.resolvePath("mailbox-up"), "./assets/skins/shanshui/sprites/mailbox-up.webp");
  assert.equal(bank.getPalette("light").plaqueBg, sprites.SHANSHUI_UI_PALETTES.light.plaqueBg);
  assert.equal(bank.getPalette("dark").plaqueBg, sprites.SHANSHUI_UI_PALETTES.dark.plaqueBg);
  assert.notEqual(
    sprites.getCoatConfig("shiba", "shanshui").filter,
    sprites.getCoatConfig("shiba", "pasture").filter,
    "shanshui must supply muted mineral-pigment coat filter variant"
  );

  // Switch back to pasture -> 100% restored
  bank.setSkin("pasture");
  assert.equal(bank.getSkinId(), "pasture");
  assert.equal(bank.resolvePath("backdrop-day"), "./assets/backdrop-day.webp");
  assert.equal(bank.getPalette("light").plaqueBg, sprites.UI_PALETTES.light.plaqueBg);

  // 4. appearance.js skin switching & localStorage persistence across reload (with zero data-skin leak for pasture)
  const appearanceSrc = fs.readFileSync(path.join(staticDir, "appearance.js"), "utf-8");
  const storageMap = new Map();
  const makeAppearanceEnv = () => {
    const attrs = new Map();
    const cssProps = new Map();
    const events = [];
    const docEl = {
      style: {
        setProperty: (k, v) => cssProps.set(k, String(v)),
        removeProperty: (k) => cssProps.delete(k),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      removeAttribute: (k) => attrs.delete(k),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    };
    const sandbox = {
      URLSearchParams,
      location: { pathname: "/", search: "" },
      localStorage: {
        getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
        setItem: (k, v) => storageMap.set(k, String(v)),
        removeItem: (k) => storageMap.delete(k),
      },
      document: {
        documentElement: docEl,
        hidden: false,
        querySelector: () => null,
        addEventListener: () => {},
      },
      CustomEvent: class CustomEvent {
        constructor(type, init) { this.type = type; this.detail = init?.detail; }
      },
      matchMedia: () => ({ matches: false, addEventListener: () => {} }),
      addEventListener: () => {},
      dispatchEvent: (ev) => events.push(ev),
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    sandbox.top = sandbox;
    vm.runInNewContext(appearanceSrc, sandbox);
    return { api: sandbox.ColliePastureAppearance, attrs, cssProps, events };
  };

  // Initial load: default pasture, no data-skin attribute
  const env1 = makeAppearanceEnv();
  assert.equal(env1.api.getSkin(), "pasture");
  assert.equal(env1.attrs.get("data-skin"), undefined);

  // Switch to shanshui -> persisted + data-skin="shanshui" + event emitted
  const afterShanshui = env1.api.setSkin("shanshui");
  assert.equal(afterShanshui.skin, "shanshui");
  assert.equal(storageMap.get("collie.pasture.skin"), "shanshui");
  assert.equal(env1.attrs.get("data-skin"), "shanshui");
  assert.ok(env1.events.some((e) => e.type === "collie:skin" && e.detail.skin === "shanshui"));

  // Fresh reload reads persisted shanshui skin before first paint & cycleSkin returns to pasture
  const env2 = makeAppearanceEnv();
  assert.equal(env2.api.getSkin(), "shanshui");
  assert.equal(env2.attrs.get("data-skin"), "shanshui");
  assert.equal(env2.api.cycleSkin().skin, "pasture");

  // Switch back to pasture -> removes data-skin cleanly & persists pasture
  env2.api.setSkin("pasture");
  assert.equal(env2.api.getSkin(), "pasture");
  assert.equal(storageMap.get("collie.pasture.skin"), "pasture");
  assert.equal(env2.attrs.get("data-skin"), undefined);

  // Corrupted storage value falls back safely to pasture
  storageMap.set("collie.pasture.skin", "unknown_broken_skin");
  const env3 = makeAppearanceEnv();
  assert.equal(env3.api.getSkin(), "pasture");
  assert.equal(env3.attrs.get("data-skin"), undefined);

  // 5. HTML/CSS/JS integrity & zero astral emoji across skin UI
  const emojiRe = /[\u{1F000}-\u{1FAFF}]/u;
  const htmlSrc = fs.readFileSync(path.join(staticDir, "index.html"), "utf-8");
  const cssSrc = fs.readFileSync(path.join(staticDir, "style.css"), "utf-8");
  const spritesSrc = fs.readFileSync(path.join(staticDir, "sprites.js"), "utf-8");
  assert.equal(emojiRe.test(spritesSrc), false, "sprites.js must not contain astral emoji");
  assert.equal(emojiRe.test(appearanceSrc), false, "appearance.js must not contain astral emoji");
  assert.ok(htmlSrc.includes('id="btn-skin"') && htmlSrc.includes('id="skin-popover"') && htmlSrc.includes('id="skin-list"'));
  assert.ok(!htmlSrc.includes("style="), "index.html must remain 100% free of inline styles for strict CSP");
  assert.ok(cssSrc.includes(':root[data-skin="shanshui"]') && cssSrc.includes(':root[data-skin="shanshui"][data-theme="dark"]'));
});

test("R31: Pending/approval Topic Sheep replaces flag with `!` corner badge matching unread style across skins & day/night", () => {
  const staticDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "static");
  const creaturesSrc = fs.readFileSync(path.join(staticDir, "creatures.js"), "utf-8");
  const rendererSrc = fs.readFileSync(path.join(staticDir, "renderer.js"), "utf-8");
  const spritesSrc = fs.readFileSync(path.join(staticDir, "sprites.js"), "utf-8");

  // 1. Flag drawing and obsolete flag scene tokens are completely removed
  assert.equal(creaturesSrc.includes("drawAmberFlag"), false, "drawAmberFlag must be completely removed from creatures.js");
  assert.equal(spritesSrc.includes("flagColor"), false, "flagColor must be removed from sprites.js");
  assert.equal(spritesSrc.includes("flagPoleColor"), false, "flagPoleColor must be removed from sprites.js");
  for (const skinId of ["pasture", "shanshui"]) {
    const skin = sprites.getSkinConfig(skinId);
    assert.equal(skin.scene.flagColor, undefined, `${skinId} scene must not define flagColor`);
    assert.equal(skin.scene.flagPoleColor, undefined, `${skinId} scene must not define flagPoleColor`);
    for (const mode of ["light", "dark"]) {
      const pal = skin.palettes[mode];
      assert.ok(pal.pendingBadgeBg, `${skinId}.${mode} palette must define pendingBadgeBg`);
      assert.ok(pal.unreadBadgeBg, `${skinId}.${mode} palette must define unreadBadgeBg`);
      assert.ok(pal.badgeStroke, `${skinId}.${mode} palette must define badgeStroke`);
      assert.notEqual(
        pal.pendingBadgeBg.toLowerCase(),
        pal.unreadBadgeBg.toLowerCase(),
        `${skinId}.${mode} pending badge color must be visually distinct from unread badge color`
      );
    }
  }

  // 2. drawTopicSheep in attention pose draws NO flag pole/cloth/text and keeps normal topY height
  const ops = [];
  const mockCtx = {
    save() {},
    restore() {},
    translate() {},
    scale() {},
    rotate() {},
    beginPath() {},
    closePath() {},
    arc() {},
    ellipse() {},
    moveTo() {},
    lineTo() {},
    quadraticCurveTo(...args) { ops.push({ op: "quadraticCurveTo", args }); },
    fill() {},
    stroke() {},
    drawImage(...args) { ops.push({ op: "drawImage", args }); },
    fillText(...args) { ops.push({ op: "fillText", args }); },
    createRadialGradient() { return { addColorStop() {} }; },
  };
  const fakeSheet = { naturalWidth: 1024, naturalHeight: 512, width: 1024, height: 512 };
  const mockAssets = {
    getBakedImage: () => fakeSheet,
    getSkinConfig: () => sprites.getSkinConfig("shanshui"),
  };
  const attnGeom = creatures.drawTopicSheep(mockCtx, {
    x: 500, y: 600, scale: 1, dir: "SE", pose: "attention",
    gaitFrame: 0, clock: 1.5, phase: 0, assets: mockAssets,
    nightAlpha: 0, attentionCount: 2, showClock: false,
  });
  const walkGeom = creatures.drawTopicSheep(mockCtx, {
    x: 500, y: 600, scale: 1, dir: "SE", pose: "walk",
    gaitFrame: 0, clock: 1.5, phase: 0, assets: mockAssets,
    nightAlpha: 0, attentionCount: 0, showClock: false,
  });
  assert.equal(ops.some((o) => o.op === "quadraticCurveTo"), false, "attention sheep must not draw flag cloth curves");
  assert.equal(ops.some((o) => o.op === "fillText"), false, "attention sheep must not draw flag text inside drawTopicSheep");
  assert.equal(attnGeom.topY, walkGeom.topY, "attention sheep topY must match standing/walking sheep without extra flag clearance");

  // 3. computeTopicCornerBadges: pending-only, unread-only, coexistence (zero overlap), and empty state
  const pastureLight = sprites.getSkinConfig("pasture").palettes.light;
  const shanshuiDark = sprites.getSkinConfig("shanshui").palettes.dark;

  assert.deepEqual(
    rendererMod.computeTopicCornerBadges({ anchorX: 200, anchorY: 100, hasPending: false, unreadCount: 0, pal: pastureLight }),
    []
  );

  // Pending only -> single circular `!` badge at exact top-right corner
  const pendingOnly = rendererMod.computeTopicCornerBadges({
    anchorX: 200, anchorY: 100, hasPending: true, unreadCount: 0, pal: pastureLight,
  });
  assert.equal(pendingOnly.length, 1);
  assert.equal(pendingOnly[0].kind, "pending");
  assert.equal(pendingOnly[0].shape, "circle");
  assert.equal(pendingOnly[0].text, "!");
  assert.equal(pendingOnly[0].x, 200);
  assert.equal(pendingOnly[0].y, 100);
  assert.equal(pendingOnly[0].r, 8);
  assert.equal(pendingOnly[0].fill, pastureLight.pendingBadgeBg);
  assert.equal(pendingOnly[0].stroke, pastureLight.badgeStroke);

  // Unread only -> preserves original red dot (1) and count pill (2+, 9+)
  const unread1 = rendererMod.computeTopicCornerBadges({
    anchorX: 200, anchorY: 100, hasPending: false, unreadCount: 1, pal: pastureLight,
  });
  assert.equal(unread1.length, 1);
  assert.equal(unread1[0].kind, "unread");
  assert.equal(unread1[0].shape, "circle");
  assert.equal(unread1[0].text, "");
  assert.equal(unread1[0].x, 200);
  assert.equal(unread1[0].r, 5.4);

  const unread12 = rendererMod.computeTopicCornerBadges({
    anchorX: 200, anchorY: 100, hasPending: false, unreadCount: 12, pal: shanshuiDark,
  });
  assert.equal(unread12.length, 1);
  assert.equal(unread12[0].kind, "unread");
  assert.equal(unread12[0].shape, "pill");
  assert.equal(unread12[0].text, "9+");
  assert.equal(unread12[0].x, 200);
  assert.equal(unread12[0].w, 20);

  // Coexistence: pending + unread (both single & multi) -> `!` owns prime top-right, unread sits cleanly left with >= 3px gap
  for (const cnt of [1, 3, 12]) {
    const both = rendererMod.computeTopicCornerBadges({
      anchorX: 200, anchorY: 100, hasPending: true, unreadCount: cnt, pal: shanshuiDark,
    });
    assert.equal(both.length, 2);
    const unreadBadge = both.find((b) => b.kind === "unread");
    const pendingBadge = both.find((b) => b.kind === "pending");
    assert.ok(unreadBadge && pendingBadge);
    assert.equal(pendingBadge.x, 200, "pending `!` badge must stay at prime top-right anchor");
    assert.equal(pendingBadge.text, "!");
    assert.equal(pendingBadge.fill, shanshuiDark.pendingBadgeBg);
    assert.equal(pendingBadge.stroke, shanshuiDark.badgeStroke);
    const pendingLeft = pendingBadge.x - pendingBadge.w / 2;
    const unreadRight = unreadBadge.x + unreadBadge.w / 2;
    assert.ok(
      pendingLeft - unreadRight >= 2.99,
      `unread badge (cnt=${cnt}) must sit strictly to the left of pending badge with >=3px gap (got ${pendingLeft - unreadRight})`
    );
  }

  // 4. Both visible-pill and hidden-label paths in renderer.js use drawTopicCornerBadges
  const drawBadgeCalls = rendererSrc.match(/drawTopicCornerBadges\(/g) || [];
  assert.ok(drawBadgeCalls.length >= 3, "renderer.js must define and invoke drawTopicCornerBadges for both visible-pill and hidden-label paths");
});

test("R32: Extensible Game Mode (pasture/shanshui), herding AI, pen scoring, high-score persistence & zero-intrusion exit", () => {
  // 1. Extensible registry & built-in skin themes
  sprites.unregisterExternalSkins();
  const games = gameMod.listGames();
  assert.ok(games.some((g) => g.id === "herding"), "default herding game must be registered");
  assert.equal(gameMod.resolveGameId("unknown-game"), "herding");

  const tPasture = gameMod.getGameTheme("herding", "pasture");
  const tShanshui = gameMod.getGameTheme("herding", "shanshui");
  assert.equal(tPasture.title, "牧羊赶圈");
  assert.equal(tShanshui.title, "水墨归栏");
  assert.equal(gameMod.isGameSupportedForSkin("herding", "pasture"), true);
  assert.equal(gameMod.isGameSupportedForSkin("herding", "shanshui"), true);
  assert.equal(tShanshui.verdict({ score: 240, caught: 14 }).title, "丹青牧云宗师");
  assert.equal(tPasture.verdict({ score: 0, caught: 0 }).title, "羊群自由放飞中…");

  // Registering a future mini-game works cleanly without touching herding
  const dummyEntry = gameMod.registerGame({
    id: "test-dummy-future",
    defaultTitle: "未来小游戏",
    createSession: () => ({ isActive: () => false, isPlaying: () => false, destroy: () => {} }),
  });
  assert.equal(dummyEntry.id, "test-dummy-future");
  assert.ok(gameMod.listGames().some((g) => g.id === "test-dummy-future"));

  // 2. Score & combo math
  assert.equal(gameMod.computeScoreGain("normal", 1).total, 10);
  assert.equal(gameMod.computeScoreGain("nap", 1).total, 15);
  assert.equal(gameMod.computeScoreGain("agile", 1).total, 25);
  assert.equal(gameMod.computeScoreGain("normal", 2).total, 15);
  assert.equal(gameMod.computeScoreGain("agile", 4).total, 40);

  // 3. Deterministic memory storage & sound spy
  const memMap = new Map();
  const memStorage = {
    getItem: (k) => (memMap.has(k) ? memMap.get(k) : null),
    setItem: (k, v) => memMap.set(k, String(v)),
    removeItem: (k) => memMap.delete(k),
  };
  const soundCalls = [];
  const soundSpy = {
    playDogBark: (o) => { soundCalls.push({ kind: "bark", o }); return true; },
    playSheepBaa: (o) => { soundCalls.push({ kind: "baa", o }); return true; },
  };
  let rngSeed = 42;
  const detRng = () => {
    rngSeed = (rngSeed * 16807) % 2147483647;
    return (rngSeed - 1) / 2147483646;
  };

  let finishPayload = null;
  const session = gameMod.createHerdingSession({
    skinId: "shanshui",
    storage: memStorage,
    sound: soundSpy,
    rng: detRng,
    roundDuration: 60,
    onFinish: (sum) => { finishPayload = sum; },
  });

  // 4. Dual controls: WASD movement + mouse pointer target + Space/click bark-dash with cooldown
  const p0 = session.getState().player;
  session.setKeyState("d", true);
  for (let i = 0; i < 15; i++) session.step(0.02, { weather: { windKmh: 0 } });
  const pAfterKey = session.getState().player;
  assert.ok(pAfterKey.x > p0.x + 25, `Holding D must move player right (${p0.x} -> ${pAfterKey.x})`);
  session.setKeyState("d", false);

  session.setPointerTarget(pAfterKey.x, pAfterKey.y - 140, true);
  for (let i = 0; i < 18; i++) session.step(0.02, { weather: { windKmh: 0 } });
  const pAfterPtr = session.getState().player;
  assert.ok(pAfterPtr.y < pAfterKey.y - 20, `Pointer target above must steer player upward (${pAfterKey.y} -> ${pAfterPtr.y})`);
  session.setPointerTarget(0, 0, false);

  // 5. Nap sheep stays asleep when distant, wakes on Bark/Pounce wave & gets pushed; normal/agile flee
  const curP = session.getState().player;
  session._debugSetSheepList([
    {
      id: "s-nap", kind: "nap", points: 15, characterId: null, characterName: "", sheetKey: null,
      x: curP.x + 170, y: curP.y, vx: 0, vy: 0, dir: "SE", gaitPhase: 0, phase: 0,
      asleep: true, awokeAt: -1, hopTimer: 0, wanderAng: 0, wanderTimer: 2, jukeSign: 1, callout: "", calloutTimer: 0, fleeing: false,
    },
    {
      id: "s-norm", kind: "normal", points: 10, characterId: null, characterName: "", sheetKey: null,
      x: curP.x + 120, y: curP.y + 10, vx: 0, vy: 0, dir: "SE", gaitPhase: 0, phase: 1,
      asleep: false, awokeAt: -1, hopTimer: 0, wanderAng: 0, wanderTimer: 2, jukeSign: 1, callout: "", calloutTimer: 0, fleeing: false,
    },
  ]);

  // Step without bark -> nap sheep >108px away remains asleep, normal sheep flees right
  session.step(0.05, { weather: { windKmh: 0 } });
  const stBeforeBark = session.getState();
  const napBefore = stBeforeBark.sheep.find((s) => s.id === "s-nap");
  const normBefore = stBeforeBark.sheep.find((s) => s.id === "s-norm");
  assert.equal(napBefore.asleep, true, "distant nap sheep must stay asleep before player approaches or barks");
  assert.ok(normBefore.vx > 5, "normal sheep within alertRadius must flee away from player");

  // Trigger bark/pounce wave -> wakes nap sheep, pushes both, triggers dog bark sound, enforces cooldown
  const actRes = session.triggerAction(curP.x + 200, curP.y);
  assert.equal(actRes.triggered, true);
  assert.equal(actRes.woken, 1, "bark wave must wake nearby napping sheep");
  assert.equal(actRes.pushed, 2, "bark wave must push both sheep within radius");
  assert.equal(session.triggerAction().triggered, false, "bark wave must respect cooldown");
  assert.ok(soundCalls.some((c) => c.kind === "bark"), "bark action must invoke sound.playDogBark");
  const napAfter = session.getState().sheep.find((s) => s.id === "s-nap");
  assert.equal(napAfter.asleep, false, "nap sheep must be awakened after bark wave");

  // 6. Pen capture scoring, combo streak, sheep baa sound & wave refill
  const gz = gameMod.GOAL_ZONE;
  session._debugSetSheepList([
    {
      id: "cap-1", kind: "normal", points: 10, characterId: null, characterName: "", sheetKey: null,
      x: gz.cx - 20, y: gz.cy, vx: 40, vy: 0, dir: "SE", gaitPhase: 0, phase: 0,
      asleep: false, awokeAt: -1, hopTimer: 0, wanderAng: 0, wanderTimer: 2, jukeSign: 1, callout: "", calloutTimer: 0, fleeing: true,
    },
    {
      id: "cap-2", kind: "agile", points: 25, characterId: null, characterName: "", sheetKey: null,
      x: gz.cx - 10, y: gz.cy + 5, vx: 40, vy: 0, dir: "SE", gaitPhase: 0, phase: 0,
      asleep: false, awokeAt: -1, hopTimer: 0, wanderAng: 0, wanderTimer: 2, jukeSign: 1, callout: "", calloutTimer: 0, fleeing: true,
    },
    {
      id: "cap-3", kind: "nap", points: 15, characterId: null, characterName: "", sheetKey: null,
      x: gz.cx, y: gz.cy - 5, vx: 20, vy: 0, dir: "SE", gaitPhase: 0, phase: 0,
      asleep: false, awokeAt: 1, hopTimer: 0, wanderAng: 0, wanderTimer: 2, jukeSign: 1, callout: "", calloutTimer: 0, fleeing: true,
    },
  ]);
  session.step(0.02, { weather: { windKmh: 18 } });
  const stAfterCap = session.getState();
  assert.equal(stAfterCap.caught, 3);
  assert.equal(stAfterCap.combo, 3);
  assert.equal(stAfterCap.maxCombo, 3);
  // Reverse iteration order: cap-3 (+15), cap-2 (+25+5=30), cap-1 (+10+10=20) => total 65!
  assert.equal(stAfterCap.score, 65);
  assert.ok(stAfterCap.wave >= 2, "capturing wave sheep must trigger next wave release");
  assert.ok(stAfterCap.sheep.length + stAfterCap.pennedSheep.length >= 6, "next wave must preserve full flock across meadow + pen");
  assert.ok(soundCalls.some((c) => c.kind === "baa"), "capture must invoke sound.playSheepBaa");

  // 7. Round finish & high score persistence in localStorage
  const summary = session.finishRound();
  assert.ok(summary && finishPayload);
  assert.equal(summary.score, 65);
  assert.equal(summary.bestScore, 65);
  assert.equal(summary.isNewBest, true);
  assert.equal(summary.caughtStatLabel, "归栏羊数");
  assert.equal(session.getPhase(), "finished");
  assert.equal(session.isPlaying(), false);

  const persisted = gameMod.getHighScoreRecord("herding", memStorage);
  assert.equal(persisted.bestScore, 65);
  assert.equal(persisted.bestCaught, 3);
  assert.equal(persisted.bestCombo, 3);
  assert.equal(persisted.bySkin.shanshui, 65);

  // Lower second round preserves bestScore & sets isNewBest=false
  const resLower = gameMod.recordHighScore("herding", { score: 20, caught: 2, maxCombo: 1 }, "pasture", memStorage);
  assert.equal(resLower.isNewBest, false);
  assert.equal(resLower.record.bestScore, 65);
  assert.equal(resLower.record.bySkin.pasture, 20);

  // 8. Clean destroy / exit state restoration & UI/HTML wiring checks
  session.destroy();
  assert.equal(session.isActive(), false);
  assert.equal(session.getState().sheep.length, 0);

  const html = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../static/index.html"), "utf8");
  assert.ok(html.includes('id="btn-game"'), "index.html must include top toolbar #btn-game entry");
  assert.ok(html.includes('id="game-hud"'), "index.html must include #game-hud");
  assert.ok(html.includes('id="game-attn-badge"'), "index.html must include non-intrusive #game-attn-badge");
  assert.ok(html.includes('id="game-result"'), "index.html must include #game-result modal");
  assert.ok(html.includes('src="./game.js"'), "index.html must load ./game.js");

  const appSrc = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../static/app.js"), "utf8");
  assert.ok(appSrc.includes("savedCameraBeforeGame"), "app.js must snapshot and restore camera on game enter/exit");
  assert.ok(appSrc.includes("renderer.setGameBridge(null)"), "app.js must detach game bridge cleanly on exit");
});

test("R33: Leapfrog ('跳山羊') live overlay jump/vault/tumble mechanics + daily playtime & gentle wellness reminders", () => {
  // 1. Registry exposes both herding (overlay) and leapfrog (overlay) with built-in skin themes
  sprites.unregisterExternalSkins();
  const herdingDef = gameMod.getGame("herding");
  const leapDef = gameMod.getGame("leapfrog");
  assert.equal(herdingDef.mode, "overlay");
  assert.equal(herdingDef.badge, "当前草原直玩 · 60s");
  assert.equal(leapDef.mode, "overlay");
  assert.equal(gameMod.getGameTheme("leapfrog", "pasture").title, "跳山羊");
  assert.equal(gameMod.getGameTheme("leapfrog", "shanshui").title, "水墨跃羊");

  // 2. Pure collision evaluator: far -> none, high z -> vault, low z -> bump
  const realSheep = { key: "topic-a", title: "核心话题", x: 960, y: 740, scale: 1.0, state: "working" };
  assert.equal(gameMod.evaluateSheepVaultCollision({ x: 800, y: 740, z: 0 }, realSheep), "none");
  assert.equal(gameMod.evaluateSheepVaultCollision({ x: 960, y: 740, z: 0 }, realSheep), "bump");
  assert.equal(gameMod.evaluateSheepVaultCollision({ x: 960, y: 740, z: 20 }, realSheep), "bump");
  assert.equal(gameMod.evaluateSheepVaultCollision({ x: 960, y: 740, z: 65 }, realSheep), "vault");

  // 3. Memory storage + sound spy for leapfrog session
  const memMap = new Map();
  const memStorage = {
    getItem: (k) => (memMap.has(k) ? memMap.get(k) : null),
    setItem: (k, v) => memMap.set(k, String(v)),
    removeItem: (k) => memMap.delete(k),
  };
  const soundCalls = [];
  const soundSpy = {
    playPet: () => { soundCalls.push("pet"); return true; },
    playSheepBaa: () => { soundCalls.push("baa"); return true; },
    playDogBark: () => { soundCalls.push("bark"); return true; },
  };

  let fetchCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = () => { fetchCalls++; throw new Error("Leapfrog must never issue network requests"); };

  try {
  const sess = gameMod.createLeapfrogSession({
    skinId: "shanshui",
    storage: memStorage,
    sound: soundSpy,
    startX: 600,
    startY: 740,
  });

  // Parabolic jump arc rises above vaultClearZ, prevents double-jump in mid-air, and lands cleanly at z=0
  const jumpRes = sess.triggerAction(720, 740);
  assert.equal(jumpRes.triggered, true);
  assert.equal(sess.triggerAction().triggered, false, "must not allow mid-air double jump");
  let maxZ = 0;
  const liveSheepArr = [{ ...realSheep }];
  const sheepBefore = JSON.stringify(liveSheepArr);
  for (let i = 0; i < 60; i++) {
    sess.step(0.02, { liveSheep: liveSheepArr });
    maxZ = Math.max(maxZ, sess.getState().player.z);
  }
  assert.ok(maxZ > gameMod.LEAPFROG_PHYSICS.vaultClearZ * 2, `jump peak (${maxZ.toFixed(1)}) must cleanly clear vault threshold`);
  assert.equal(sess.getState().player.z, 0, "player must land back on ground z=0");
  assert.equal(sess.getState().player.inAir, false);

  // Moving sheep verification: real topic sheep walks via getSheepOverride while source liveSheepArr is untouched!
  const ovA = sess.getSheepOverride("topic-a");
  assert.ok(ovA && !ovA.hidden, "leapfrog must expose temporary visual override for real topic sheep");
  const movedDistA = Math.hypot(ovA.x - realSheep.x, ovA.y - realSheep.y);
  assert.ok(movedDistA > 12, `real topic sheep must roam naturally during leapfrog (moved ${movedDistA.toFixed(1)}px)`);
  assert.ok(ovA.x >= gameMod.ARENA_BOUNDS.minX && ovA.x <= gameMod.ARENA_BOUNDS.maxX);
  assert.ok(ovA.y >= gameMod.ARENA_BOUNDS.minY && ovA.y <= gameMod.ARENA_BOUNDS.maxY);
  assert.equal(JSON.stringify(liveSheepArr), sheepBefore, "leapfrog must NEVER mutate real topic sheep coordinates or data");
  // Low-sheep fallback: with only 1 real sheep, 2 moving temp sheep join to reach LEAPFROG_MIN_SHEEP (3)
  assert.equal(sess.getState().tempSheepCount, 2, "0-2 real sheep must supplement moving temporary playful sheep up to 3");
  assert.equal(sess.getExtraSheepRenderItems().length, 2);

  // Successful vault over moving real topic sheep at its LIVE dynamic position: awards score + combo + daily jump count!
  sess._debugSetPlayer({ x: ovA.x, y: ovA.y, z: 75, vz: 50, inAir: true, tumbleTimer: 0, invulnTimer: 0 });
  sess.step(0.02, { liveSheep: liveSheepArr });
  const afterVault = sess.getState();
  assert.equal(afterVault.jumps, 1);
  assert.equal(afterVault.combo, 1);
  assert.equal(afterVault.score, 15);
  assert.equal(JSON.stringify(liveSheepArr), sheepBefore, "leapfrog must NEVER mutate real topic sheep coordinates or data");
  assert.ok(soundCalls.includes("baa"), "successful vault must play sheep baa sound");

  // Second consecutive vault on another moving sheep increments combo & awards bonus (+20)
  const sheep2 = { key: "topic-b", title: "次要话题", x: 1120, y: 740, scale: 1.0, state: "idle" };
  sess.step(0.02, { liveSheep: [realSheep, sheep2] });
  const ovB = sess.getSheepOverride("topic-b");
  assert.ok(ovB, "second real topic sheep must receive moving override");
  sess._debugSetPlayer({ x: ovB.x, y: ovB.y, z: 70, vz: 0, inAir: true, tumbleTimer: 0, invulnTimer: 0 });
  sess.step(0.02, { liveSheep: [realSheep, sheep2] });
  assert.equal(sess.getState().combo, 2);
  assert.equal(sess.getState().score, 35);
  assert.equal(gameMod.loadDailyStats(memStorage).totalJumps, 2);
  assert.equal(gameMod.getHighScoreRecord("leapfrog", memStorage).bestScore, 35);

  // Failed bump (z=0 colliding with a third moving sheep at its dynamic position) triggers cute tumble animation & resets combo!
  const sheep3 = { key: "topic-c", title: "绊脚小羊", x: 1280, y: 740, scale: 1.0, state: "attention" };
  sess.step(0.02, { liveSheep: [realSheep, sheep2, sheep3] });
  assert.equal(sess.getState().tempSheepCount, 0, "once >= 3 real topic sheep exist, temporary playful sheep are removed");
  const ovC = sess.getSheepOverride("topic-c");
  sess._debugSetPlayer({ x: ovC.x, y: ovC.y, z: 0, vz: 0, inAir: false, tumbleTimer: 0, invulnTimer: 0 });
  sess.step(0.02, { liveSheep: [realSheep, sheep2, sheep3] });
  const afterBump = sess.getState();
  assert.equal(afterBump.tumbles, 1);
  assert.equal(afterBump.combo, 0, "tumbling must reset active combo to 0");
  assert.ok(afterBump.player.tumbleTimer > 0.8, "tumbling must activate dizzy recovery timer");
  assert.equal(sess.triggerAction().triggered, false, "player cannot jump while tumbling/dizzy");
  assert.ok(soundCalls.includes("bark"), "tumble must play stumble bark sound");

  // Extended roaming stays strictly inside safe arena bounds with natural rebounds
  for (let i = 0; i < 150; i++) sess.step(0.05, { liveSheep: [realSheep, sheep2, sheep3] });
  assert.equal(sess.getState().player.tumbleTimer, 0, "player must recover upright after tumbleDurationSec");
  assert.equal(sess.triggerAction().triggered, true, "player can jump again after standing up");
  for (const s of sess.getState().sheep) {
    assert.ok(s.x >= gameMod.ARENA_BOUNDS.minX && s.x <= gameMod.ARENA_BOUNDS.maxX, `roaming sheep x=${s.x} must stay within arena bounds`);
    assert.ok(s.y >= gameMod.ARENA_BOUNDS.minY && s.y <= gameMod.ARENA_BOUNDS.maxY, `roaming sheep y=${s.y} must stay within arena bounds`);
  }

  // Instant restoration on exit (destroy): getSheepOverride returns null, temp sheep cleared, zero write requests!
  sess.destroy();
  assert.equal(sess.getSheepOverride("topic-a"), null);
  assert.equal(sess.getSheepOverride("topic-b"), null);
  assert.equal(sess.getSheepOverride("topic-c"), null);
  assert.equal(sess.getState().sheep.length, 0);
  assert.equal(JSON.stringify(liveSheepArr), sheepBefore);
  assert.equal(fetchCalls, 0, "leapfrog must never issue backend write requests");
  } finally {
    globalThis.fetch = origFetch;
  }

  // 4. Daily playtime tracking across both games, YYYY-MM-DD local day rollover & gentle wellness reminders
  const day1 = new Date(2026, 11, 19, 11, 30, 0); // 2026-12-19 local
  const day2 = new Date(2026, 11, 20, 9, 0, 0);   // 2026-12-20 local
  assert.equal(gameMod.formatLocalDateKey(day1), "2026-12-19");
  assert.equal(gameMod.formatDurationMMSS(0), "00:00");
  assert.equal(gameMod.formatDurationMMSS(125), "02:05");
  assert.equal(gameMod.formatDurationMMSS(905), "15:05");

  const ptStorageMap = new Map();
  const ptStorage = {
    getItem: (k) => (ptStorageMap.has(k) ? ptStorageMap.get(k) : null),
    setItem: (k, v) => ptStorageMap.set(k, String(v)),
  };
  let curDate = day1;
  const reminders = [];
  const tracker = gameMod.createPlaytimeTracker({
    storage: ptStorage,
    now: () => curDate,
    flushIntervalSec: 1,
    onReminder: (r) => reminders.push(r),
  });

  // Play herding 6m (360s) + leapfrog 4m (240s) => 10m continuous triggers session10 reminder (with pending attention note!)
  tracker.startSession("herding");
  for (let i = 0; i < 360; i++) tracker.tick(1.0, 2);
  tracker.startSession("leapfrog");
  for (let i = 0; i < 240; i++) tracker.tick(1.0, 2);
  const snap10m = tracker.getSnapshot();
  assert.equal(snap10m.formattedTotal, "10:00");
  assert.equal(snap10m.byGame.herding, 360);
  assert.equal(snap10m.byGame.leapfrog, 240);
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].kind, "session10");
  assert.ok(reminders[0].message.includes("2 项待拍板"), "wellness reminder should gently mention pending attention topics when present");

  // Play another 5m (300s) => hits 15:00 daily threshold -> triggers daily15 once (and never repeats!)
  for (let i = 0; i < 305; i++) tracker.tick(1.0, 0);
  assert.ok(reminders.some((r) => r.kind === "daily15"), "15 min cumulative playtime must trigger daily15 gentle reminder");
  const daily15Count = reminders.filter((r) => r.kind === "daily15").length;
  assert.equal(daily15Count, 1, "daily15 reminder must not spam on subsequent ticks");

  // Play another 15m (900s) => hits 30:00 daily threshold -> triggers daily30
  for (let i = 0; i < 905; i++) tracker.tick(1.0, 1);
  assert.ok(reminders.some((r) => r.kind === "daily30"), "30 min cumulative playtime must trigger daily30 gentle reminder");
  tracker.endSession();

  // Next local calendar day rolls over daily playtime cleanly to 00:00
  curDate = day2;
  const nextDaySnap = tracker.getSnapshot();
  assert.equal(nextDaySnap.date, "2026-12-20");
  assert.equal(nextDaySnap.totalSeconds, 0);
  assert.equal(nextDaySnap.formattedTotal, "00:00");

  // 5. HTML includes game launcher menu, daily playtime HUD & gentle wellness banner
  const html = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../static/index.html"), "utf8");
  assert.ok(html.includes('id="game-popover"'), "index.html must include #game-popover launcher menu");
  assert.ok(html.includes('id="gp-today-pill"'), "index.html must show daily playtime in game menu");
  assert.ok(html.includes('id="game-today-time"'), "index.html must show daily playtime in top Game HUD");
  assert.ok(html.includes('id="game-jumps-pill"'), "index.html must include leapfrog jumps stat pill");
  assert.ok(html.includes('id="game-wellness"'), "index.html must include non-blocking #game-wellness reminder banner");
});

test("R34: External DIY skin pack protocol, unadapted skin game degradation, mid-game safe exit & multi-character cast parity", async () => {
  const vm = await import("node:vm");
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const staticDir = path.resolve(baseDir, "../static");

  try {
    // 1. Minimal DIY skin pack without `games` field -> normal pasture works, games cleanly marked unsupported
    const minimalDiy = {
      id: "diy-minimal",
      name: "极简星空营地",
      shortName: "星空",
      icon: "✦",
      author: "tester",
      version: "1.0.0",
      description: "未适配游戏的极简第三方皮肤",
      source: "external",
      swatch: ["#2b4570", "#f6bd60"],
      backdrops: {
        day: "./skins/diy-minimal/bg.png",
        night: "./skins/diy-minimal/bg.png",
        fgMaskDay: null,
        fgMaskNight: null,
      },
      sprites: {},
      sheep: { sheetLayout: "single", baseHeight: 110, sprite: "./skins/diy-minimal/sheep.png" },
      scene: { foliageStyle: "none", labels: { barn: "星营大门" } },
      games: {},
    };
    // Partial DIY skin supporting only herding (not leapfrog)
    const partialDiy = {
      id: "diy-herding-only",
      name: "仅支持赶羊皮肤",
      shortName: "单游",
      source: "external",
      backdrops: { day: "./skins/diy-herding-only/bg.png" },
      games: {
        herding: {
          supported: true,
          title: "单游赶羊",
          caughtStatLabel: "单游入圈",
          waveBannerTemplate: "第 {wave} 轮出动！",
          verdicts: [{ minScore: 50, title: "达标！", subtitle: "不错" }, { minScore: 0, title: "继续加油", subtitle: "" }],
        },
      },
    };

    const reg = sprites.registerExternalSkins([minimalDiy, partialDiy]);
    assert.equal(reg.length, 2);
    assert.equal(sprites.resolveSkinId("diy-minimal"), "diy-minimal");
    assert.equal(sprites.resolveSkinId("diy-herding-only"), "diy-herding-only");
    assert.deepEqual(sprites.SKIN_ORDER, ["pasture", "shanshui", "diy-minimal", "diy-herding-only"]);

    // Minimal DIY skin: both games unsupported, zero errors, safe asset fallbacks
    assert.equal(gameMod.isGameSupportedForSkin("herding", "diy-minimal"), false);
    assert.equal(gameMod.isGameSupportedForSkin("leapfrog", "diy-minimal"), false);
    assert.equal(gameMod.hasAnySupportedGame("diy-minimal"), false);
    assert.deepEqual(gameMod.getSupportedGamesForSkin("diy-minimal"), []);
    assert.equal(gameMod.getGameTheme("herding", "diy-minimal").supported, false);

    const bank = sprites.createAssetBank(null, "diy-minimal");
    assert.equal(bank.resolvePath("backdrop-day"), "./skins/diy-minimal/bg.png");
    assert.equal(bank.resolvePath("backdrop-night"), "./skins/diy-minimal/bg.png");
    assert.equal(bank.resolvePath("backdrop-fg-mask-day"), null, "omitted fgMaskDay must stay null (no 404)");
    assert.equal(bank.resolvePath("sheep-single"), "./skins/diy-minimal/sheep.png");
    assert.equal(bank.resolvePath("windmill-blades"), "./assets/sprites/windmill-blades.webp", "omitted core sprites must fall back to pasture");
    assert.equal(bank.getSkinConfig().scene.labels.barn, "星营大门");
    assert.equal(bank.getSkinConfig().scene.labels.siloCard, "粮仓", "omitted labels must inherit pasture defaults");

    // Partial DIY skin: herding supported with custom theme/verdict, leapfrog unsupported
    assert.equal(gameMod.isGameSupportedForSkin("herding", "diy-herding-only"), true);
    assert.equal(gameMod.isGameSupportedForSkin("leapfrog", "diy-herding-only"), false);
    assert.equal(gameMod.hasAnySupportedGame("diy-herding-only"), true);
    const partialTheme = gameMod.getGameTheme("herding", "diy-herding-only");
    assert.equal(partialTheme.title, "单游赶羊");
    assert.equal(partialTheme.waveBanner(3), "第 3 轮出动！");
    assert.equal(partialTheme.verdict({ score: 80 }).title, "达标！");

    // 2. Dynamic CSS variables & skin list reconciliation in appearance.js
    const appearanceSrc = fs.readFileSync(path.join(staticDir, "appearance.js"), "utf-8");
    const storageMap = new Map();
    const attrs = new Map();
    const cssProps = new Map();
    const docEl = {
      style: {
        setProperty: (k, v) => cssProps.set(k, String(v)),
        removeProperty: (k) => cssProps.delete(k),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      removeAttribute: (k) => attrs.delete(k),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    };
    const sandbox = {
      URLSearchParams,
      location: { pathname: "/", search: "" },
      localStorage: {
        getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
        setItem: (k, v) => storageMap.set(k, String(v)),
        removeItem: (k) => storageMap.delete(k),
      },
      document: { documentElement: docEl, hidden: false, querySelector: () => null, addEventListener: () => {} },
      CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
      matchMedia: () => ({ matches: false, addEventListener: () => {} }),
      addEventListener: () => {},
      dispatchEvent: () => {},
    };
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    sandbox.top = sandbox;
    vm.runInNewContext(appearanceSrc, sandbox);
    const appApi = sandbox.ColliePastureAppearance;

    appApi.setAvailableSkins(
      ["pasture", "shanshui", "diy-minimal"],
      { "diy-minimal": { light: { "--bg": "#112233", "--accent": "url(evil)" }, dark: { "--bg": "#050a14" } } },
      { "diy-minimal": "attn" }
    );
    appApi.setSkin("diy-minimal");
    assert.equal(appApi.getSkin(), "diy-minimal");
    assert.equal(cssProps.get("--bg"), "#112233");
    assert.equal(cssProps.has("--accent"), false, "unsafe CSS url() value must be rejected");
    assert.equal(attrs.get("data-game-badge-accent"), "attn");

    // Removing external skin cleanly reconciles back to pasture & clears dynamic CSS properties
    appApi.setAvailableSkins(["pasture", "shanshui"], {}, {});
    assert.equal(appApi.getSkin(), "pasture");
    assert.equal(cssProps.has("--bg"), false, "dynamic CSS vars must be cleared when switching back to built-in skin");
    assert.equal(attrs.has("data-game-badge-accent"), false);

    // 3. Verify synthetic multi-character bipedal DIY external pack loads cleanly across all games
    const fullDiyPack = {
      schema_version: 1,
      id: "forest-folk",
      name: "森林童话",
      shortName: "森林",
      icon: "✿",
      author: "community",
      version: "1.0.0",
      source: "external",
      backdrops: {
        day: "./skins/forest-folk/day.webp",
        night: "./skins/forest-folk/night.webp",
        fgMaskDay: "./skins/forest-folk/fg-day.webp",
        fgMaskNight: "./skins/forest-folk/fg-night.webp",
      },
      sprites: {
        "collie-sheet": "./skins/forest-folk/sprites/pet.webp",
        "sheep-sprout": "./skins/forest-folk/sprites/sprout.webp",
        "sheep-acorn": "./skins/forest-folk/sprites/acorn.webp",
        "sheep-clover": "./skins/forest-folk/sprites/clover.webp",
        "sheep-moss": "./skins/forest-folk/sprites/moss.webp",
      },
      sheep: {
        sheetLayout: "bipedal-2x4",
        characters: [
          { id: "sprout", name: "小芽", sheetKey: "sheep-sprout", role: "agile" },
          { id: "acorn", name: "橡果", sheetKey: "sheep-acorn", role: "nap" },
          { id: "clover", name: "四叶", sheetKey: "sheep-clover", role: "normal" },
          { id: "moss", name: "青苔", sheetKey: "sheep-moss", role: "normal" },
        ],
      },
      games: {
        herding: {
          supported: true,
          title: "森林赶羊",
          shortTitle: "森林赶羊",
          caughtStatLabel: "护送小羊",
          showCharacterTags: true,
          prefixCharacterName: true,
          catchCallouts: ["安全进门！"],
          verdicts: [
            { minScore: 200, minCaught: 10, title: "森林牧羊大丰收！", subtitle: "全部小羊平安归家！" },
            { minScore: 0, title: "再接再厉！", subtitle: "继续加油！" },
          ],
        },
        leapfrog: {
          supported: true,
          title: "林间跳羊",
          playerBaseHeight: 144,
          playerHeadTopRatio: 0.92,
        },
      },
    };
    sprites.registerExternalSkins([fullDiyPack, minimalDiy]);
    assert.equal(sprites.resolveSkinId("forest-folk"), "forest-folk");
    const folkCfg = sprites.getSkinConfig("forest-folk");
    assert.equal(folkCfg.sheep.sheetLayout, "bipedal-2x4");
    assert.equal(folkCfg.sheep.characters.length, 4);

    const seen = new Set();
    for (let i = 0; i < 64; i++) {
      seen.add(sprites.resolveSkinSheepCharacter("forest-folk", `topic-sample-${i}`).id);
    }
    assert.equal(seen.size, 4);

    assert.equal(gameMod.isGameSupportedForSkin("herding", "forest-folk"), true);
    assert.equal(gameMod.isGameSupportedForSkin("leapfrog", "forest-folk"), true);
    const herdTheme = gameMod.getGameTheme("herding", "forest-folk");
    const leapTheme = gameMod.getGameTheme("leapfrog", "forest-folk");
    assert.equal(herdTheme.title, "森林赶羊");
    assert.equal(herdTheme.caughtStatLabel, "护送小羊");
    assert.equal(herdTheme.verdict({ score: 240, caught: 14 }).title, "森林牧羊大丰收！");
    assert.equal(herdTheme.verdict({ score: 0, caught: 0 }).title, "再接再厉！");
    assert.equal(leapTheme.title, "林间跳羊");
    assert.equal(leapTheme.playerBaseHeight, 144);
    assert.equal(leapTheme.playerHeadTopRatio, 0.92);

    const hSess = gameMod.createHerdingSession({ skinId: "pasture", roundDuration: 60 });
    hSess.setSkin("forest-folk");
    const hSheep = hSess.getState().sheep;
    assert.equal(hSheep.length, 6);
    assert.ok(hSheep.every((s) => Boolean(s.characterName) && Boolean(s.sheetKey)), "external multi-character herding sheep must carry cast character names & sheetKeys");
    hSess.destroy();

    const lSess = gameMod.createLeapfrogSession({ skinId: "pasture" });
    assert.equal(lSess.setSkin("forest-folk"), "forest-folk");
    assert.equal(lSess.getHudSnapshot().title, "林间跳羊");
    lSess.destroy();

    // 4. app.js unadapted-skin game fallback & mid-game safe exit checks
    const appSrc = fs.readFileSync(path.join(staticDir, "app.js"), "utf-8");
    assert.ok(appSrc.includes("当前皮肤暂不支持游戏"), "app.js must show friendly unsupported game notice");
    assert.ok(appSrc.includes("暂不支持"), "app.js must mark unsupported game cards");
    assert.ok(appSrc.includes("exitedUnsupportedGame = exitGameMode()"), "app.js must safely exit active game when switching to an unadapted skin");
    assert.ok(appSrc.includes('fetch("./api/skins"'), "app.js must hot-discover external skins via ./api/skins");
  } finally {
    sprites.unregisterExternalSkins();
  }
});

test("R35: In-place herding on live pasture — real topic sheep, topic-name popups, pen wave/cooldown respawn, low-sheep fallback & instant zero-intrusion exit", () => {
  sprites.unregisterExternalSkins();
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const staticDir = path.resolve(baseDir, "../static");

  // 1. Herding game is registered as live in-place overlay with updated badge (no standalone sandbox!)
  const herdDef = gameMod.getGame("herding");
  assert.equal(herdDef.mode, "overlay");
  assert.equal(herdDef.badge, "当前草原直玩 · 60s");
  assert.ok(!herdDef.badge.includes("独立沙盒"), "herding badge must not mention 独立沙盒");

  // 2. Real topic sheep (>= 4): 0 temporary sheep spawned, zero mutation of source array, temporary visual override tracks herding
  const liveSheep = [
    { key: "t-core", title: "核心发布任务", x: 960, y: 650, dir: "SE", state: "working", phase: 0.2 },
    { key: "t-alert", title: "审批拍板", x: 1080, y: 740, dir: "SW", state: "attention", phase: 0.8 },
    { key: "t-cron", title: "定时巡检", x: 880, y: 810, dir: "SE", state: "scheduled", phase: 1.4 },
    { key: "t-idle", title: "日常杂项", x: 1180, y: 690, dir: "SW", state: "idle", phase: 2.1 },
  ];
  const liveSnapshotBefore = JSON.stringify(liveSheep);

  const memMap = new Map();
  const memStorage = {
    getItem: (k) => (memMap.has(k) ? memMap.get(k) : null),
    setItem: (k, v) => memMap.set(k, String(v)),
    removeItem: (k) => memMap.delete(k),
  };

  let fetchCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = () => { fetchCalls++; throw new Error("Game mode must never issue network requests"); };

  try {
    const sess = gameMod.createHerdingSession({
      skinId: "pasture",
      storage: memStorage,
      initialLiveSheep: liveSheep,
      startX: 840,
      startY: 650,
      roundDuration: 60,
    });
    assert.equal(sess.mode, "overlay");
    assert.equal(sess.getState().realSheepCount, 4);
    assert.equal(sess.getState().tempSheepCount, 0, "no temporary sheep needed when >= 4 real topic sheep exist");
    assert.equal(sess.getExtraSheepRenderItems().length, 0);

    // Scheduled topic sheep starts asleep (nap), working/attention start agile
    const ovCron0 = sess.getSheepOverride("t-cron");
    const ovCore0 = sess.getSheepOverride("t-core");
    assert.equal(ovCron0.asleep, true);
    assert.equal(ovCron0.kind, "nap");
    assert.equal(ovCore0.kind, "agile");

    // Step herding: player at (840, 650) drives t-core at (960, 650) rightward via temporary override, source untouched!
    for (let i = 0; i < 12; i++) sess.step(0.03, { liveSheep, weather: { windKmh: 0 } });
    const ovCoreAfter = sess.getSheepOverride("t-core");
    assert.ok(ovCoreAfter.x > 960 + 5, `real sheep override must flee rightward (${ovCoreAfter.x})`);
    assert.equal(JSON.stringify(liveSheep), liveSnapshotBefore, "liveSheep source coordinates must NEVER be mutated");

    // Drive t-core into GOAL_ZONE -> scores with real topic name in floating popup & temporarily hides inside pen
    const gz = gameMod.GOAL_ZONE;
    const coreObj = sess.getState().sheep.find((s) => s.topicKey === "t-core");
    assert.ok(coreObj);
    // Position player right behind t-core at goal entrance via debug helper preserving realSheepMap
    sess._debugSetSheepList([
      { ...coreObj, x: gz.cx - 8, y: gz.cy, vx: 60, vy: 0, fleeing: true },
      ...sess.getState().sheep.filter((s) => s.topicKey !== "t-core"),
    ]);
    sess.step(0.02, { liveSheep, weather: { windKmh: 0 } });

    const stPenned = sess.getState();
    assert.equal(stPenned.caught, 1);
    assert.equal(stPenned.pennedSheep.length, 1);
    assert.equal(stPenned.pennedSheep[0].topicKey, "t-core");
    assert.equal(sess.getSheepOverride("t-core").hidden, true, "penned real topic sheep must temporarily hide inside pen");
    assert.ok(
      stPenned.floatingTexts.some((f) => f.text.includes("赶进羊圈") && f.text.includes("核心发布任务")),
      `floating score popup must include real topic name, got: ${JSON.stringify(stPenned.floatingTexts)}`
    );

    // Advance past short pen cooldown (PEN_RESPAWN_COOLDOWN_SEC) -> t-core joyfully runs back onto the meadow!
    const stepsForRespawn = Math.ceil((gameMod.PEN_RESPAWN_COOLDOWN_SEC + 0.5) / 0.05);
    for (let i = 0; i < stepsForRespawn; i++) {
      sess.step(0.05, { liveSheep, weather: { windKmh: 0 } });
    }
    const stRespawned = sess.getState();
    assert.equal(stRespawned.pennedSheep.length, 0, "penned real topic sheep must run back out after short cooldown");
    const ovCoreBack = sess.getSheepOverride("t-core");
    assert.equal(ovCoreBack.hidden, false, "respawned real topic sheep must be visible again on meadow");
    assert.ok(ovCoreBack.x < gz.cx, "respawned sheep must emerge outside pen gate");

    // Instant restoration on exit (destroy): getSheepOverride returns null -> renderer immediately restores original positions!
    sess.destroy();
    assert.equal(sess.getSheepOverride("t-core"), null);
    assert.equal(sess.getSheepOverride("t-alert"), null);
    assert.equal(sess.getState().sheep.length, 0);
    assert.equal(sess.getState().pennedSheep.length, 0);
    assert.equal(JSON.stringify(liveSheep), liveSnapshotBefore, "source topic sheep data must remain 100% untouched on exit");

    // 3. Low-sheep fallback (< 4 real sheep): auto-spawns temporary '贪玩小羊' to fill up to 4, removed cleanly on exit
    const fewLiveSheep = [
      { key: "t-only-1", title: "唯一任务", x: 920, y: 720, dir: "SE", state: "working", phase: 0.1 },
      { key: "t-only-2", title: "第二个任务", x: 1080, y: 760, dir: "SW", state: "idle", phase: 0.4 },
    ];
    const fewSess = gameMod.createHerdingSession({
      skinId: "pasture",
      storage: memStorage,
      initialLiveSheep: fewLiveSheep,
      roundDuration: 60,
    });
    const fewState = fewSess.getState();
    assert.equal(fewState.realSheepCount, 2);
    assert.equal(fewState.tempSheepCount, 2, "must spawn 2 temporary playful sheep when only 2 real sheep exist");
    assert.equal(fewState.sheep.length, gameMod.HERDING_MIN_SHEEP);
    assert.equal(fewSess.getExtraSheepRenderItems().length, 2);
    assert.ok(fewSess.getExtraSheepRenderItems().every((s) => s.topicTitle === "贪玩小羊" && s.isTemp));
    fewSess.destroy();
    assert.equal(fewSess.getExtraSheepRenderItems().length, 0, "temporary playful sheep must be cleared on exit");

    // 4. External multi-character DIY skin incorporates real topic name & character catch callout
    const diyCastPack = {
      id: "forest-folk",
      name: "森林童话",
      source: "external",
      sprites: { "sheep-sprout": "./skins/forest-folk/sprout.webp" },
      sheep: {
        sheetLayout: "bipedal-2x4",
        characters: [{ id: "sprout", name: "小芽", sheetKey: "sheep-sprout", role: "normal" }],
      },
      games: {
        herding: {
          supported: true,
          title: "森林赶羊",
          showCharacterTags: true,
          prefixCharacterName: true,
          catchCallouts: ["平安入圈！"],
        },
      },
    };
    sprites.registerExternalSkins([diyCastPack]);
    const folkSess = gameMod.createHerdingSession({
      skinId: "forest-folk",
      storage: memStorage,
      initialLiveSheep: liveSheep,
      roundDuration: 60,
    });
    const fCore = folkSess.getState().sheep.find((s) => s.topicKey === "t-core");
    folkSess._debugSetSheepList([
      { ...fCore, x: gz.cx - 6, y: gz.cy, vx: 50, vy: 0, fleeing: true },
      ...folkSess.getState().sheep.filter((s) => s.topicKey !== "t-core"),
    ]);
    folkSess.step(0.02, { liveSheep, weather: { windKmh: 0 } });
    const fFloats = folkSess.getState().floatingTexts;
    assert.ok(
      fFloats.some((f) => f.text.includes("核心发布任务") && f.subtext.includes("：")),
      `external skin floating popup must combine topic name & character catch flavor, got: ${JSON.stringify(fFloats)}`
    );
    folkSess.destroy();
    sprites.unregisterExternalSkins();

    assert.equal(fetchCalls, 0, "herding game must never issue any backend/network write requests");

    // 5. Renderer & app wiring assertions for in-place herding
    const rendererSrc = fs.readFileSync(path.join(staticDir, "renderer.js"), "utf-8");
    assert.ok(rendererSrc.includes("getSheepOverride"), "renderer.js must apply non-mutating getSheepOverride in overlay mode");
    assert.ok(rendererSrc.includes("renderBackground"), "renderer.js must draw herding goal zone & waves via renderBackground");
    assert.ok(rendererSrc.includes("getLiveSheepSnapshot"), "renderer.js must expose getLiveSheepSnapshot");
  } finally {
    globalThis.fetch = origFetch;
    sprites.unregisterExternalSkins();
  }
});

test("R36: Counting ('草原数羊眼力王') 5-round wave counts, scoring/combo, high-score persistence, skin degradation & zero-intrusion exit", () => {
  sprites.unregisterExternalSkins();

  const memMap = new Map();
  const memStorage = {
    getItem: (k) => (memMap.has(k) ? memMap.get(k) : null),
    setItem: (k, v) => memMap.set(k, String(v)),
    removeItem: (k) => memMap.delete(k),
  };

  let fetchCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = () => {
    fetchCalls += 1;
    throw new Error("counting game must never issue network requests");
  };

  try {
    // 1. Registered as 3rd built-in live overlay game
    const games = gameMod.listGames();
    const countingDef = games.find((g) => g.id === gameMod.COUNTING_GAME_ID);
    assert.ok(countingDef, "counting game must be registered in listGames()");
    assert.equal(countingDef.mode, "overlay");
    assert.equal(gameMod.isGameSupportedForSkin("counting", "pasture"), true);
    assert.equal(gameMod.isGameSupportedForSkin("counting", "shanshui"), true);

    // 2. Deterministic wave generation across all 5 rounds: exact true sheep & decoy counts + escalating difficulty
    let seed = 42;
    const seededRng = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const waves = [1, 2, 3, 4, 5].map((r) => gameMod.generateCountingWave(r, { rng: seededRng }));
    for (let idx = 0; idx < waves.length; idx++) {
      const w = waves[idx];
      assert.equal(w.round, idx + 1);
      const actualTrue = w.runners.filter((rn) => !rn.isDecoy).length;
      const actualDecoy = w.runners.filter((rn) => rn.isDecoy).length;
      assert.equal(w.trueCount, actualTrue, `round ${w.round} trueCount must match non-decoy runners`);
      assert.equal(w.decoyCount, actualDecoy, `round ${w.round} decoyCount must match decoy runners`);
      assert.ok(w.decoyCount >= 1 && w.decoyCount <= 3, `round ${w.round} decoyCount must be 1..3`);
      assert.equal(w.totalCount, actualTrue + actualDecoy);
    }
    assert.equal(waves[0].twoWay, false, "round 1 should be single-direction warm-up");
    assert.equal(waves[4].twoWay, true, "round 5 should be two-way crisscrossing");
    assert.ok(waves[4].trueCount > waves[0].trueCount, "round 5 should have more true sheep than round 1");

    // 3. Scoring & combo multiplier rules (PERFECT +100 with combo, ±1 -> +40, diff>=2 -> 0)
    const p1 = gameMod.evaluateCountingGuess(10, 10, 0);
    assert.equal(p1.grade, "perfect");
    assert.equal(p1.points, 100);
    assert.equal(p1.nextCombo, 1);

    const p2 = gameMod.evaluateCountingGuess(12, 12, p1.nextCombo);
    assert.equal(p2.grade, "perfect");
    assert.equal(p2.points, 125);
    assert.equal(p2.nextCombo, 2);

    const p3 = gameMod.evaluateCountingGuess(14, 14, p2.nextCombo);
    assert.equal(p3.grade, "perfect");
    assert.equal(p3.points, 150);
    assert.equal(p3.nextCombo, 3);

    const c1 = gameMod.evaluateCountingGuess(10, 11, p3.nextCombo);
    assert.equal(c1.grade, "close");
    assert.equal(c1.points, 40);
    assert.equal(c1.nextCombo, 0, "close hit resets perfect streak");

    const m1 = gameMod.evaluateCountingGuess(7, 11, 2);
    assert.equal(m1.grade, "miss");
    assert.equal(m1.points, 0);
    assert.equal(m1.nextCombo, 0);

    // 4. Full 5-round session lifecycle, keyboard controls, reveal copy, summary & localStorage persistence
    let finishedSummary = null;
    const sess = gameMod.createCountingSession({
      skinId: "pasture",
      storage: memStorage,
      rng: seededRng,
      countdownSec: 0.3,
      answerTimeoutSec: 10,
      revealDurationSec: 1.0,
      onFinish: (sum) => { finishedSummary = sum; },
    });

    // Zero-intrusion invariants: never overrides real sheep or replaces Collie
    assert.equal(sess.getSheepOverride("t-real-1"), null);
    assert.equal(sess.getPlayerRenderY(), null);
    assert.equal(sess.getPhase(), "countdown");

    // Play through all 5 rounds (R1-R3 perfect, R4 off-by-1, R5 perfect)
    for (let r = 1; r <= 5; r++) {
      assert.equal(sess.getState().round, r);
      // Advance past countdown into running
      for (let i = 0; i < 10 && sess.getPhase() === "countdown"; i++) sess.step(0.05);
      assert.equal(sess.getPhase(), "running");

      // Advance until all runners cross & exit -> answering phase
      let guard = 0;
      while (sess.getPhase() === "running" && guard < 600) {
        sess.step(0.05);
        guard++;
      }
      assert.equal(sess.getPhase(), "answering", `round ${r} must transition to answering after all runners exit`);

      const waveInfo = sess.getState().currentWave;
      const targetGuess = r === 4 ? waveInfo.trueCount - 1 : waveInfo.trueCount;

      if (r === 1) {
        // Test digit input + Backspace + ArrowUp/ArrowDown + Enter
        sess.setKeyState("9", true);
        assert.equal(sess.getState().guessValue, 9);
        sess.setKeyState("Backspace", true);
        assert.equal(sess.getState().guessValue, 0);
        for (const ch of String(targetGuess)) sess.setKeyState(ch, true);
        sess.setKeyState("ArrowUp", true);
        sess.setKeyState("ArrowDown", true);
        assert.equal(sess.getState().guessValue, targetGuess);
        sess.setKeyState("Enter", true);
      } else {
        sess.setGuess(targetGuess);
        sess.submitAnswer();
      }

      assert.equal(sess.getPhase(), "reveal");
      const rev = sess.getState().lastReveal;
      assert.ok(rev);
      assert.equal(rev.revealLine, `真羊 ${waveInfo.trueCount} 只，另混入 ${waveInfo.decoyCount} 只淘气牧犬！`);
      if (r === 4) {
        assert.equal(rev.grade, "close");
        assert.equal(rev.points, 40);
      } else {
        assert.equal(rev.grade, "perfect");
      }

      // Advance to next round (or finish on round 5)
      sess.advanceFromReveal();
    }

    assert.equal(sess.getPhase(), "finished");
    assert.ok(finishedSummary, "onFinish must fire after round 5");
    // Expected score: R1(100) + R2(125) + R3(150) + R4(40) + R5(100) = 515
    assert.equal(finishedSummary.score, 515);
    assert.equal(finishedSummary.perfectCount, 4);
    assert.equal(finishedSummary.maxCombo, 3);
    assert.equal(finishedSummary.isNewBest, true);
    assert.ok(finishedSummary.verdictTitle.length > 0);
    assert.ok(finishedSummary.breakdownText.includes("R1 ✓(") && finishedSummary.breakdownText.includes("R4 ±1("));

    // Verify high score persisted in localStorage
    const savedRec = gameMod.getHighScoreRecord("counting", memStorage);
    assert.equal(savedRec.bestScore, 515);
    assert.equal(savedRec.bestCaught, 4);
    assert.equal(savedRec.bestCombo, 3);
    assert.equal(savedRec.plays, 1);

    // Verify daily playtime tracker records counting playtime cleanly
    const tracker = gameMod.createPlaytimeTracker({ storage: memStorage, flushIntervalSec: 1 });
    tracker.startSession("counting");
    tracker.tick(1.0, 0);
    tracker.tick(1.0, 0);
    const snapTime = tracker.endSession();
    assert.ok(snapTime.byGame.counting >= 2, "daily playtime must accumulate under byGame.counting");

    // 5. Unadapted third-party skin degrades cleanly to unsupported
    const unadaptedSkin = { id: "plain-diy", name: "极简皮肤", source: "external", games: {} };
    sprites.registerExternalSkins([unadaptedSkin]);
    assert.equal(gameMod.isGameSupportedForSkin("counting", "plain-diy", unadaptedSkin), false);
    sprites.unregisterExternalSkins();

    // 6. External DIY skin pack supports counting with custom decoy accessory & reveal template
    const diyCountSkin = {
      id: "forest-folk",
      name: "森林童话",
      source: "external",
      games: {
        counting: {
          supported: true,
          title: "林间数羊眼力王",
          decoyLabel: "伪装小狐狸",
          decoySprite: "pet",
          decoyAccessory: "disguise",
          revealTemplate: "真羊 {trueCount} 只，另混入 {decoyCount} 只{decoyLabel}！",
        },
      },
    };
    sprites.registerExternalSkins([diyCountSkin]);
    assert.equal(gameMod.isGameSupportedForSkin("counting", "forest-folk", diyCountSkin), true);
    const cTheme = gameMod.getGameTheme("counting", "forest-folk", diyCountSkin);
    assert.equal(cTheme.decoyAccessory, "disguise");
    const cSess = gameMod.createCountingSession({
      skinId: "forest-folk",
      storage: memStorage,
      initialForceWave: { forceTrueCount: 11, forceDecoyCount: 2 },
    });
    cSess._debugSkipToAnswering();
    const cRev = cSess.submitAnswer(11);
    assert.equal(cRev.grade, "perfect");
    assert.equal(cRev.revealLine, `真羊 11 只，另混入 2 只${cTheme.decoyLabel}！`);
    cSess.destroy();
    assert.equal(cSess.getExtraSheepRenderItems().length, 0);
    assert.equal(cSess.getState().currentWave, null);
    sprites.unregisterExternalSkins();

    // 7. Esc/destroy cleanup leaves zero residuals
    sess.destroy();
    assert.equal(sess.isActive(), false);
    assert.equal(sess.getExtraSheepRenderItems().length, 0);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = origFetch;
    sprites.unregisterExternalSkins();
  }
});

test("R37: Pending reminder strip never overlaps latest message, hides immediately on locate click, handles tall review notes & supports session dismiss", () => {
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const cssSrc = fs.readFileSync(path.resolve(baseDir, "../static/style.css"), "utf-8");

  // 1. CSS layout guard: .pending-float-bar must be in-flow (no absolute overlay on .popover-body)
  const floatRuleMatch = cssSrc.match(/\.pending-float-bar\s*\{[^}]*\}/);
  assert.ok(floatRuleMatch, ".pending-float-bar rule must exist");
  assert.equal(/position\s*:\s*absolute/i.test(floatRuleMatch[0]), false, ".pending-float-bar must NOT use position: absolute overlay");
  assert.equal(/bottom\s*:\s*calc\(100%/i.test(floatRuleMatch[0]), false, ".pending-float-bar must NOT float upward over .popover-body");
  assert.ok(cssSrc.includes(".pending-float-bar.is-review"), ".pending-float-bar.is-review muted styling must exist");
  assert.ok(cssSrc.includes(".pending-float-close"), ".pending-float-close button styling must exist");

  // 2. Full DOM interaction test: review note (--check) offscreen -> click locate -> immediate hide + tall message block:"end" + scrollend settle + close dismiss
  const makeClassList = (init = []) => {
    const set = new Set(init);
    return {
      add: (...cs) => cs.forEach((c) => set.add(c)),
      remove: (...cs) => cs.forEach((c) => set.delete(c)),
      toggle: (c, force) => {
        if (force === undefined) { if (set.has(c)) { set.delete(c); return false; } set.add(c); return true; }
        if (force) set.add(c); else set.delete(c);
        return Boolean(force);
      },
      contains: (c) => set.has(c),
    };
  };
  const makeEl = (tag, cls = "", id = "") => {
    const listeners = new Map();
    const classSet = new Set(cls ? cls.split(/\s+/).filter(Boolean) : []);
    const node = {
      tagName: String(tag || "div").toUpperCase(),
      id,
      get className() { return Array.from(classSet).join(" "); },
      set className(v) {
        classSet.clear();
        String(v || "").split(/\s+/).filter(Boolean).forEach((c) => classSet.add(c));
      },
      classList: {
        add: (...cs) => cs.forEach((c) => classSet.add(c)),
        remove: (...cs) => cs.forEach((c) => classSet.delete(c)),
        toggle: (c, force) => {
          if (force === undefined) { if (classSet.has(c)) { classSet.delete(c); return false; } classSet.add(c); return true; }
          if (force) classSet.add(c); else classSet.delete(c);
          return Boolean(force);
        },
        contains: (c) => classSet.has(c),
      },
      dataset: {},
      style: {},
      attributes: {},
      children: [],
      hidden: false,
      disabled: false,
      scrollTop: 0,
      scrollHeight: 900,
      clientHeight: 360,
      _rect: { left: 100, top: 100, width: 420, height: 360, right: 520, bottom: 460 },
      _scrollIntoViewCalls: [],
      textContent: "",
      parentNode: null,
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k] ?? null; },
      appendChild(ch) {
        if (ch && typeof ch === "object") { ch.parentNode = this; this.children.push(ch); }
        return ch;
      },
      append(...xs) {
        for (const x of xs) {
          if (x && typeof x === "object") { x.parentNode = this; this.children.push(x); }
        }
      },
      replaceChildren(...xs) {
        this.children = [];
        this.append(...xs);
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      dispatch(ev, payload = {}) {
        const event = {
          type: ev,
          target: node,
          preventDefault() { this.defaultPrevented = true; },
          stopPropagation() { this.propagationStopped = true; },
          ...payload,
        };
        for (const fn of listeners.get(ev) || []) fn(event);
        return event;
      },
      closest(sel) {
        let cur = this;
        const clsName = sel.startsWith(".") ? sel.slice(1) : "";
        while (cur) {
          if (clsName && cur.classList && cur.classList.contains(clsName)) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      getBoundingClientRect() { return this._rect; },
      scrollIntoView(opts) { this._scrollIntoViewCalls.push(opts); },
      scrollTo(opts) { if (opts && Number.isFinite(opts.top)) this.scrollTop = opts.top; },
      querySelectorAll(sel) {
        const out = [];
        const match = (n) => {
          if (!n || typeof n !== "object") return false;
          if (sel.startsWith(".")) {
            const parts = sel.split(".").filter(Boolean);
            return parts.every((c) => n.classList && n.classList.contains(c));
          }
          return n.tagName === sel.toUpperCase();
        };
        const walk = (n) => {
          for (const ch of n.children || []) {
            if (match(ch)) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    };
    return node;
  };
  const walkText = (n) => {
    if (!n) return "";
    if (n.nodeType === 3) return n.textContent || "";
    return (n.textContent || "") + (n.children || []).map(walkText).join("");
  };

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  const rootEl = makeEl("aside", "popover", "popover");
  const titleEl = makeEl("div", "popover-title", "popover-title");
  const subEl = makeEl("div", "popover-sub", "popover-sub");
  const extraEl = makeEl("div", "popover-extra", "popover-extra");
  const bodyEl = makeEl("div", "popover-body", "popover-body");
  const footEl = makeEl("div", "popover-foot", "popover-foot");
  const closeBtn = makeEl("button", "popover-close", "popover-close");
  const byId = {
    popover: rootEl, "popover-title": titleEl, "popover-sub": subEl,
    "popover-extra": extraEl, "popover-body": bodyEl, "popover-foot": footEl, "popover-close": closeBtn,
  };
  globalThis.document = {
    createElement: (t) => makeEl(t),
    createElementNS: (_ns, t) => makeEl(t),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t || "") }),
    createDocumentFragment: () => { const f = makeEl("#FRAGMENT"); f._isFrag = true; return f; },
    getElementById: (id) => byId[id] || null,
    addEventListener: () => {},
    querySelector: () => null,
    body: makeEl("body"),
  };
  globalThis.window = { innerWidth: 1280, innerHeight: 800, addEventListener: () => {} };
  globalThis.requestAnimationFrame = () => 0;

  try {
    const now = Date.now();
    const mem = new Map();
    const live = store.createLiveStore({
      storage: { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)) },
    });
    live.state.stateSnap = { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] };
    live.state.superSnap = {
      router: { alive: true, status: "idle" },
      topics: [{ topic: "日常排查", root_id: "r8292", latest_at: new Date(now).toISOString() }],
      pending: [
        { id: "e901", kind: "check", topic: "日常排查", summary: "历史 MR 巡检结果汇总", options: [] },
      ],
      entries: [
        { id: "e901", role: "collie", topic: "日常排查", at: new Date(now - 60_000).toISOString(), text: "历史 MR 巡检结果汇总（较长便签内容）", check: true },
        { id: "e902", role: "collie", topic: "日常排查", at: new Date(now).toISOString(), text: "最新一条回复消息，必须完整可见零遮挡。" },
      ],
      workers: [],
    };
    live.recompute("init-r37");

    const fakeActions = {
      fetchTopicView: async () => null,
      fetchEntryById: async () => ({ entry: null, entries: [] }),
      dismissCard: async () => ({ ok: true }),
      sendTopicReply: async () => ({ ok: true }),
      pickDecision: async () => ({ ok: true }),
      replyDecision: async () => ({ ok: true }),
    };

    const stage = makeEl("div", "stage", "stage");
    stage._rect = { left: 0, top: 0, width: 1280, height: 800, right: 1280, bottom: 800 };
    rootEl.parentElement = stage;
    const drw = drawer.createDrawer({
      root: rootEl,
      arrowEl: makeEl("div"),
      titleEl,
      subEl,
      extraEl,
      bodyEl,
      footEl,
      widenBtn: makeEl("button"),
      closeBtn,
      storage: { getItem: () => null, setItem() {} },
      store: live,
      actions: fakeActions,
      toast: () => {},
    });
    drw.open("topic", "日常排查", { anchor: { x: 400, y: 300 } });

    const floatBar = footEl.querySelector(".pending-float-bar");
    const closeFloatBtn = footEl.querySelector(".pending-float-close");
    assert.ok(floatBar && closeFloatBtn, "Independent pending strip & close button must render in footer");

    const msg901 = bodyEl.querySelectorAll(".chat-msg").find((m) => m.dataset.entryId === "e901");
    const decWrap901 = msg901.querySelector(".chat-msg-decision-wrap");
    assert.ok(decWrap901 && walkText(decWrap901).includes("已阅收起"), "--check card must expose clear one-click 「✓ 已阅收起」 button");

    // Case A: Target message is ALREADY inside viewport -> strip stays hidden
    msg901._rect = { left: 100, top: 140, width: 400, height: 120, right: 500, bottom: 260 };
    decWrap901._rect = { left: 100, top: 210, width: 400, height: 50, right: 500, bottom: 260 };
    bodyEl.dispatch("scroll");
    assert.equal(floatBar.hidden, true, "Strip must stay hidden when review note is already in viewport");

    // Case B: Tall review note (> viewport height 360px) scrolled above viewport -> strip appears with muted review style & clear non-unread copy
    msg901._rect = { left: 100, top: -520, width: 400, height: 480, right: 500, bottom: -40 };
    decWrap901._rect = { left: 100, top: -90, width: 400, height: 50, right: 500, bottom: -40 };
    bodyEl.dispatch("scroll");
    assert.equal(floatBar.hidden, false, "Strip appears when review note scrolls above viewport");
    assert.equal(floatBar.classList.contains("is-review"), true, "Review note strip uses subtle .is-review style");
    assert.equal(walkText(floatBar), "未勾选便签（1 条）· ↑ 定位查看");

    // Case C: Clicking locate IMMEDIATELY hides strip BEFORE smooth scroll finishes, and uses block:"end" for tall message!
    floatBar.dispatch("click", { isTrusted: true });
    assert.equal(floatBar.hidden, true, "Strip must hide IMMEDIATELY upon clicking locate");
    assert.equal(msg901._scrollIntoViewCalls.length, 1);
    assert.deepEqual(msg901._scrollIntoViewCalls[0], { behavior: "smooth", block: "end" });

    // During smooth scroll flight, intermediate scroll events must NOT flicker strip back on
    bodyEl.dispatch("scroll");
    assert.equal(floatBar.hidden, true, "Strip must NOT flicker back during smooth scroll flight");

    // Once scroll lands (target & decision controls now in viewport) and scrollend fires -> strip STAYS hidden!
    msg901._rect = { left: 100, top: -20, width: 400, height: 480, right: 500, bottom: 460 };
    decWrap901._rect = { left: 100, top: 400, width: 400, height: 50, right: 500, bottom: 450 };
    bodyEl.dispatch("scrollend");
    assert.equal(floatBar.hidden, true, "Strip must STAY hidden after scrollend lands on target message");

    // Case D: User scrolls away again -> strip returns; clicking × dismisses it for current session
    msg901._rect = { left: 100, top: -520, width: 400, height: 480, right: 500, bottom: -40 };
    decWrap901._rect = { left: 100, top: -90, width: 400, height: 50, right: 500, bottom: -40 };
    bodyEl.dispatch("scroll");
    assert.equal(floatBar.hidden, false);
    closeFloatBtn.dispatch("click", { isTrusted: true });
    assert.equal(floatBar.hidden, true, "Clicking × hides strip immediately");
    bodyEl.dispatch("scroll");
    assert.equal(floatBar.hidden, true, "Dismissed strip stays hidden for that entry in current session");

    drw.close();
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.requestAnimationFrame = prevRaf;
  }
});

test("PR9 review fixes: BUILTIN_GAMES_SUPPORTED counting, null-proto sheep positions, deduplicated Trough hide-cost, single-sprite Leapfrog & Counting, renderer drag/contextmenu", () => {
  // 1. BUILTIN_GAMES_SUPPORTED includes counting for both pasture and shanshui
  const pastureCfg = sprites.getSkinConfig("pasture");
  const shanshuiCfg = sprites.getSkinConfig("shanshui");
  assert.equal(pastureCfg.games.counting?.supported, true);
  assert.equal(shanshuiCfg.games.counting?.supported, true);

  // 2. normalizeCustomSheepPositions returns null-prototype object and drops prototype pollution keys
  const normPos = store.normalizeCustomSheepPositions({
    "话题A": { x: 800, y: 600 },
    "__proto__": { x: 700, y: 550 },
    "constructor": { x: 710, y: 560 },
    "prototype": { x: 720, y: 570 },
  });
  assert.equal(Object.getPrototypeOf(normPos), null, "normalizeCustomSheepPositions must return Object.create(null)");
  assert.deepEqual(normPos["话题A"], { x: 800, y: 600 });
  assert.equal("constructor" in normPos, false);
  assert.equal("prototype" in normPos, false);

  // 3. Single-sprite external skin renders full image (5-arg drawImage) in Leapfrog.renderPlayer & Counting.renderExtraSheep
  const prevSkins = sprites.getExternalSkins ? sprites.getExternalSkins() : [];
  try {
    sprites.registerExternalSkins([
      {
        id: "single-diy",
        name: "单图测试皮肤",
        shortName: "单图",
        source: "external",
        backdrops: { day: "./skins/single-diy/bg.png" },
        pet: { sheetLayout: "single", sprite: "./skins/single-diy/pet.png", baseHeight: 120 },
        games: {
          leapfrog: { supported: true, title: "单图跳羊" },
          counting: {
            supported: true,
            title: "单图数羊",
            decoySprite: "pet",
            sprites: { decoy: "./skins/single-diy/decoy.png" },
          },
        },
      },
    ]);

    const singlePetImg = { naturalWidth: 300, naturalHeight: 400, width: 300, height: 400 };
    const singleDecoyImg = { naturalWidth: 256, naturalHeight: 320, width: 256, height: 320 };
    const drawCalls = [];
    const mockCtx = {
      save() {},
      restore() {},
      translate() {},
      rotate() {},
      scale() {},
      beginPath() {},
      ellipse() {},
      arc() {},
      arcTo() {},
      moveTo() {},
      lineTo() {},
      quadraticCurveTo() {},
      closePath() {},
      fill() {},
      stroke() {},
      setLineDash() {},
      fillRect() {},
      strokeRect() {},
      drawImage(...args) { drawCalls.push(args); },
    };
    const mockAssets = {
      getBakedImage(key) {
        if (key === "pet-single") return singlePetImg;
        if (key === "game:counting:decoy") return singleDecoyImg;
        return null;
      },
      getPetSheet() { return null; },
      getSkinConfig: () => sprites.getSkinConfig("single-diy"),
      getSkinId: () => "single-diy",
    };

    const lf = gameMod.createLeapfrogSession({ skinId: "single-diy" });
    lf.renderPlayer(mockCtx, {
      assets: mockAssets,
      CreaturesMod: { drawContactShadow() {}, drawRouterPet() { return { topY: 100 }; } },
      wState: { nightAlpha: 0 },
      coat: "border-collie",
      animClock: 1.2,
    });
    assert.ok(
      drawCalls.some((a) => a[0] === singlePetImg && a.length === 5),
      "Leapfrog.renderPlayer must draw single-sprite pet with full-image 5-arg drawImage"
    );

    drawCalls.length = 0;
    const cnt = gameMod.createCountingSession({ skinId: "single-diy" });
    cnt.renderExtraSheep(
      mockCtx,
      { id: "d1", isDecoy: true, x: 960, y: 680, vx: 180, vy: 0, dir: "SE", gaitPhase: 1.5, hopY: 0 },
      {
        assets: mockAssets,
        CreaturesMod: { drawContactShadow() {}, drawRouterPet() { return { topY: 100 }; } },
        wState: { nightAlpha: 0 },
        animClock: 1.2,
      }
    );
    assert.ok(
      drawCalls.some((a) => a[0] === singleDecoyImg && a.length === 5),
      "Counting.renderExtraSheep must draw single-sprite games.counting.sprites.decoy with full-image 5-arg drawImage"
    );
  } finally {
    sprites.registerExternalSkins(prevSkins);
  }

  // 4. Verify renderer.js uses sheepDrag.key and guards contextmenu with isGameActive()
  const staticDir = fileURLToPath(new URL("../static/", import.meta.url));
  const rendererSrc = fs.readFileSync(path.join(staticDir, "renderer.js"), "utf8");
  assert.ok(!rendererSrc.includes("sheepDrag.topicKey"), "renderer.js must not reference undefined sheepDrag.topicKey");
  assert.ok(rendererSrc.includes("topicKey: sheepDrag.key"), "renderer.js lifted drag sheep must pass sheepDrag.key");
  assert.match(rendererSrc, /canvas\.addEventListener\("contextmenu",\s*\(e\)\s*=>\s*\{\s*if\s*\(isGameActive\(\)\)\s*return;/);

  // 5. Verify app.js tooltip mentions 数羊眼力王 and drawer.js has no duplicate quota-mask-btn
  const appSrc = fs.readFileSync(path.join(staticDir, "app.js"), "utf8");
  assert.ok(appSrc.includes("牧羊赶圈 / 跳山羊 / 草原数羊眼力王"), "syncGameButtonSupportUI tooltip must include counting game");
  const drawerSrc = fs.readFileSync(path.join(staticDir, "drawer.js"), "utf8");
  assert.ok(!drawerSrc.includes("quota-mask-btn"), "Trough popover must not render duplicate quota-mask-btn alongside #quota-toggle-hide-cost");
});

test("pet.variants selection, localStorage persistence, game theme overrides & backward compatibility", () => {
  const mem = new Map();
  const mockStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
  };

  assert.deepEqual(sprites.getPetVariants("pasture"), []);
  assert.equal(sprites.getSelectedPetVariantId("pasture", mockStorage), null);
  assert.equal(sprites.getActivePetVariant("pasture", mockStorage), null);

  // Built-in shanshui ink-wash pet.variants: default collie (4-dir sheet-2x4) + 4 single ink-wash characters
  const ssVars = sprites.getPetVariants("shanshui");
  assert.deepEqual(ssVars.map((v) => v.id), ["collie", "crane", "swordsman", "angler", "panda"]);
  assert.equal(sprites.getSelectedPetVariantId("shanshui", mockStorage), "collie");
  assert.equal(ssVars[0].sheetLayout, "sheet-2x4");
  assert.equal(ssVars[0].sprite, "./assets/skins/shanshui/sprites/collie-sheet.webp");
  assert.equal(ssVars[0].sleepSprite, "./assets/skins/shanshui/sprites/collie-sleep.webp");
  for (const v of ssVars) {
    assert.ok(v.id && v.name && v.icon && v.sprite && v.sheetLayout);
    assert.ok(Number.isFinite(v.baseHeight) && v.baseHeight >= 100);
    assert.ok(v.playerLabel && v.actionCallout);
    assert.ok(Array.isArray(v.jumpCallouts) && v.jumpCallouts.length >= 3);
    assert.ok(Array.isArray(v.tumbleCallouts) && v.tumbleCallouts.length >= 3);
  }
  const ssBank = sprites.createAssetBank(null, "shanshui");
  for (const id of ["crane", "swordsman", "angler", "panda"]) {
    const v = ssVars.find((x) => x.id === id);
    assert.equal(v.sheetLayout, "single");
    assert.equal(v.sprite, `./assets/skins/shanshui/sprites/pet-${id}.webp`);
    assert.equal(ssBank.resolvePath(`pet-variant:${id}`), `./assets/skins/shanshui/sprites/pet-${id}.webp`);
  }
  const pickedCrane = sprites.setSelectedPetVariantId("shanshui", "crane", mockStorage);
  assert.equal(pickedCrane.id, "crane");
  const craneSpec = sprites.resolvePetRenderSpec("shanshui", "stand", undefined, mockStorage);
  assert.equal(craneSpec.sheetLayout, "single");
  assert.equal(craneSpec.spriteKey, "pet-variant:crane");
  assert.equal(craneSpec.baseHeight, 146);
  assert.equal(gameMod.getGameTheme("leapfrog", "shanshui").playerLabel, "丹顶仙鹤");
  assert.equal(gameMod.getGameTheme("herding", "shanshui").actionCallout, "清唳一声，诸君入画！");
  assert.equal(sprites.getSkinBubble("shanshui", "hero"), "清唳一声，诸君入画！");
  // Reset shanshui variant back to default collie
  sprites.setSelectedPetVariantId("shanshui", "collie", mockStorage);

  const prevSkins = sprites.listSkins().filter((s) => s.source === "external");
  try {
    sprites.registerExternalSkins([
      {
        id: "variants-test",
        name: "林间奇旅",
        shortName: "林旅",
        source: "external",
        backdrops: { day: "./skins/variants-test/bg.webp" },
        pet: {
          sheetLayout: "single",
          sprite: "./skins/variants-test/ranger.webp",
          baseHeight: 142,
          variants: [
            {
              id: "ranger",
              name: "巡林客",
              icon: "🏹",
              sprite: "./skins/variants-test/ranger.webp",
              playerLabel: "巡林客",
              actionCallout: "循风前行！",
              jumpCallouts: ["林间跃步！"],
              tumbleCallouts: ["踩到松果了…"],
            },
            {
              id: "fox",
              name: "赤狐",
              icon: "🦊",
              sprite: "./skins/variants-test/fox.webp",
              jumpSprite: "./skins/variants-test/fox-jump.webp",
              playerLabel: "赤狐",
              actionCallout: "赤狐哨兵已就位！",
              jumpCallouts: ["轻盈一跃！"],
            },
          ],
        },
        games: {
          herding: { supported: true, title: "林间集结", playerLabel: "守林人" },
          leapfrog: { supported: true, title: "跃过树桩", playerLabel: "守林人" },
        },
      },
    ]);

    const vars = sprites.getPetVariants("variants-test");
    assert.equal(vars.length, 2);
    assert.equal(sprites.getSelectedPetVariantId("variants-test", mockStorage), "ranger");
    assert.equal(sprites.getActivePetVariant("variants-test", mockStorage).name, "巡林客");

    const picked = sprites.setSelectedPetVariantId("variants-test", "fox", mockStorage);
    assert.equal(picked.id, "fox");
    assert.equal(sprites.getSelectedPetVariantId("variants-test", mockStorage), "fox");
    assert.ok(mem.get(sprites.PET_VARIANT_STORAGE_KEY).includes("fox"));

    const jumpSpec = sprites.resolvePetRenderSpec("variants-test", "jump", undefined, mockStorage);
    assert.equal(jumpSpec.spriteKey, "pet-variant:fox:jump");
    assert.equal(jumpSpec.fallbackSpriteKey, "pet-variant:fox");
    assert.equal(jumpSpec.sheetLayout, "single");

    const leapTheme = gameMod.getGameTheme("leapfrog", "variants-test");
    assert.equal(leapTheme.supported, true);
    assert.equal(leapTheme.playerLabel, "赤狐");
    assert.deepEqual(leapTheme.jumpCallouts, ["轻盈一跃！"]);

    const herdTheme = gameMod.getGameTheme("herding", "variants-test");
    assert.equal(herdTheme.playerLabel, "赤狐");
    assert.equal(herdTheme.actionCallout, "赤狐哨兵已就位！");
  } finally {
    sprites.registerExternalSkins(prevSkins);
  }
});

test("R38: Skin audio protocol (files > preset > default pasture), 5 WebAudio presets, mute gate, 2s throttle & game/app wiring", async () => {
  // 1. Built-in skins audio defaults: shanshui uses shanshui preset; pasture uses classic MP3 (audio: null)
  assert.equal(sprites.BUILTIN_SKINS.pasture.audio, null);
  assert.equal(sprites.BUILTIN_SKINS.shanshui.audio.preset, "shanshui");
  assert.equal(sprites.getSkinAudioConfig("shanshui").preset, "shanshui");
  assert.equal(sprites.getSkinAudioConfig("pasture"), null);

  // 2. External skin manifest audio normalization (valid preset/files kept; unknown preset/events stripped; legacy null)
  const normValid = sprites.normalizeExternalSkinManifest({
    id: "audio-demo",
    name: "音效测试皮肤",
    backdrops: { day: "./skins/audio-demo/bg.webp" },
    audio: {
      preset: "xianxia",
      files: {
        hero: "./skins/audio-demo/audio/hero.mp3",
        score: "./skins/audio-demo/audio/score.ogg",
        invalidEvent: "./skins/audio-demo/audio/nope.mp3",
      },
    },
  });
  assert.equal(normValid.audio.preset, "xianxia");
  assert.deepEqual(normValid.audio.files, {
    hero: "./skins/audio-demo/audio/hero.mp3",
    score: "./skins/audio-demo/audio/score.ogg",
  });

  const normLegacy = sprites.normalizeExternalSkinManifest({
    id: "legacy-demo",
    name: "旧皮肤",
    backdrops: { day: "./skins/legacy-demo/bg.webp" },
  });
  assert.equal(normLegacy.audio, null);

  const normBad = sprites.normalizeExternalSkinManifest({
    id: "bad-audio",
    name: "无效音效皮肤",
    backdrops: { day: "./skins/bad-audio/bg.webp" },
    audio: { preset: "unknown-style", files: { nope: "./skins/bad-audio/x.mp3" } },
  });
  assert.equal(normBad.audio, null);

  // 3. Full-featured mock AudioContext to observe oscillators, filters, noise buffers & decoded buffers
  let oscCreated = 0;
  let bufPlayed = 0;
  let ctxConstructed = 0;
  function makeParam() {
    return {
      setValueAtTime() {},
      linearRampToValueAtTime() {},
      exponentialRampToValueAtTime() {},
    };
  }
  class RichFakeAudioCtx {
    constructor() {
      ctxConstructed++;
      this.state = "running";
      this.currentTime = 1.0;
      this.sampleRate = 44100;
      this.destination = {};
    }
    resume() { return Promise.resolve(); }
    decodeAudioData(arr) { return Promise.resolve({ duration: 0.4, byteLength: arr.byteLength }); }
    createOscillator() {
      oscCreated++;
      return { type: "sine", frequency: makeParam(), connect() {}, start() {}, stop() {} };
    }
    createGain() { return { gain: makeParam(), connect() {} }; }
    createBiquadFilter() { return { type: "lowpass", frequency: makeParam(), Q: makeParam(), connect() {} }; }
    createBuffer(ch, len, sr) {
      return { sampleRate: sr, getChannelData: () => new Float32Array(len) };
    }
    createBufferSource() {
      return {
        buffer: null,
        connect() {},
        start() { bufPlayed++; },
        stop() {},
      };
    }
  }

  // 4. Mute gate: zero fetches, zero AudioContext, zero sound across all presets & custom files while muted
  const fetched = [];
  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
  };
  let simClock = 10_000;
  const sfx = sound.createSoundEngine({
    storage: fakeStorage,
    now: () => simClock,
    AudioContext: RichFakeAudioCtx,
    fetch: async (url) => {
      fetched.push(url);
      if (url.includes("broken")) return { ok: false, status: 404 };
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(32) };
    },
  });

  sfx.setSkinAudio({
    preset: "arcade8bit",
    files: { hero: "./skins/demo/audio/hero.mp3", score: "./skins/demo/audio/broken.mp3" },
  });
  for (const ev of sound.AUDIO_EVENTS) {
    assert.equal(sfx.playEvent(ev, { force: true }), false, `Muted playEvent(${ev}) must return false`);
  }
  assert.equal(fetched.length, 0, "Muted sound engine must issue 0 fetches even with skin audio.files");
  assert.equal(ctxConstructed, 0, "Muted sound engine must not instantiate AudioContext");

  // 5. All 5 built-in presets synthesize all 7 events cleanly with zero network fetches
  assert.deepEqual([...sound.AUDIO_PRESETS], ["shanshui", "arcade8bit", "xianxia", "moba", "cartoon"]);
  sfx.setSkinAudio({ preset: "shanshui" });
  sfx.setEnabled(true);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fetched.length, 0, "Preset-only skin must issue 0 network fetches (zero-footprint WebAudio)");

  for (const preset of sound.AUDIO_PRESETS) {
    sfx.setSkinAudio({ preset });
    for (const ev of sound.AUDIO_EVENTS) {
      const beforeOsc = oscCreated;
      assert.equal(sfx.resolveEventSource(ev).tier, "preset");
      assert.equal(sfx.resolveEventSource(ev).preset, preset);
      assert.equal(sfx.playEvent(ev, { force: true }), true, `${preset}.${ev} must synthesize cleanly`);
      assert.ok(oscCreated > beforeOsc, `${preset}.${ev} must create at least one oscillator`);
    }
  }
  assert.equal(fetched.length, 0, "Playing all 5 presets x 7 events must perform 0 network fetches");

  // 6. Priority chain: custom file > preset > default pasture + automatic fallback on broken file
  sfx.setSkinAudio({
    preset: "moba",
    files: {
      hero: "./skins/demo/audio/hero.mp3",
      score: "./skins/demo/audio/broken.mp3",
    },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(fetched.includes("./skins/demo/audio/hero.mp3"), "Custom audio file must lazy-fetch when enabled");
  assert.equal(sfx.resolveEventSource("hero").tier, "file");
  assert.equal(sfx.resolveEventSource("jump").tier, "preset");

  // Cached custom file plays via AudioBufferSource (no preset oscillator needed)
  const bufBefore = bufPlayed;
  const oscBeforeHero = oscCreated;
  assert.equal(sfx.playEvent("hero", { force: true }), true);
  assert.equal(bufPlayed, bufBefore + 1, "Custom hero.mp3 must play decoded AudioBuffer");
  assert.equal(oscCreated, oscBeforeHero, "Custom hero.mp3 should not invoke preset synth when decoded");

  // Broken custom file (score -> 404) automatically falls back to moba preset synth!
  const oscBeforeFallback = oscCreated;
  assert.equal(sfx.playEvent("score", { force: true }), true);
  assert.ok(oscCreated > oscBeforeFallback, "Failed custom file must fall back to skin preset synth");

  // Clearing skin audio returns to default pasture MP3 tier
  sfx.setSkinAudio(null);
  assert.equal(sfx.resolveEventSource("sheep").tier, "default");
  assert.equal(sfx.resolveEventSource("alert").tier, "default");
  assert.equal(sfx.playEvent("sheep", { force: true }), true);
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(fetched.includes("./audio/sheep-baa.mp3"), "Default pasture fallback must fetch ./audio/sheep-baa.mp3");

  // 7. 2s anti-spam throttle & alert-over-sheep priority under preset skins
  sfx.setSkinAudio({ preset: "cartoon" });
  simClock = 50_000;
  assert.equal(sfx.playEvent("hero"), true);
  simClock += 800;
  assert.equal(sfx.playEvent("hero"), false, "Unforced hero event must be throttled within 2s");
  simClock += 1300;
  assert.equal(sfx.playEvent("hero"), true, "Unforced hero event allowed again after 2s");

  assert.equal(sfx.playEvent("jump"), true);
  simClock += 500;
  assert.equal(sfx.playEvent("jump"), false, "Unforced jump event must be throttled within 2s");
  simClock += 1600;
  assert.equal(sfx.playEvent("jump"), true);

  assert.equal(sfx.playEvent("alert"), true);
  simClock += 600;
  assert.equal(sfx.playEvent("sheep"), false, "Alert must suppress unforced sheep event within 2s priority window");
  simClock += 2100;
  assert.equal(sfx.playEvent("sheep"), true, "Sheep event allowed after 2s alert priority window");

  // 8. Game sessions route semantic events through sound.playEvent when supported
  const gameEvents = [];
  const modernSoundSpy = {
    playEvent: (ev, o) => { gameEvents.push({ ev, o }); return true; },
    playDogBark: () => { throw new Error("should prefer playEvent"); },
    playSheepBaa: () => { throw new Error("should prefer playEvent"); },
    playPet: () => { throw new Error("should prefer playEvent"); },
  };
  const gMem = new Map();
  const gStorage = { getItem: (k) => gMem.get(k) || null, setItem: (k, v) => gMem.set(k, String(v)) };
  const herdSess = gameMod.createHerdingSession({ skinId: "shanshui", storage: gStorage, sound: modernSoundSpy });
  herdSess.triggerAction(900, 700);
  const gz = gameMod.GOAL_ZONE;
  herdSess._debugSetSheepList([{
    id: "s1", kind: "normal", points: 10, characterId: null, characterName: "", sheetKey: null,
    x: gz.cx, y: gz.cy, vx: 30, vy: 0, dir: "SE", gaitPhase: 0, phase: 0,
    asleep: false, awokeAt: -1, hopTimer: 0, wanderAng: 0, wanderTimer: 2, jukeSign: 1, callout: "", calloutTimer: 0, fleeing: true,
  }]);
  herdSess.step(0.02, { weather: { windKmh: 0 } });
  herdSess.destroy();

  const leapSess = gameMod.createLeapfrogSession({ skinId: "shanshui", storage: gStorage, sound: modernSoundSpy, startX: 600, startY: 740 });
  leapSess.triggerAction(720, 740);
  const liveS = [{ key: "t1", title: "T1", x: 960, y: 740, scale: 1.0, state: "working" }];
  leapSess.step(0.02, { liveSheep: liveS });
  const ov1 = leapSess.getSheepOverride("t1");
  leapSess._debugSetPlayer({ x: ov1.x, y: ov1.y, z: 75, vz: 50, inAir: true, tumbleTimer: 0, invulnTimer: 0 });
  leapSess.step(0.02, { liveSheep: liveS });
  leapSess._debugSetPlayer({ x: ov1.x, y: ov1.y, z: 0, vz: 0, inAir: false, tumbleTimer: 0, invulnTimer: 0 });
  leapSess.step(0.02, { liveSheep: liveS });
  leapSess.destroy();

  const cntSess = gameMod.createCountingSession({
    skinId: "shanshui",
    storage: gStorage,
    sound: modernSoundSpy,
    initialForceWave: { forceTrueCount: 5, forceDecoyCount: 1 },
  });
  cntSess._debugSkipToAnswering();
  cntSess.submitAnswer(5); // perfect -> score
  cntSess.destroy();

  const cntSess2 = gameMod.createCountingSession({
    skinId: "shanshui",
    storage: gStorage,
    sound: modernSoundSpy,
    initialForceWave: { forceTrueCount: 5, forceDecoyCount: 1 },
  });
  cntSess2._debugSkipToAnswering();
  cntSess2.submitAnswer(4); // close -> sheep
  cntSess2.destroy();

  const cntSess3 = gameMod.createCountingSession({
    skinId: "shanshui",
    storage: gStorage,
    sound: modernSoundSpy,
    initialForceWave: { forceTrueCount: 5, forceDecoyCount: 1 },
  });
  cntSess3._debugSkipToAnswering();
  cntSess3.submitAnswer(1); // miss -> tumble
  cntSess3.destroy();

  const evNames = gameEvents.map((x) => x.ev);
  assert.ok(evNames.includes("hero"), "Herding dash must emit hero sound event");
  assert.ok(evNames.includes("jump"), "Leapfrog jump must emit jump sound event");
  assert.ok(evNames.includes("score"), "Herding/Leapfrog/Counting score must emit score sound event");
  assert.ok(evNames.includes("tumble"), "Leapfrog tumble & Counting miss must emit tumble sound event");
  assert.ok(evNames.includes("sheep"), "Counting close must emit sheep sound event");

  // 9. app.js wires setSkinAudio + playEvent for hero/sheep/alert
  const appSrc = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../static/app.js"), "utf8");
  assert.ok(appSrc.includes("sound.setSkinAudio"), "app.js must sync skin audio config on skin change");
  assert.ok(appSrc.includes('sound.playEvent("hero"'), "app.js must trigger hero audio on hero double-click");
  assert.ok(appSrc.includes('sound.playEvent("sheep"'), "app.js must trigger sheep audio on topic double-click / completion");
  assert.ok(appSrc.includes('sound.playEvent("alert")'), "app.js must trigger alert audio on pending attention alert");
});

test("R39: Deterministic conflict-free sheep character assignment & lazy loading for 30-50+ character skins", () => {
  const N = 36;
  const chars = Array.from({ length: N }, (_, i) => ({
    id: `hero-${String(i).padStart(2, "0")}`,
    name: `角色${i}`,
    sprite: `./skins/large-cast-36/char-${String(i).padStart(2, "0")}.webp`,
  }));

  sprites.registerExternalSkins([
    {
      id: "large-cast-36",
      name: "36角色大池测试皮肤",
      backdrops: { day: "./skins/large-cast-36/bg.webp" },
      sheep: { sheetLayout: "single", characters: chars },
    },
    {
      id: "variants-alias-40",
      name: "40变体别名测试皮肤",
      backdrops: { day: "./skins/variants-alias-40/bg.webp" },
      sheep: {
        sheetLayout: "single",
        variants: Array.from({ length: 40 }, (_, i) => ({
          id: `v-${String(i).padStart(2, "0")}`,
          name: `变体${i}`,
          sprite: `./skins/variants-alias-40/v-${String(i).padStart(2, "0")}.webp`,
        })),
      },
    },
  ]);

  try {
    // 1. sheep.variants alias normalizes into 40 characters without truncation
    const aliasCfg = sprites.getSkinConfig("variants-alias-40");
    assert.equal(aliasCfg.sheep.characters.length, 40, "sheep.variants alias must preserve all 40 variants");

    // 2. Active topics <= N: 15, 30, and 36 topics must ALL receive strictly unique characters (zero birthday-paradox collisions)
    for (const count of [15, 30, 36]) {
      sprites.resetSkinSheepCharacterAssignments("large-cast-36");
      const topics = Array.from({ length: count }, (_, i) => `topic:active-${i}-seed`);
      const map = sprites.syncSkinSheepCharacters("large-cast-36", topics);
      assert.equal(map.size, count);
      const uniqueIds = new Set(Array.from(map.values()).map((c) => c.id));
      assert.equal(uniqueIds.size, count, `Expected ${count} unique characters for ${count} active topics with N=${N}`);
    }

    // 3. Cold-start determinism: same topic set in different order produces identical mapping
    const batch = Array.from({ length: 20 }, (_, i) => `topic:order-check-${i}`);
    sprites.resetSkinSheepCharacterAssignments("large-cast-36");
    const mFwd = sprites.syncSkinSheepCharacters("large-cast-36", batch);
    const snapFwd = Object.fromEntries(Array.from(mFwd.entries()).map(([k, v]) => [k, v.id]));

    sprites.resetSkinSheepCharacterAssignments("large-cast-36");
    const mRev = sprites.syncSkinSheepCharacters("large-cast-36", [...batch].reverse());
    const snapRev = Object.fromEntries(Array.from(mRev.entries()).map(([k, v]) => [k, v.id]));
    assert.deepEqual(snapRev, snapFwd, "Cold-start assignment must be deterministic and order-independent");

    // 4. Stability on refresh / reorder / add / remove: existing topics never jump!
    sprites.resetSkinSheepCharacterAssignments("large-cast-36");
    const initial15 = Array.from({ length: 15 }, (_, i) => `topic:stable-${i}`);
    const m15 = sprites.syncSkinSheepCharacters("large-cast-36", initial15);
    const before15 = new Map(Array.from(m15.entries()).map(([k, v]) => [k, v.id]));

    // 4a. Reorder same 15 topics
    const reordered15 = [...initial15].slice(7).concat(initial15.slice(0, 7));
    sprites.syncSkinSheepCharacters("large-cast-36", reordered15);
    for (const [k, cid] of before15.entries()) {
      assert.equal(sprites.resolveSkinSheepCharacter("large-cast-36", k).id, cid, `Topic ${k} must not jump on reorder`);
    }

    // 4b. Add 5 new topics (total 20 <= 36)
    const added20 = [...initial15, "topic:new-a", "topic:new-b", "topic:new-c", "topic:new-d", "topic:new-e"];
    const m20 = sprites.syncSkinSheepCharacters("large-cast-36", added20);
    for (const [k, cid] of before15.entries()) {
      assert.equal(m20.get(k).id, cid, `Existing topic ${k} must keep its character when new topics arrive`);
    }
    assert.equal(new Set(Array.from(m20.values()).map((c) => c.id)).size, 20, "All 20 topics must remain mutually unique");

    // 4c. Remove 3 topics (total 17)
    const kept17 = added20.slice(3);
    const m17 = sprites.syncSkinSheepCharacters("large-cast-36", kept17);
    for (const k of kept17) {
      assert.equal(m17.get(k).id, m20.get(k).id, `Remaining topic ${k} must not jump when other topics are archived`);
    }

    // 5. Overflow (> N): 50 active topics on 36 characters -> balanced reuse (max - min <= 1) AND existing 17 stay put!
    const overflow50 = [...kept17, ...Array.from({ length: 33 }, (_, i) => `topic:overflow-${i}`)];
    const m50 = sprites.syncSkinSheepCharacters("large-cast-36", overflow50);
    for (const k of kept17) {
      assert.equal(m50.get(k).id, m17.get(k).id, `Existing topic ${k} must not jump when topics exceed N`);
    }
    const counts = new Map();
    for (const ch of chars) counts.set(ch.id, 0);
    for (const ch of m50.values()) counts.set(ch.id, (counts.get(ch.id) || 0) + 1);
    const vals = Array.from(counts.values());
    assert.equal(Math.min(...vals), 1, "Every character must be used at least once when K=50, N=36");
    assert.equal(Math.max(...vals), 2, "No character may be used more than ceil(50/36)=2 times");

    // 5b. Shrinking back from 50 to 25 (<= N) preserves 100% of existing assignments (never drifts on subset/zone switch)
    const shrunk25 = overflow50.slice(0, 25);
    const m25 = sprites.syncSkinSheepCharacters("large-cast-36", shrunk25);
    for (const k of shrunk25) {
      assert.equal(m25.get(k).id, m50.get(k).id, `Topic ${k} must keep its assigned character when shrinking to a subset`);
    }
    // Returning to full 50 preserves all 50 assignments as well
    const m50Again = sprites.syncSkinSheepCharacters("large-cast-36", overflow50);
    for (const k of overflow50) {
      assert.equal(m50Again.get(k).id, m50.get(k).id, `Topic ${k} must keep its assigned character when returning from subset`);
    }

    // 6. Lazy on-demand loading for large casts (> 8 chars): preloadSkin only loads assigned active characters, NOT all 36!
    const origImage = globalThis.Image;
    const loadedSrcs = [];
    globalThis.Image = class MockImage {
      constructor() {
        this._src = "";
        this.complete = false;
        this.naturalWidth = 0;
      }
      set src(v) {
        this._src = v;
        loadedSrcs.push(v);
      }
      get src() {
        return this._src;
      }
    };
    try {
      sprites.resetSkinSheepCharacterAssignments("large-cast-36");
      const active6 = ["t-1", "t-2", "t-3", "t-4", "t-5", "t-6"];
      const m6 = sprites.syncSkinSheepCharacters("large-cast-36", active6);
      const assignedIds = new Set(Array.from(m6.values()).map((c) => c.id));
      const bank = sprites.createAssetBank(null, "large-cast-36");

      const charSrcs = loadedSrcs.filter((s) => s.includes("/large-cast-36/char-"));
      assert.equal(charSrcs.length, 6, `Large cast preloadSkin must load only the 6 assigned characters (got ${charSrcs.length})`);

      // Pick an unassigned character and verify getImage() lazily loads it on demand
      const unassigned = chars.find((c) => !assignedIds.has(c.id));
      assert.ok(unassigned);
      bank.getImage(`sheep-${unassigned.id}`);
      const charSrcsAfter = loadedSrcs.filter((s) => s.includes("/large-cast-36/char-"));
      assert.equal(charSrcsAfter.length, 7, "getImage() must lazily load unassigned character on demand");
      assert.ok(charSrcsAfter.includes(unassigned.sprite), "lazy loaded URL must match the unassigned character sprite");
    } finally {
      if (origImage === undefined) delete globalThis.Image;
      else globalThis.Image = origImage;
    }
  } finally {
    sprites.unregisterExternalSkins();
  }
});

test("PR #10 review fixes: sound.js isSafeAudioUrl hardening, decodedBuffers LRU cap, and store.js restoredArchiveTopics hardening", async () => {
  // 1. isSafeAudioUrl rejects protocol-relative, external, traversal, non-allowlisted prefix & extension; allows ./skins/ and ./audio/ audio files
  assert.equal(sound.isSafeAudioUrl("//evil.example/a.mp3"), false, "protocol-relative URL must be rejected");
  assert.equal(sound.isSafeAudioUrl("https://evil.example/a.mp3"), false);
  assert.equal(sound.isSafeAudioUrl("/skins/demo/a.mp3"), false, "root-relative path outside ./skins/ or ./audio/ must be rejected");
  assert.equal(sound.isSafeAudioUrl("./other/a.mp3"), false);
  assert.equal(sound.isSafeAudioUrl("./skins/demo/../secret.mp3"), false);
  assert.equal(sound.isSafeAudioUrl("./skins/demo/a.txt"), false);
  assert.equal(sound.isSafeAudioUrl("./skins/demo/a.mp3?x=1"), false);

  assert.equal(sound.isSafeAudioUrl("./skins/demo/audio/hero.mp3"), true);
  assert.equal(sound.isSafeAudioUrl("./skins/demo/audio/sheep.wav"), true);
  assert.equal(sound.isSafeAudioUrl("./skins/demo/audio/jump.ogg"), true);
  assert.equal(sound.isSafeAudioUrl("./skins/demo/audio/score.m4a"), true);
  assert.equal(sound.isSafeAudioUrl("./audio/sheep-baa.mp3"), true);

  const norm = sound.normalizeSkinAudio({
    preset: "shanshui",
    files: {
      hero: "//evil.example/a.mp3",
      sheep: "./skins/demo/audio/sheep.wav",
      jump: "./skins/demo/audio/bad.svg",
      score: "./audio/whistle.mp3",
    },
  });
  assert.deepEqual(norm.files, {
    sheep: "./skins/demo/audio/sheep.wav",
    score: "./audio/whistle.mp3",
  });

  // 2. decodedBuffers LRU cap (default MAX_DECODED_BUFFERS === 32, tested with small cap=4)
  assert.equal(sound.MAX_DECODED_BUFFERS, 32);
  let decodedCount = 0;
  const fetchedUrls = [];
  class MockAudioCtx {
    constructor() {
      this.state = "running";
      this.currentTime = 0;
      this.destination = {};
    }
    createBufferSource() {
      return { buffer: null, connect() {}, start() {}, stop() {}, onended: null };
    }
    createGain() {
      return { gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} };
    }
    decodeAudioData() {
      decodedCount += 1;
      return Promise.resolve({ id: decodedCount });
    }
  }
  const sfx = sound.createSoundEngine({
    storage: null,
    AudioContext: MockAudioCtx,
    maxDecodedBuffers: 4,
    fetch: async (url) => {
      fetchedUrls.push(url);
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) };
    },
  });
  sfx.setEnabled(true);
  for (let i = 1; i <= 6; i++) {
    sfx.setSkinAudio({ files: { hero: `./skins/lru/s${i}.mp3` } });
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(sfx.getDecodedCacheSize(), 4, "decodedBuffers must be capped at maxDecodedBuffers");
  const beforeRefetch = fetchedUrls.filter((u) => u === "./skins/lru/s1.mp3").length;
  sfx.setSkinAudio({ files: { hero: "./skins/lru/s1.mp3" } });
  await new Promise((r) => setTimeout(r, 5));
  const afterRefetch = fetchedUrls.filter((u) => u === "./skins/lru/s1.mp3").length;
  assert.equal(afterRefetch, beforeRefetch + 1, "Evicted LRU entry must be re-fetched on demand");
  assert.equal(sfx.getDecodedCacheSize(), 4);

  // 3. store.js restoredArchiveTopics: null-prototype defense + >240 trim by latestMsgMs in both storage & memory
  const mem = new Map();
  const mockStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
    removeItem: (k) => { mem.delete(k); },
  };
  mockStorage.setItem(
    "collie.pasture.restoredArchiveTopics",
    '{"__proto__":{"polluted":true},"constructor":{"bad":1},"safe-0":{"key":"safe-0","title":"安全话题","latestMsgMs":100}}'
  );
  const st = store.createLiveStore({ storage: mockStorage });
  assert.equal(({}).polluted, undefined, "Loading restoredArchiveTopics must not pollute Object.prototype");

  st.state.stateSnap = { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] };
  st.state.superSnap = { router: { alive: true, status: "idle" }, entries: [], workers: [] };
  for (let i = 1; i <= 240; i++) {
    st.releaseTopicToMeadow(`arch-${i}`, 10000 + i, {
      key: `arch-${i}`,
      title: `归档-${i}`,
      latestMsgMs: i * 1000,
      entryCount: 1,
      isArchive: true,
    });
  }
  const saved = JSON.parse(mockStorage.getItem("collie.pasture.restoredArchiveTopics"));
  assert.equal(Object.keys(saved).length, 200, "Persisted restoredArchiveTopics must trim to 200 when exceeding 240");
  assert.ok(saved["arch-240"], "Newest archive topic by latestMsgMs must be kept");
  assert.ok(saved["arch-41"], "200th newest archive topic by latestMsgMs must be kept");
  assert.equal(saved["arch-40"], undefined, "201st topic by latestMsgMs must be evicted");
  assert.equal(saved["arch-1"], undefined, "Oldest archive topic by latestMsgMs must be evicted");
  assert.equal(saved["safe-0"], undefined, "Older pre-seeded entry must be evicted");
  assert.equal(Object.prototype.hasOwnProperty.call(saved, "__proto__"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(saved, "constructor"), false);

  st.recompute("after-trim");
  const meadowKeys = new Set(st.getModel().meadowTopics.map((p) => p.key));
  assert.equal(meadowKeys.has("arch-1"), false, "In-memory restoredArchiveTopics must also drop evicted arch-1");
  assert.equal(meadowKeys.has("arch-240"), true, "In-memory restoredArchiveTopics must keep recent arch-240");
});

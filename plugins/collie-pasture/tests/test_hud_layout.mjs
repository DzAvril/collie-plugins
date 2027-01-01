import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const indexHtml = fs.readFileSync(path.join(ROOT, "static/index.html"), "utf8");
const styleCss = fs.readFileSync(path.join(ROOT, "static/style.css"), "utf8");

test("Top HUD uses balanced 3-anchor structure with 3 unified capsules and no scattered metrics", () => {
  const headerMatch = indexHtml.match(/<header class="hud-float"[\s\S]*?<\/header>/);
  assert.ok(headerMatch, "index.html must define <header class=\"hud-float\">");
  const header = headerMatch[0];

  assert.ok(header.includes('class="hud-slot hud-slot-left"'), "top HUD must have left anchor slot");
  assert.ok(header.includes('class="hud-slot hud-slot-center"'), "top HUD must have center anchor slot");
  assert.ok(header.includes('class="hud-slot hud-slot-right"'), "top HUD must have right anchor slot");

  const topCapsules = header.match(/class="hud-capsule\b/g) || [];
  assert.equal(topCapsules.length, 3, `top HUD should have exactly 3 balanced capsules, got ${topCapsules.length}`);

  // Left slot: identity + view switcher; Center slot: 4-state live filter; Right slot: focus/search/env/settings/whistle
  const leftIdx = header.indexOf('hud-slot-left');
  const centerIdx = header.indexOf('hud-slot-center');
  const rightIdx = header.indexOf('hud-slot-right');
  assert.ok(leftIdx < centerIdx && centerIdx < rightIdx, "HUD slots must appear left -> center -> right");

  const leftHtml = header.slice(leftIdx, centerIdx);
  const centerHtml = header.slice(centerIdx, rightIdx);
  const rightHtml = header.slice(rightIdx);

  assert.ok(leftHtml.includes('id="view-topic"') && leftHtml.includes('id="view-machine"'), "view switcher belongs in left identity capsule");
  assert.ok(centerHtml.includes('id="filter-working"') && centerHtml.includes('id="filter-attention"'), "status spotlight belongs in center capsule");
  assert.ok(rightHtml.includes('id="btn-zen"') && rightHtml.includes('id="btn-search"') && rightHtml.includes('id="btn-whistle"'), "focus/search/whistle belong in right action capsule");
  assert.ok(rightHtml.includes('id="btn-weather"') && rightHtml.includes('id="btn-skin"') && rightHtml.includes('id="btn-settings"'), "weather/skin/settings belong in right action capsule");

  // Heavy telemetry (quota/silo) and low-frequency ambience toggles stay out of top sky
  assert.ok(!header.includes('id="hud-quota"') && !header.includes('id="hud-silo"'), "telemetry metrics should live in bottom center dock, not top sky");
  assert.ok(!header.includes('id="btn-labels"') && !header.includes('id="btn-effects"'), "canvas display toggles should live in bottom ambience dock, not top sky");
});

test("Bottom dock mirrors 3-anchor symmetry with ambience toggles, shortcuts popover, telemetry center & tools right", () => {
  const footerMatch = indexHtml.match(/<footer class="foot-float"[\s\S]*?<\/footer>/);
  assert.ok(footerMatch, "index.html must define <footer class=\"foot-float\">");
  const footer = footerMatch[0];

  const leftIdx = footer.indexOf('foot-slot-left');
  const centerIdx = footer.indexOf('foot-slot-center');
  const rightIdx = footer.indexOf('foot-slot-right');
  assert.ok(leftIdx >= 0 && leftIdx < centerIdx && centerIdx < rightIdx, "footer slots must appear left -> center -> right");

  const footCapsules = footer.match(/class="foot-capsule\b/g) || [];
  assert.equal(footCapsules.length, 3, `footer should have exactly 3 balanced capsules, got ${footCapsules.length}`);

  const leftHtml = footer.slice(leftIdx, centerIdx);
  const centerHtml = footer.slice(centerIdx, rightIdx);
  const rightHtml = footer.slice(rightIdx);

  // Left: SSE + quiet ambience toggles (preserving sound -> bgm -> bgm-next -> bgm-loop) + shortcut popover
  assert.ok(leftHtml.includes('id="foot-sse"'), "footer left has live SSE indicator");
  assert.ok(leftHtml.includes('id="btn-labels"') && leftHtml.includes('btn-quiet-toggle'), "labels toggle uses quiet resting style");
  assert.ok(leftHtml.includes('id="btn-effects"') && leftHtml.includes('id="btn-sound"') && leftHtml.includes('id="btn-bgm"') && leftHtml.includes('id="btn-game"') && leftHtml.includes('id="btn-theme"'), "footer left groups canvas/audio/game/theme toggles");
  assert.ok(leftHtml.includes('class="foot-keys-popover"') && leftHtml.includes("⌘0-9") && leftHtml.includes('<span class="kbd">T</span> 今日'), "footer shortcut popover retains full legend");

  // Center: Quota & Silo telemetry aligned on the same center spine as top status & zone bar
  assert.ok(centerHtml.includes('id="hud-quota"') && centerHtml.includes('id="hud-silo"'), "footer center holds quota & silo telemetry");

  // Right: Barn, timers, zoom controls, postcard capture
  assert.ok(rightHtml.includes('id="btn-barn"') && rightHtml.includes('id="btn-windmill"') && rightHtml.includes('id="foot-zoom"') && rightHtml.includes('id="btn-postcard"'), "footer right holds archive/timers/zoom/capture");
});

test("CSS enforces unified HUD tokens, quiet toggles, upward game popover, eco-mode, cascade-safe mobile & Agent wording", () => {
  assert.equal(/\sstyle=/.test(indexHtml), false, "index.html must contain zero inline styles");
  assert.equal(/\bworker\b/i.test(indexHtml), false, "index.html user-facing text must use Agent instead of Worker");

  for (const token of [
    "--hud-inset-x:",
    "--hud-inset-y:",
    "--hud-bar-h:",
    "--hud-sub-h:",
    "--hud-radius:",
    "--hud-blur:",
    ".hud-float",
    ".foot-float",
    ".btn-icon.btn-quiet-toggle[aria-pressed=\"true\"]",
    ".foot-float .game-popover",
    ".foot-keys-popover",
    ":root[data-eco-mode=\"1\"] .hud-capsule",
    "@media (max-width: 1240px)",
    "@media (max-width: 768px)",
  ]) {
    assert.ok(styleCss.includes(token), `style.css must define ${token}`);
  }

  // Cascade safety: responsive overrides for .stage-strip-toggle must come AFTER its base declaration
  const baseStageToggleIdx = styleCss.indexOf(".stage-strip-toggle {");
  const mobileStageToggleIdx = styleCss.lastIndexOf(".stage-strip-toggle { top: 118px;");
  assert.ok(baseStageToggleIdx > 0 && mobileStageToggleIdx > baseStageToggleIdx, "responsive .stage-strip-toggle overrides must appear after base rule");
});

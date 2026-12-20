import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

// Load sprites.js then creatures.js into globalThis as browser scripts do
const spritesMod = require(path.join(ROOT, "static/sprites.js"));
globalThis.ColliePastureSprites = spritesMod;
const creaturesMod = require(path.join(ROOT, "static/creatures.js"));

function createMockCtx() {
  const ops = [];
  return {
    ops,
    globalAlpha: 1,
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    save() { ops.push({ op: "save" }); },
    restore() { ops.push({ op: "restore" }); },
    translate(x, y) { ops.push({ op: "translate", x, y }); },
    scale(x, y) { ops.push({ op: "scale", x, y }); },
    rotate(rad) { ops.push({ op: "rotate", rad }); },
    beginPath() {},
    arc() {},
    ellipse() {},
    fill() {},
    stroke() {},
    createRadialGradient() {
      return { addColorStop() {} };
    },
    drawImage(...args) { ops.push({ op: "drawImage", args }); },
  };
}

function createFakeAssets(skinId, skinCfg, imgSize = { w: 256, h: 256 }) {
  const fakeImg = { naturalWidth: imgSize.w, naturalHeight: imgSize.h, width: imgSize.w, height: imgSize.h };
  return {
    getSkinId() { return skinId; },
    getSkinConfig() { return skinCfg; },
    getBakedImage() { return fakeImg; },
    getPetSheet() { return { sheet: fakeImg }; },
  };
}

test("computeSingleSpriteWalkPose produces neutral pose when stationary or intensity=0", () => {
  const idle = creaturesMod.computeSingleSpriteWalkPose({ gaitFrame: 1.3, isMoving: false, scale: 1 });
  assert.deepEqual(idle, { tiltRad: 0, hopY: 0, scaleX: 1, scaleY: 1, shadowScale: 1 });

  const zeroIntensity = creaturesMod.computeSingleSpriteWalkPose({ gaitFrame: 1, isMoving: true, intensity: 0, scale: 1 });
  assert.deepEqual(zeroIntensity, { tiltRad: 0, hopY: 0, scaleX: 1, scaleY: 1, shadowScale: 1 });
});

test("computeSingleSpriteWalkPose produces ±5°~8° waddle, hop, squash/stretch, and shadow micro-scale", () => {
  // Landing phase (gaitFrame = 0): upright, grounded, slight squash, shadowScale = 1
  const land = creaturesMod.computeSingleSpriteWalkPose({ gaitFrame: 0, isMoving: true, isRunning: false, scale: 1 });
  assert.ok(Math.abs(land.tiltRad) < 1e-6, "tilt should be 0 on landing");
  assert.ok(Math.abs(land.hopY) < 1e-6, "hopY should be 0 on landing");
  assert.ok(land.scaleX > 1.02 && land.scaleY < 0.98, "should squash on landing");
  assert.equal(land.shadowScale, 1, "shadow should be full size on landing");

  // Left step apex (gaitFrame = 1): positive waddle ~5.8°, upward hop, stretch, shrunk shadow
  const apexWalk = creaturesMod.computeSingleSpriteWalkPose({ gaitFrame: 1, isMoving: true, isRunning: false, scale: 1 });
  const degWalk = (apexWalk.tiltRad * 180) / Math.PI;
  assert.ok(degWalk >= 5.0 && degWalk <= 8.0, `walk tilt ${degWalk}° should be within 5°..8°`);
  assert.ok(apexWalk.hopY < -4.5, `expected clear upward hop, got ${apexWalk.hopY}`);
  assert.ok(apexWalk.scaleY > 1.03 && apexWalk.scaleX < 0.98, "should stretch at step apex");
  assert.ok(apexWalk.shadowScale < 0.92 && apexWalk.shadowScale > 0.78, "shadow should micro-shrink at apex");

  // Right step apex (gaitFrame = 3): opposite tilt sign
  const apexRight = creaturesMod.computeSingleSpriteWalkPose({ gaitFrame: 3, isMoving: true, isRunning: false, scale: 1 });
  assert.ok(apexRight.tiltRad < 0 && Math.abs(apexRight.tiltRad + apexWalk.tiltRad) < 1e-6, "right step tilt should mirror left step");

  // Running amplifies waddle, hop, squash/stretch, and shadow shrink while staying <= 8°
  const apexRun = creaturesMod.computeSingleSpriteWalkPose({ gaitFrame: 1, isMoving: true, isRunning: true, scale: 1 });
  const degRun = (apexRun.tiltRad * 180) / Math.PI;
  assert.ok(degRun > degWalk && degRun <= 8.0, `run tilt ${degRun}° should exceed walk ${degWalk}° and stay <= 8°`);
  assert.ok(apexRun.hopY < apexWalk.hopY, "running should hop higher than walking");
  assert.ok(apexRun.scaleY > apexWalk.scaleY, "running should stretch more than walking");
  assert.ok(apexRun.shadowScale < apexWalk.shadowScale, "running shadow should shrink more at apex");

  // Smooth blend halfway back to idle
  const half = creaturesMod.computeSingleSpriteWalkPose({ gaitFrame: 1, isMoving: false, isRunning: false, intensity: 0.5, scale: 1 });
  assert.ok(Math.abs(half.tiltRad - apexWalk.tiltRad * 0.5) < 1e-6, "intensity should linearly damp tilt");
  assert.ok(Math.abs(half.hopY - apexWalk.hopY * 0.5) < 1e-6, "intensity should linearly damp hop");
});

test("didCrossFootstepLanding triggers exactly twice per 4-unit gait cycle", () => {
  assert.equal(creaturesMod.didCrossFootstepLanding(0.2, 0.8), false);
  assert.equal(creaturesMod.didCrossFootstepLanding(1.85, 2.1), true);
  assert.equal(creaturesMod.didCrossFootstepLanding(2.2, 3.6), false);
  assert.equal(creaturesMod.didCrossFootstepLanding(3.85, 0.12), true);
  assert.equal(creaturesMod.didCrossFootstepLanding(1.0, 1.0), false);
});

test("drawTopicSheep applies procedural waddle/hop/squash for single layout only when moving", () => {
  const singleSkin = {
    id: "test-single",
    sheep: { sheetLayout: "single", baseHeight: 120, sprite: "sheep.webp", shadowRx: 34, shadowRy: 11 },
  };
  const assets = createFakeAssets("test-single", singleSkin);

  // Moving single sheep at apex (gaitFrame = 1)
  const ctxWalk = createMockCtx();
  creaturesMod.drawTopicSheep(ctxWalk, {
    x: 500, y: 600, scale: 1, dir: "SE", pose: "trot", gaitFrame: 1,
    walkBlend: 1, isRunning: false, clock: 1, phase: 0, assets, nightAlpha: 0,
  });
  const walkRot = ctxWalk.ops.find((o) => o.op === "rotate");
  assert.ok(walkRot && Math.abs(walkRot.rad) > 0.08, "moving single sheep should rotate with waddle tilt");
  const walkTranslate = ctxWalk.ops.filter((o) => o.op === "translate").pop();
  assert.ok(walkTranslate && walkTranslate.y < 600 - 4, "moving single sheep should hop upward around foot anchor");
  const walkScale = ctxWalk.ops.filter((o) => o.op === "scale").pop();
  assert.ok(walkScale && walkScale.y > 1.03 && walkScale.x < 0.98, "moving single sheep should stretch at apex");

  // Resting/napping single sheep must NEVER waddle or hop (even if walkBlend > 0)
  for (const restPose of ["nap", "lie"]) {
    const ctxRest = createMockCtx();
    creaturesMod.drawTopicSheep(ctxRest, {
      x: 500, y: 600, scale: 1, dir: "SE", pose: restPose, gaitFrame: 1,
      walkBlend: 1, isRunning: false, clock: 0, phase: 0, assets, nightAlpha: 0,
    });
    const rot = ctxRest.ops.find((o) => o.op === "rotate");
    assert.equal(rot, undefined, `${restPose} single sheep must not waddle`);
    const tr = ctxRest.ops.filter((o) => o.op === "translate").pop();
    assert.equal(tr.y, 600, `${restPose} single sheep must stay grounded`);
  }

  // Settled idle single sheep (walkBlend = 0 or omitted) does not waddle or hop
  for (const wb of [0, undefined]) {
    const ctxIdle = createMockCtx();
    creaturesMod.drawTopicSheep(ctxIdle, {
      x: 500, y: 600, scale: 1, dir: "SE", pose: "idle", gaitFrame: 1,
      walkBlend: wb, isRunning: false, clock: 0, phase: 0, assets, nightAlpha: 0,
    });
    assert.equal(ctxIdle.ops.find((o) => o.op === "rotate"), undefined, `settled idle (walkBlend=${wb}) must not waddle`);
    assert.equal(ctxIdle.ops.filter((o) => o.op === "translate").pop().y, 600, `settled idle (walkBlend=${wb}) must stay grounded`);
  }

  // Decaying idle (walkBlend = 0.5) smoothly eases waddle back toward 0°
  const ctxDecay = createMockCtx();
  creaturesMod.drawTopicSheep(ctxDecay, {
    x: 500, y: 600, scale: 1, dir: "SE", pose: "idle", gaitFrame: 1,
    walkBlend: 0.5, isRunning: false, clock: 0, phase: 0, assets, nightAlpha: 0,
  });
  const decayRot = ctxDecay.ops.find((o) => o.op === "rotate");
  assert.ok(decayRot && Math.abs(decayRot.rad - walkRot.rad * 0.5) < 1e-6, "idle decay should smoothly damp waddle tilt");
});

test("drawRouterPet applies procedural walk for shanshui single variants and keeps sheet-2x4 intact", () => {
  const shanshuiCfg = spritesMod.getSkinConfig("shanshui");
  const assets = createFakeAssets("shanshui", shanshuiCfg, { w: 240, h: 260 });

  // Shanshui single variant ("crane") running
  const ctxRun = createMockCtx();
  creaturesMod.drawRouterPet(ctxRun, {
    x: 400, y: 500, scale: 1, dir: "SE", pose: "run", gaitFrame: 1,
    walkBlend: 1, isRunning: true, clock: 1, coatId: "border-collie",
    variantId: "crane", assets, nightAlpha: 0,
  });
  const rot = ctxRun.ops.find((o) => o.op === "rotate");
  assert.ok(rot && Math.abs(rot.rad) > 0.11, "running single pet variant should waddle");
  const tr = ctxRun.ops.filter((o) => o.op === "translate").pop();
  assert.ok(tr && tr.y < 500 - 6, "running single pet variant should hop upward");

  // Multi-frame sheet-2x4 pet ("pasture") steps sprite sheet column normally without single waddle rotate
  const pastureCfg = spritesMod.getSkinConfig("pasture");
  const pastureAssets = createFakeAssets("pasture", pastureCfg, { w: 1024, h: 512 });
  const ctxSheet = createMockCtx();
  creaturesMod.drawRouterPet(ctxSheet, {
    x: 400, y: 500, scale: 1, dir: "SE", pose: "run", gaitFrame: 2,
    walkBlend: 1, isRunning: true, clock: 1, coatId: "border-collie",
    assets: pastureAssets, nightAlpha: 0,
  });
  assert.equal(ctxSheet.ops.find((o) => o.op === "rotate"), undefined, "sheet-2x4 pet should not apply single-sprite waddle rotate");
  const drawCall = ctxSheet.ops.find((o) => o.op === "drawImage" && o.args.length === 9);
  assert.ok(drawCall && drawCall.args[1] === 512 && drawCall.args[2] === 0, "sheet-2x4 pet should slice column 2 (sx=512, sy=0)");
});

test("renderer.js wires smooth walkBlend decay and eco-safe foot dust puffs", () => {
  const src = fs.readFileSync(path.join(ROOT, "static/renderer.js"), "utf8");
  assert.ok(src.includes("function stepWalkBlend("), "renderer.js should define stepWalkBlend");
  assert.ok(src.includes("function spawnFootDust("), "renderer.js should define spawnFootDust");
  assert.ok(src.includes("if (!effectsEnabled || !isWindAnimActive()) return;"), "foot dust must respect eco/low-perf mode");
  assert.ok(src.includes("didCrossFootstepLanding("), "renderer.js should sync dust puffs to footstep landings");
  assert.ok(src.includes('p.kind === "dust"'), "renderer.js should render soft dust puffs");
});

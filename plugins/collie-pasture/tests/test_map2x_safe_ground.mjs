import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const layout = require("../static/layout.js");
const camera = require("../static/camera.js");
const creatures = require("../static/creatures.js");
const store = require("../static/store.js");
const gameMod = require("../static/game.js");

test("2x World Map: 1:1 default character scale, wheel zoom-out panorama, zero black-bar pan clamp & minimap sync", () => {
  const oldArea = 1920 * 1080;
  const newArea = layout.WORLD_W * layout.WORLD_H;
  assert.ok(newArea >= oldArea * 2.0, `New world area ${newArea} must be >= 2x old area ${oldArea}`);
  assert.equal(layout.WORLD_W * 9, layout.WORLD_H * 16, "World dimensions must keep exact 16:9 aspect ratio");
  assert.equal(camera.WORLD_W, layout.WORLD_W);
  assert.equal(camera.WORLD_H, layout.WORLD_H);

  const cam = camera.createCamera({ worldW: layout.WORLD_W, worldH: layout.WORLD_H });
  cam.setViewport(1440, 900);

  // 1. Default landing scale keeps 1:1 comfortable character size (~0.833 on 1440x900, equivalent to old 1920x1080)
  assert.ok(
    cam.state.scale >= 0.78 && cam.state.scale <= 0.92,
    `Default 1440x900 scale must stay in comfortable 1:1 range [0.78, 0.92], got ${cam.state.scale}`
  );
  const rectDefault = cam.getViewportWorldRect();
  assert.ok(rectDefault.w < layout.WORLD_W * 0.85, "Default 1:1 viewport must be narrower than 2x world so panning & minimap activate");
  assert.ok(rectDefault.h < layout.WORLD_H * 0.85, "Default 1:1 viewport must be shorter than 2x world");
  // Zero black bars on initial landing
  assert.ok(cam.state.tx <= 0.001 && cam.state.tx + layout.WORLD_W * cam.state.scale >= 1440 - 0.001);
  assert.ok(cam.state.ty <= 0.001 && cam.state.ty + layout.WORLD_H * cam.state.scale >= 900 - 0.001);

  // 2. Strict drag-pan clamping: extreme pan attempts must NEVER expose black bars
  cam.panImmediate(500, 500);
  assert.equal(cam.state.tx, 0, "Panning past left/top edge must clamp strictly at 0 (no black bar)");
  assert.equal(cam.state.ty, 0, "Panning past top edge must clamp strictly at 0 (no black bar)");
  cam.panImmediate(-99999, -99999);
  assert.ok(Math.abs(cam.state.tx - (1440 - layout.WORLD_W * cam.state.scale)) < 0.01, "Panning past right edge must clamp cleanly");
  assert.ok(Math.abs(cam.state.ty - (900 - layout.WORLD_H * cam.state.scale)) < 0.01, "Panning past bottom edge must clamp cleanly");

  // 3. Wheel zoom-out reaches widest borderless cover panorama (full height on 16:10 viewport, zero borders on all 4 sides)
  for (let i = 0; i < 12; i++) cam.zoomBy(0.85, 720, 450);
  for (let i = 0; i < 50; i++) cam.step(0.03);
  const rectFull = cam.getViewportWorldRect();
  assert.ok(
    Math.abs(cam.state.scale - cam.computeMinZoomScale()) < 0.001,
    `Wheel zoom-out must clamp at cover minScale (${cam.computeMinZoomScale()}), got ${cam.state.scale}`
  );
  assert.ok(rectFull.h >= layout.WORLD_H - 1 && rectFull.h <= layout.WORLD_H + 1, `On 1440x900 (16:10), cover zoom-out must span full 1566 world height, got ${rectFull.h}`);
  assert.ok(rectFull.w <= layout.WORLD_W + 0.5 && rectFull.x >= -0.01 && rectFull.y >= -0.01, "Cover zoom-out must never expose borders outside world bounds");
  assert.ok(cam.state.tx <= 0.001 && cam.state.tx + layout.WORLD_W * cam.state.scale >= 1440 - 0.001);
  assert.ok(cam.state.ty <= 0.001 && cam.state.ty + layout.WORLD_H * cam.state.scale >= 900 - 0.001);

  // 4. Space / resetCamera restores comfortable 1:1 scale
  cam.resetCamera(false);
  assert.ok(
    cam.state.scale >= 0.78 && cam.state.scale <= 0.92,
    `resetCamera must restore comfortable 1:1 scale, got ${cam.state.scale}`
  );

  // 5. fitPanorama frames full world cleanly for mini-games
  cam.fitPanorama(false);
  assert.ok(cam.state.scale < 0.65, `fitPanorama must zoom out to panoramic scale, got ${cam.state.scale}`);

  // 6. Minimap coordinate mapping roundtrip
  const ptCenter = camera.minimapPointToWorld({
    x: 84, y: 48, width: 168, height: 96,
    worldW: layout.WORLD_W, worldH: layout.WORLD_H,
  });
  assert.equal(ptCenter.x, layout.WORLD_W / 2);
  assert.equal(ptCenter.y, layout.WORLD_H / 2);

  const ptMax = camera.minimapPointToWorld({
    x: 999, y: 999, width: 168, height: 96,
    worldW: layout.WORLD_W, worldH: layout.WORLD_H,
  });
  assert.deepEqual(ptMax, { x: layout.WORLD_W, y: layout.WORLD_H });
});

test("Strict walkable ground polygon: 35 mixed topics + 4 peers all stay on flat ground with zero cliff/wall/sky placement", () => {
  const now = Date.now();
  const topics = [];
  const workers = [];
  const pending = [];
  const entries = [];

  // 2 attention + 4 working + 7 scheduled + 22 idle = 35 topics
  for (let i = 0; i < 35; i++) {
    const key = `topic-${i}`;
    const isAttn = i < 2;
    const isWork = i >= 2 && i < 6;
    const isSched = i >= 6 && i < 13;
    topics.push({
      topic: key,
      root_id: `r-${i}`,
      preview: `进展 ${i}`,
      latest_at: new Date(now - i * 120_000).toISOString(),
      has_waiting_timer: isSched,
      waiting_timer_next_run: isSched ? new Date(now + (i + 1) * 600_000).toISOString() : null,
    });
    if (isWork) {
      workers.push({ name: `w-${i}`, status: "working", kind: "claude", topic: key });
    }
    if (isAttn) {
      pending.push({ id: `p-${i}`, kind: "opt", summary: "请确认", topic: key, options: ["同意", "暂缓"] });
      entries.push({ id: `p-${i}`, role: "collie", topic: key, text: "请确认", options: ["同意", "暂缓"] });
    }
  }

  const peers = [
    { id: "peer-mac", name: "Mac", status: "active", last_ok_at: new Date(now).toISOString(), hub_id: "h1" },
    { id: "peer-dev", name: "Devbox", status: "active", last_ok_at: new Date(now).toISOString(), hub_id: "h2" },
    { id: "peer-off1", name: "IdleBox", status: "paused", hub_id: "h3" },
    { id: "peer-off2", name: "SleepBox", status: "paused", hub_id: "h4" },
  ];

  const model = store.computePastureModel({
    superSnap: {
      router: { alive: true, status: "working" },
      topics,
      workers,
      pending,
      entries,
      timers_count: 7,
    },
    stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
    peersSnap: { peers },
    manualMeadowTopics: topics.map((t) => t.topic),
  });

  const lay = layout.computeLayout(model, "topic", { stickySpots: layout.createStickySpots() });
  assert.equal(lay.sheepNodes.length, 35, "All 35 topics should be laid out");
  assert.equal(lay.peerNodes.length, 4, "All 4 peer nodes should be laid out");

  // 1. Every single sheep node & peer node MUST lie strictly inside WALKABLE_GROUND_POLYGON
  let minSheepX = Infinity, maxSheepX = -Infinity, minSheepY = Infinity, maxSheepY = -Infinity;
  for (const n of lay.sheepNodes) {
    assert.ok(
      layout.isPointInGroundPolygon(n.x, n.y, 0),
      `Topic sheep ${n.key} (${n.state}) at (${n.x}, ${n.y}) escaped WALKABLE_GROUND_POLYGON!`
    );
    assert.ok(n.x >= 100 && n.x <= 2684, `Topic sheep ${n.key} x=${n.x} out of wide ground X band [100, 2684]`);
    assert.ok(n.y >= 610 && n.y <= 1500, `Topic sheep ${n.key} y=${n.y} out of wide ground Y band [610, 1500]`);
    if (n.x < minSheepX) minSheepX = n.x;
    if (n.x > maxSheepX) maxSheepX = n.x;
    if (n.y < minSheepY) minSheepY = n.y;
    if (n.y > maxSheepY) maxSheepY = n.y;
  }
  assert.ok(maxSheepX - minSheepX >= 1800, `35 topics must spread across wide map width, got span ${(maxSheepX - minSheepX).toFixed(1)}px`);
  assert.ok(maxSheepY - minSheepY >= 600, `35 topics must spread across wide map depth, got span ${(maxSheepY - minSheepY).toFixed(1)}px`);

  for (const p of lay.peerNodes) {
    assert.ok(
      layout.isPointInGroundPolygon(p.x, p.y, 0),
      `Peer ${p.id} at (${p.x}, ${p.y}) escaped WALKABLE_GROUND_POLYGON!`
    );
  }

  // 2. Generous separation on 27-topic density (matching real user pasture)
  const model27 = store.computePastureModel({
    superSnap: {
      router: { alive: true, status: "working" },
      topics: topics.slice(0, 27),
      workers,
      pending,
      entries,
      timers_count: 5,
    },
    stateSnap: { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] },
    manualMeadowTopics: topics.slice(0, 27).map((t) => t.topic),
  });
  const lay27 = layout.computeLayout(model27, "topic", { stickySpots: layout.createStickySpots() });
  let minPairDist = Infinity;
  for (let i = 0; i < lay27.sheepNodes.length; i++) {
    for (let j = i + 1; j < lay27.sheepNodes.length; j++) {
      const a = lay27.sheepNodes[i];
      const b = lay27.sheepNodes[j];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (d < minPairDist) minPairDist = d;
    }
  }
  assert.ok(minPairDist >= 75, `27 topics must have generous non-crowded spacing, got minDist=${minPairDist.toFixed(1)}px`);

  // 3. Drag-drop clamping from forbidden sky / out-of-bounds zones
  const forbiddenTargets = [
    [1392, 120],  // Sky
    [1400, 480],  // Upper distant horizon
    [520, 320],   // Upper-left sky
    [2350, 380],  // Upper-right sky
    [2900, 1460], // Out of right world edge
    [-120, 1300], // Out of left world edge
    [1392, 1620], // Below bottom world edge
  ];
  for (const [fx, fy] of forbiddenTargets) {
    assert.equal(layout.isWalkable(fx, fy, 18), false, `Forbidden point (${fx},${fy}) must not be walkable`);
    const clamped = layout.clampTopicDropPosition(fx, fy);
    assert.ok(
      layout.isPointInGroundPolygon(clamped.x, clamped.y, 0),
      `Drop from forbidden (${fx},${fy}) resolved to (${clamped.x},${clamped.y}) outside WALKABLE_GROUND_POLYGON!`
    );
  }

  // 3b. Full wide-ground drag landing: far-left, far-right, upper-middle plaza, and bottom foreground
  // must all be walkable, land accurately without snapping back, and persist across reload without truncation!
  const wideGroundTargets = [
    { label: "far-left-mid",    x: 180,  y: 1080 },
    { label: "far-left-low",    x: 180,  y: 1360 },
    { label: "far-right-mid",   x: 2600, y: 1180 },
    { label: "far-right-low",   x: 2600, y: 1440 },
    { label: "upper-plaza-mid", x: 1392, y: 660  },
    { label: "upper-plaza-l",   x: 720,  y: 660  },
    { label: "upper-plaza-r",   x: 2100, y: 660  },
    { label: "bottom-fg-mid",   x: 1392, y: 1460 },
    { label: "bottom-fg-l",     x: 320,  y: 1460 },
    { label: "bottom-fg-r",     x: 2480, y: 1460 },
  ];
  const mem = new Map();
  const fakeStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
    removeItem: (k) => { mem.delete(k); },
  };
  const liveA = store.createLiveStore({ storage: fakeStorage, now: () => now });
  liveA.state.superSnap = {
    router: { alive: true, status: "working" },
    topics: wideGroundTargets.map((t, idx) => ({
      topic: `wide-${t.label}`,
      root_id: `rw-${idx}`,
      latest_at: new Date(now - idx * 1000).toISOString(),
    })),
    workers: [],
    pending: [],
    entries: [],
  };
  liveA.state.stateSnap = { agents: [], machines: [{ id: "hub", name: "本机", local: true, online: true }] };
  liveA.recompute("init");

  for (const t of wideGroundTargets) {
    assert.equal(layout.isWalkable(t.x, t.y, 18), true, `${t.label} (${t.x},${t.y}) must be walkable`);
    const landed = layout.clampTopicDropPosition(t.x, t.y);
    assert.equal(landed.x, t.x, `${t.label} drag X must land without snapping back (got ${landed.x})`);
    assert.equal(landed.y, t.y, `${t.label} drag Y must land without snapping back (got ${landed.y})`);
    liveA.setCustomSheepPosition(`wide-${t.label}`, landed);
  }

  // Reload into a fresh store backed by same storage and verify zero truncation or snap-back
  const liveB = store.createLiveStore({ storage: fakeStorage, now: () => now });
  liveB.state.superSnap = liveA.state.superSnap;
  liveB.state.stateSnap = liveA.state.stateSnap;
  liveB.recompute("reload");
  const layWide = layout.computeLayout(liveB.getModel(), "topic", { stickySpots: layout.createStickySpots() });
  for (const t of wideGroundTargets) {
    const saved = liveB.getCustomSheepPosition(`wide-${t.label}`);
    assert.deepEqual(saved, { x: t.x, y: t.y }, `${t.label} persisted coordinates must survive reload without truncation`);
    const node = layWide.sheepNodes.find((n) => n.key === `wide-${t.label}`);
    assert.ok(node, `Missing node for wide-${t.label}`);
    assert.equal(node.x, t.x, `${t.label} layout node X must not snap back after reload`);
    assert.equal(node.y, t.y, `${t.label} layout node Y must not snap back after reload`);
  }

  // 4. Whistle rally targets stay strictly inside WALKABLE_GROUND_POLYGON
  globalThis.ColliePastureLayout = layout;
  const rallyMap = creatures.computeRallyFanTargets(
    lay27.sheepNodes.slice(0, 12).map((n) => ({ key: n.key, x: n.x, y: n.y })),
    layout.PATROL_WAYPOINTS[0].x,
    layout.PATROL_WAYPOINTS[0].y,
    [{ x: layout.LANDMARKS.mailbox.footX, y: layout.LANDMARKS.mailbox.footY, rx: 140, ry: 90 }]
  );
  for (const [k, pt] of rallyMap.entries()) {
    assert.ok(
      layout.isPointInGroundPolygon(pt.x, pt.y, 0),
      `Rally target for ${k} at (${pt.x},${pt.y}) escaped WALKABLE_GROUND_POLYGON!`
    );
  }
});

test("Built-in 3 mini-games: herding, leapfrog & counting adapt cleanly to 2x wide ground", () => {
  // Herding GOAL_ZONE aligned with right barn/portal in 2784x1566 world
  assert.ok(gameMod.GOAL_ZONE.cx > 2200 && gameMod.GOAL_ZONE.cx < layout.WORLD_W);
  assert.ok(gameMod.ARENA_BOUNDS.minX <= 200 && gameMod.ARENA_BOUNDS.maxX >= 2550);
  assert.ok(gameMod.ARENA_BOUNDS.minY >= 610 && gameMod.ARENA_BOUNDS.minY <= 700 && gameMod.ARENA_BOUNDS.maxY >= 1450);

  // Counting wave spans full 2784 world width & keeps runners on walkable ground Y lanes
  const wave = gameMod.generateCountingWave(3, { rng: () => 0.45 });
  assert.ok(wave.runners.length > 0);
  for (const r of wave.runners) {
    assert.ok(r.baseY >= 640 && r.baseY <= 1465, `Counting runner lane y=${r.baseY} must stay in wide flat ground band`);
    const span = Math.abs(r.exitX - r.x);
    assert.ok(span >= layout.WORLD_W, `Counting runner span (${span}) must cross full 2x world width (${layout.WORLD_W})`);
  }
});

test("Skin scene.landmarks override: scales 1920x1080 barn/bowl/pen/mailbox & keeps pen sign + archive restSpots aligned", () => {
  const sprites = require("../static/sprites.js");

  // 1. Unconfigured / null returns built-in LANDMARKS untouched
  assert.strictEqual(layout.resolveLandmarks(null), layout.LANDMARKS);
  assert.strictEqual(layout.resolveLandmarks({}), layout.LANDMARKS);

  // 2. Pen box override auto-aligns roofSignX/roofSignY & both haySpots inside the moved portal/pen
  const movedPortal = layout.resolveLandmarks({
    barn: { x: 200, y: 120, w: 360, h: 240 },
    bowl: { x: 160, y: 380, w: 200, h: 120 },
    pen: { x: 1520, y: 260, w: 300, h: 220 },
    mailbox: { footX: 740, footY: 500 },
  });
  const S = layout.WORLD_SCALE;
  assert.equal(movedPortal.silo.x, Math.round(200 * S * 10) / 10);
  assert.equal(movedPortal.trough.y, Math.round(380 * S * 10) / 10);
  assert.equal(movedPortal.barn.x, Math.round(1520 * S * 10) / 10);
  assert.equal(movedPortal.barn.y, Math.round(260 * S * 10) / 10);
  assert.ok(
    movedPortal.barn.roofSignY >= movedPortal.barn.y && movedPortal.barn.roofSignY <= movedPortal.barn.y + movedPortal.barn.h,
    `Pen sign Y (${movedPortal.barn.roofSignY}) must stay aligned with moved pen box`
  );
  assert.equal(movedPortal.barn.haySpots.length, 2);
  for (const sp of movedPortal.barn.haySpots) {
    assert.ok(
      sp.x >= movedPortal.barn.x && sp.x <= movedPortal.barn.x + movedPortal.barn.w,
      `Archive preview spot X (${sp.x}) must sit inside moved pen X range`
    );
    assert.ok(
      sp.y >= movedPortal.barn.y && sp.y <= movedPortal.barn.y + movedPortal.barn.h,
      `Archive preview spot Y (${sp.y}) must sit inside moved pen Y range`
    );
  }
  assert.equal(movedPortal.mailbox.footX, Math.round(740 * S * 10) / 10);
  assert.equal(movedPortal.mailbox.footY, Math.round(500 * S * 10) / 10);

  // 3. Explicit pen signX/signY & restSpots forwarded via registerExternalSkins
  const extId = "test-portal-landmarks-t9139";
  try {
    sprites.registerExternalSkins([{
      id: extId,
      name: "Portal Landmarks Test",
      backdrops: { day: "./day.webp" },
      scene: {
        landmarks: {
          pen: {
            x: 1500, y: 240, w: 320, h: 240,
            signX: 1660, signY: 265,
            restSpots: [
              { x: 1610, y: 410, scale: 0.66 },
              { x: 1710, y: 418, scale: 0.68 },
            ],
          },
        },
      },
    }]);
    const reg = sprites.getSkinConfig(extId);
    assert.ok(reg && reg.scene && reg.scene.landmarks && reg.scene.landmarks.pen);
    const resolvedExt = layout.resolveLandmarks(reg.scene.landmarks);
    assert.equal(resolvedExt.barn.roofSignX, Math.round(1660 * S * 10) / 10);
    assert.equal(resolvedExt.barn.roofSignY, Math.round(265 * S * 10) / 10);
    assert.equal(resolvedExt.barn.haySpots[0].x, Math.round(1610 * S * 10) / 10);
    assert.equal(resolvedExt.barn.haySpots[0].y, Math.round(410 * S * 10) / 10);
    assert.equal(resolvedExt.barn.haySpots[0].scale, 0.66);
    assert.equal(resolvedExt.barn.haySpots[1].x, Math.round(1710 * S * 10) / 10);
    assert.equal(resolvedExt.barn.haySpots[1].y, Math.round(418 * S * 10) / 10);
    assert.equal(resolvedExt.barn.haySpots[1].scale, 0.68);
  } finally {
    sprites.unregisterExternalSkins();
  }
});

test("Cover minScale & zero-border invariant: ultrawide, standard, portrait & 390px mobile across all map aspect ratios, resize, zoom presets & minimap", () => {
  function assertBorderless(cam, label) {
    const { viewW, viewH, worldW, worldH, scale, tx, ty } = cam.state;
    const cover = Math.max(viewW / worldW, viewH / worldH);
    assert.ok(
      scale >= cover - 1e-6,
      `[${label}] scale ${scale} fell below cover floor ${cover} (${viewW}x${viewH} vs ${worldW}x${worldH})`
    );
    assert.ok(tx <= 0.01, `[${label}] left border exposed: tx=${tx}`);
    assert.ok(ty <= 0.01, `[${label}] top border exposed: ty=${ty}`);
    assert.ok(tx + worldW * scale >= viewW - 0.01, `[${label}] right border exposed: right=${tx + worldW * scale} < ${viewW}`);
    assert.ok(ty + worldH * scale >= viewH - 0.01, `[${label}] bottom border exposed: bottom=${ty + worldH * scale} < ${viewH}`);

    const wr = cam.getViewportWorldRect();
    assert.ok(wr.x >= -0.05 && wr.y >= -0.05, `[${label}] viewport world rect has negative origin (${wr.x}, ${wr.y})`);
    assert.ok(wr.x + wr.w <= worldW + 0.05, `[${label}] viewport world rect overflows right (${wr.x + wr.w} > ${worldW})`);
    assert.ok(wr.y + wr.h <= worldH + 0.05, `[${label}] viewport world rect overflows bottom (${wr.y + wr.h} > ${worldH})`);
  }

  const worldConfigs = [
    { name: "2x-16:9", w: 2784, h: 1566 },
    { name: "1x-16:9", w: 1920, h: 1080 },
    { name: "ultrawide-skin", w: 3200, h: 1200 },
    { name: "square-skin", w: 2048, h: 2048 },
  ];
  const viewports = [
    { name: "ultrawide-2560x1000", w: 2560, h: 1000 },
    { name: "wide-2000x1000", w: 2000, h: 1000 },
    { name: "desktop-1920x1080", w: 1920, h: 1080 },
    { name: "laptop-1440x900", w: 1440, h: 900 },
    { name: "tablet-768x1024", w: 768, h: 1024 },
    { name: "mobile-390x844", w: 390, h: 844 },
    { name: "mobile-390x664", w: 390, h: 664 },
    { name: "8k-7680x4320", w: 7680, h: 4320 },
  ];

  for (const wc of worldConfigs) {
    for (const vp of viewports) {
      const cam = camera.createCamera({ worldW: wc.w, worldH: wc.h });
      cam.setViewport(vp.w, vp.h);

      // 1. All 3 defaultZoom modes must be strictly borderless
      const scales = {};
      for (const mode of ["panorama", "comfort", "close"]) {
        cam.setDefaultZoomMode(mode);
        cam.fitWorld(false);
        assertBorderless(cam, `${wc.name}@${vp.name}/${mode}`);
        scales[mode] = cam.state.scale;
      }
      assert.ok(scales.panorama <= scales.comfort + 1e-6, `${wc.name}@${vp.name}: panorama (${scales.panorama}) <= comfort (${scales.comfort})`);
      assert.ok(scales.comfort <= scales.close + 1e-6, `${wc.name}@${vp.name}: comfort (${scales.comfort}) <= close (${scales.close})`);

      // 2. Aggressive wheel zoom-out at corners must NEVER expose borders on any intermediate frame
      cam.zoomBy(1.5, vp.w * 0.5, vp.h * 0.5);
      for (let i = 0; i < 20; i++) cam.step(0.03);
      cam.panImmediate(-99999, -99999);
      assertBorderless(cam, `${wc.name}@${vp.name}/pan-br`);

      for (let i = 0; i < 25; i++) {
        cam.zoomBy(0.8, vp.w * 0.1, vp.h * 0.9);
        cam.step(0.03);
        assertBorderless(cam, `${wc.name}@${vp.name}/zoom-out-step-${i}`);
      }
      for (let i = 0; i < 40; i++) cam.step(0.05);
      assertBorderless(cam, `${wc.name}@${vp.name}/zoom-out-settled`);
      assert.ok(
        Math.abs(cam.state.scale - cam.computeMinZoomScale()) < 0.001,
        `${wc.name}@${vp.name}: min zoom must settle at cover floor ${cam.computeMinZoomScale()}, got ${cam.state.scale}`
      );

      // 3. Extreme pan clamp at min zoom
      cam.panImmediate(50000, 50000);
      assertBorderless(cam, `${wc.name}@${vp.name}/min-pan-tl`);
      cam.panImmediate(-50000, -50000);
      assertBorderless(cam, `${wc.name}@${vp.name}/min-pan-br`);

      // 4. focusWorldRect, focusWorldPoint, and setFollowTarget with tiny scale must respect cover floor
      cam.focusWorldRect(0, 0, wc.w * 2, wc.h * 2, 0);
      for (let i = 0; i < 30; i++) cam.step(0.04);
      assertBorderless(cam, `${wc.name}@${vp.name}/focusRect-huge`);

      cam.focusWorldPoint(wc.w * 0.5, wc.h * 0.5, 0.05);
      for (let i = 0; i < 30; i++) cam.step(0.04);
      assertBorderless(cam, `${wc.name}@${vp.name}/focusPoint-tiny`);

      cam.setFollowTarget({ x: wc.w * 0.2, y: wc.h * 0.8 }, { lerp: 8, deadzone: 2, scale: 0.05 });
      for (let i = 0; i < 30; i++) cam.step(0.04);
      assertBorderless(cam, `${wc.name}@${vp.name}/followTarget-tiny`);
      cam.setFollowTarget(null);
    }
  }

  // 5. Window resize sequence (including mid-animation resize) + setWorldSize + clampState
  const camResize = camera.createCamera({ worldW: 2784, worldH: 1566 });
  camResize.setViewport(1440, 900);
  camResize.fitPanorama(false);
  assertBorderless(camResize, "resize-start-1440x900");

  // Trigger animated zoom then resize across ultrawide -> mobile -> 16:9
  camResize.zoomBy(1.4, 720, 450);
  camResize.step(0.016);
  for (const [rw, rh] of [[2560, 1000], [390, 844], [2000, 1000], [1920, 1080], [390, 664]]) {
    camResize.setViewport(rw, rh);
    assertBorderless(camResize, `resize-${rw}x${rh}`);
  }

  // Dynamic world size switch after initialization
  camResize.setWorldSize(3200, 1200);
  assertBorderless(camResize, "setWorldSize-3200x1200");
  camResize.setWorldSize(2784, 1566);
  assertBorderless(camResize, "setWorldSize-2784x1566");

  // Stale snapshot restored after resize to ultrawide -> clampState eliminates any border
  camResize.setViewport(2560, 1000);
  camResize.state.scale = 0.5;
  camResize.state.targetScale = 0.5;
  camResize.state.tx = 200;
  camResize.state.ty = 120;
  camResize.clampState();
  assertBorderless(camResize, "clampState-after-stale-snapshot");

  // 6. Minimap viewport box math & visibility consistency across aspect ratios at panorama
  const mw = 168, mh = 96;
  const clampNum = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const checkMinimap = (vw, vh, expectVisible) => {
    const c = camera.createCamera({ worldW: 2784, worldH: 1566 });
    c.setViewport(vw, vh);
    c.fitPanorama(false);
    const wr = c.getViewportWorldRect();
    const visible = wr.w < 2784 * 0.92 || wr.h < 1566 * 0.92;
    assert.equal(visible, expectVisible, `Minimap visibility at ${vw}x${vh} panorama`);
    const sx = mw / 2784, sy = mh / 1566;
    const vx1 = clampNum(wr.x * sx, 1, mw - 9);
    const vy1 = clampNum(wr.y * sy, 1, mh - 9);
    const vx2 = clampNum((wr.x + wr.w) * sx, vx1 + 8, mw - 1);
    const vy2 = clampNum((wr.y + wr.h) * sy, vy1 + 8, mh - 1);
    assert.ok(vx1 >= 1 && vx2 <= mw - 1 && vx2 - vx1 >= 8, `Minimap X box valid at ${vw}x${vh}`);
    assert.ok(vy1 >= 1 && vy2 <= mh - 1 && vy2 - vy1 >= 8, `Minimap Y box valid at ${vw}x${vh}`);
  };
  checkMinimap(1920, 1080, false); // exact 16:9 covers 100% -> minimap hidden
  checkMinimap(1440, 900, true);   // 16:10 crops ~10% width -> minimap visible
  checkMinimap(2560, 1000, true);  // ultrawide crops ~30% height -> minimap visible
  checkMinimap(390, 844, true);    // 390px mobile portrait crops ~74% width -> minimap visible
});

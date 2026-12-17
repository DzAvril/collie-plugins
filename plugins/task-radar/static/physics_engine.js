/**
 * task-radar v0.9.5 · Meadow Hill Geometry, Sheep Layout & Border Collie Herding Physics Engine
 *
 * Pure deterministic local frontend physics (zero network, zero LLM tokens):
 * 1. Rolling meadow hill splines (`meadowHillY`, `meadowBackHillY`, `meadowTrackY`).
 * 2. Fence-safe organic cloud-sheep slot layouts (`0..10` + `+N`).
 * 3. Border Collie sprint/crouch/patrol + ink dust particle & landing bounce choreography.
 * 4. Stable topic ID bucket diff (`diffTopicBuckets`) + transition tracker (`stepFlows`).
 */
(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === "object") {
    root.TaskRadarPhysics = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : typeof window !== "undefined" ? window : this, () => {
  "use strict";

  const TANK_BUCKETS = Object.freeze(["pending", "running", "done"]);

  const TANK_LABELS = Object.freeze({
    pending: "待拍板",
    running: "工作中",
    done: "已完成",
    done_unarchived: "已完成",
    waiting: "待拍板",
    archived: "已归档",
  });

  function clamp(val, lo, hi) {
    return Math.max(lo, Math.min(hi, val));
  }

  function _pseudoRand(seed) {
    const x = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
    return x - Math.floor(x);
  }

  /* ---------- Bucket Normalization & 3-State Count Resolver ---------- */

  function extractThreeCounts(counts) {
    const c = counts || {};
    const pendingRaw =
      c.pending !== undefined
        ? c.pending
        : c.waiting_decision !== undefined
          ? c.waiting_decision
          : c.requires_action !== undefined
            ? c.requires_action
            : c.action !== undefined
              ? c.action
              : 0;
    const runningRaw = c.running !== undefined ? c.running : 0;
    const doneRaw =
      c.done_unarchived !== undefined
        ? c.done_unarchived
        : c.done !== undefined
          ? c.done
          : 0;
    return {
      pending: Math.max(0, Math.round(Number(pendingRaw) || 0)),
      running: Math.max(0, Math.round(Number(runningRaw) || 0)),
      done: Math.max(0, Math.round(Number(doneRaw) || 0)),
    };
  }

  function normalizeBucketName(raw) {
    const s = String(raw || "").trim().toLowerCase();
    if (s === "pending" || s === "waiting_decision" || s === "requires_action" || s === "action") {
      return "pending";
    }
    if (s === "running") return "running";
    if (s === "done" || s === "done_unarchived") return "done";
    if (s === "archived") return "archived";
    return "";
  }

  function normalizeItemBucket(item) {
    if (!item || typeof item !== "object") return "archived";
    const explicit = normalizeBucketName(item.bucket);
    if (explicit) return explicit;
    const st = String(item.state || "").trim().toLowerCase();
    if (st === "requires_action" || st === "pending") return "pending";
    if (st === "running") return "running";
    if (st === "waiting") return "done";
    return "archived";
  }

  function resolveFlowRoute(fromRaw, toRaw) {
    const fromBucket = normalizeBucketName(fromRaw);
    const toBucket = normalizeBucketName(toRaw);
    if (!fromBucket || !toBucket || fromBucket === toBucket) return null;
    if (fromBucket === "pending" && toBucket === "running") {
      return { route: "left-mid", dir: 1, from: "pending", to: "running" };
    }
    if (fromBucket === "running" && toBucket === "pending") {
      return { route: "left-mid", dir: -1, from: "running", to: "pending" };
    }
    if (fromBucket === "running" && toBucket === "done") {
      return { route: "mid-right", dir: 1, from: "running", to: "done" };
    }
    if (fromBucket === "done" && toBucket === "running") {
      return { route: "mid-right", dir: -1, from: "done", to: "running" };
    }
    if (fromBucket === "pending" && toBucket === "done") {
      return { route: "left-right", dir: 1, from: "pending", to: "done" };
    }
    if (fromBucket === "done" && toBucket === "pending") {
      return { route: "left-right", dir: -1, from: "done", to: "pending" };
    }
    return null;
  }

  /**
   * Diff previous topic bucket map against incoming topics list by stable `id`.
   * Returns `{ transitions, archiveTransitions, nextMap }`.
   */
  function diffTopicBuckets(prevMap, nextTopics) {
    const prev =
      prevMap instanceof Map
        ? prevMap
        : prevMap && typeof prevMap === "object"
          ? new Map(Object.entries(prevMap))
          : new Map();
    const list = Array.isArray(nextTopics) ? nextTopics : [];
    const nextMap = new Map();
    const transitions = [];
    const archiveTransitions = [];

    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const title = String(item.title || item.topic || "").trim();
      const id = String(item.id || (title ? `topic:${title}` : "")).trim();
      if (!id) continue;
      const bucket = normalizeItemBucket(item);
      nextMap.set(id, { id, title: title || id, bucket });

      if (!prev.has(id)) continue;
      const oldRec = prev.get(id);
      const fromBucket = normalizeBucketName(
        typeof oldRec === "string" ? oldRec : (oldRec && oldRec.bucket) || ""
      );
      if (!fromBucket || fromBucket === bucket) continue;

      const routeInfo = resolveFlowRoute(fromBucket, bucket);
      if (routeInfo) {
        transitions.push({
          id,
          title: title || (oldRec && oldRec.title) || id,
          from: routeInfo.from,
          to: routeInfo.to,
          route: routeInfo.route,
          dir: routeInfo.dir,
        });
      } else {
        archiveTransitions.push({
          id,
          title: title || (oldRec && oldRec.title) || id,
          from: fromBucket,
          to: bucket,
        });
      }
    }

    return { transitions, archiveTransitions, nextMap };
  }

  /* ---------- Topic State Transition Tracker ---------- */

  function createFlowTracker() {
    return {
      flows: [],
      seq: 0,
    };
  }

  function spawnFlow(tracker, spec) {
    if (!tracker || !spec) return null;
    const routeInfo = resolveFlowRoute(spec.from, spec.to);
    if (!routeInfo) return null;
    tracker.seq += 1;
    const id = tracker.seq;
    const duration = clamp(Number(spec.duration) || 1.65, 0.52, 3.5);
    const initialAge = clamp(Number(spec.initialAge) || 0, 0, duration * 0.92);

    const flow = {
      id,
      from: routeInfo.from,
      to: routeInfo.to,
      title: String(spec.title || "").trim(),
      route: routeInfo.route,
      dir: routeInfo.dir,
      age: initialAge,
      duration,
      keepCounts: Boolean(spec.keepCounts),
      targetArrived: initialAge >= duration * 0.28,
    };
    tracker.flows.push(flow);
    return flow;
  }

  function stepFlows(tracker, dtSec) {
    if (!tracker) return { activeFlows: [], newlyArrived: [] };
    const dt = clamp(Number.isFinite(Number(dtSec)) ? Number(dtSec) : 0.016, 0, 0.06);
    const kept = [];
    const activeFlows = [];
    const newlyArrived = [];

    for (let i = 0; i < tracker.flows.length; i += 1) {
      const f = tracker.flows[i];
      f.age += dt;
      if (f.age >= f.duration) continue;

      const p = clamp(f.age / f.duration, 0, 1);
      if (!f.targetArrived && p >= 0.28) {
        f.targetArrived = true;
        newlyArrived.push({
          id: f.id,
          from: f.from,
          to: f.to,
          title: f.title,
          route: f.route,
          dir: f.dir,
        });
      }

      kept.push(f);
      activeFlows.push({
        id: f.id,
        from: f.from,
        to: f.to,
        title: f.title,
        route: f.route,
        dir: f.dir,
        progress: p,
        keepCounts: Boolean(f.keepCounts),
      });
    }

    tracker.flows = kept;
    return { activeFlows, newlyArrived };
  }

  /* ---------- Editorial Ink-Line Meadow & Border Collie Herding Physics ---------- */

  const MEADOW_WIDTH = 264;
  const MEADOW_HEIGHT = 126;
  const MAX_SHEEP_PER_ZONE = 10;
  const MEADOW_FENCES = Object.freeze([88, 176]);

  const MEADOW_ZONES = Object.freeze({
    pending: Object.freeze({ key: "pending", x0: 0, x1: 88, cx: 44, label: "待拍板" }),
    running: Object.freeze({ key: "running", x0: 88, x1: 176, cx: 132, label: "工作中" }),
    done: Object.freeze({ key: "done", x0: 176, x1: 264, cx: 220, label: "已完成" }),
  });

  const _MAIN_HILL_CTRL = Object.freeze([
    Object.freeze({ x: 0, y: 92.5 }),
    Object.freeze({ x: 76, y: 83.2 }),
    Object.freeze({ x: 148, y: 87.4 }),
    Object.freeze({ x: 218, y: 83.4 }),
    Object.freeze({ x: 264, y: 87.2 }),
  ]);

  const _BACK_HILL_CTRL = Object.freeze([
    Object.freeze({ x: 0, y: 82.5 }),
    Object.freeze({ x: 112, y: 71.2 }),
    Object.freeze({ x: 264, y: 81.2 }),
  ]);

  function _evalCatmullY(pts, rawX) {
    const x = clamp(Number(rawX) || 0, pts[0].x, pts[pts.length - 1].x);
    let idx = 0;
    for (let i = 0; i < pts.length - 1; i += 1) {
      if (x >= pts[i].x && x <= pts[i + 1].x) {
        idx = i;
        break;
      }
    }
    const p0 = pts[Math.max(0, idx - 1)];
    const p1 = pts[idx];
    const p2 = pts[Math.min(pts.length - 1, idx + 1)];
    const p3 = pts[Math.min(pts.length - 1, idx + 2)];
    const span = Math.max(1e-4, p2.x - p1.x);
    const t = clamp((x - p1.x) / span, 0, 1);
    const t2 = t * t;
    const t3 = t2 * t;
    const m1 = ((p2.y - p0.y) / Math.max(1e-4, p2.x - p0.x)) * span * 0.82;
    const m2 = ((p3.y - p1.y) / Math.max(1e-4, p3.x - p1.x)) * span * 0.82;
    const h00 = 2 * t3 - 3 * t2 + 1;
    const h10 = t3 - 2 * t2 + t;
    const h01 = -2 * t3 + 3 * t2;
    const h11 = t3 - t2;
    return h00 * p1.y + h10 * m1 + h01 * p2.y + h11 * m2;
  }

  function meadowHillY(x) {
    return _evalCatmullY(_MAIN_HILL_CTRL, x);
  }

  function meadowHillSlope(x) {
    const eps = 1.5;
    return (meadowHillY(x + eps) - meadowHillY(x - eps)) / (2 * eps);
  }

  function meadowBackHillY(x) {
    return _evalCatmullY(_BACK_HILL_CTRL, x);
  }

  function meadowTrackY(x) {
    return clamp(meadowHillY(x) + 24.5, 105, 121.0);
  }

  // Hand-curated organic sheep meadow positions per zone (strict >= 13px clearance from fences x=88, 176)
  const _ZONE_SHEEP_TEMPLATES = Object.freeze({
    pending: Object.freeze([
      Object.freeze({ x: 42, dy: -3.2, facing: 1, scale: 1.00 }),
      Object.freeze({ x: 22, dy: 1.8, facing: 1, scale: 0.96 }),
      Object.freeze({ x: 63, dy: -5.4, facing: -1, scale: 0.94 }),
      Object.freeze({ x: 35, dy: 4.5, facing: 1, scale: 0.98 }),
      Object.freeze({ x: 56, dy: 3.4, facing: -1, scale: 0.95 }),
      Object.freeze({ x: 18, dy: -6.2, facing: 1, scale: 0.90 }),
      Object.freeze({ x: 69, dy: 1.6, facing: -1, scale: 0.92 }),
      Object.freeze({ x: 46, dy: -9.8, facing: 1, scale: 0.88 }),
      Object.freeze({ x: 29, dy: -8.8, facing: 1, scale: 0.87 }),
      Object.freeze({ x: 60, dy: 4.8, facing: -1, scale: 0.93 }),
    ]),
    running: Object.freeze([
      Object.freeze({ x: 118, dy: -3.4, facing: 1, scale: 1.00 }),
      Object.freeze({ x: 146, dy: 2.2, facing: -1, scale: 0.98 }),
      Object.freeze({ x: 133, dy: -7.0, facing: 1, scale: 0.94 }),
      Object.freeze({ x: 108, dy: 3.6, facing: 1, scale: 0.96 }),
      Object.freeze({ x: 157, dy: -3.8, facing: -1, scale: 0.93 }),
      Object.freeze({ x: 126, dy: 4.6, facing: 1, scale: 0.97 }),
      Object.freeze({ x: 142, dy: -9.8, facing: -1, scale: 0.89 }),
      Object.freeze({ x: 112, dy: -8.8, facing: 1, scale: 0.88 }),
      Object.freeze({ x: 155, dy: 4.4, facing: -1, scale: 0.94 }),
      Object.freeze({ x: 134, dy: 0.4, facing: 1, scale: 0.95 }),
    ]),
    done: Object.freeze([
      Object.freeze({ x: 205, dy: -3.6, facing: -1, scale: 0.98 }),
      Object.freeze({ x: 229, dy: -5.0, facing: -1, scale: 0.96 }),
      Object.freeze({ x: 247, dy: 1.2, facing: -1, scale: 0.96 }),
      Object.freeze({ x: 196, dy: 3.8, facing: 1, scale: 0.97 }),
      Object.freeze({ x: 217, dy: 3.2, facing: -1, scale: 0.98 }),
      Object.freeze({ x: 239, dy: -9.2, facing: -1, scale: 0.90 }),
      Object.freeze({ x: 211, dy: -10.4, facing: 1, scale: 0.88 }),
      Object.freeze({ x: 234, dy: 4.6, facing: -1, scale: 0.95 }),
      Object.freeze({ x: 194, dy: -8.4, facing: 1, scale: 0.89 }),
      Object.freeze({ x: 248, dy: -6.0, facing: -1, scale: 0.90 }),
    ]),
  });

  function computeMeadowSheepSlots(zoneKey, rawCount) {
    const key = normalizeBucketName(zoneKey);
    const tpl = _ZONE_SHEEP_TEMPLATES[key] || [];
    const total = Math.max(0, Math.round(Number(rawCount) || 0));
    const rendered = Math.min(total, MAX_SHEEP_PER_ZONE);
    const overflow = Math.max(0, total - MAX_SHEEP_PER_ZONE);
    const slots = [];
    for (let i = 0; i < rendered; i += 1) {
      const s = tpl[i];
      const y = meadowHillY(s.x) + s.dy;
      slots.push({
        index: i,
        zone: key,
        x: s.x,
        y,
        facing: s.facing,
        scale: s.scale,
        phase: i * 1.37 + (key === "running" ? 0.5 : key === "done" ? 1.9 : 0.1),
      });
    }
    slots.sort((a, b) => a.y - b.y);
    return {
      zone: key,
      total,
      rendered,
      overflow,
      slots,
    };
  }

  function pickZoneAnchorPoint(zoneKey, count, role) {
    const key = normalizeBucketName(zoneKey) || "running";
    const tpl = _ZONE_SHEEP_TEMPLATES[key] || _ZONE_SHEEP_TEMPLATES.running;
    const c = Math.max(0, Math.round(Number(count) || 0));
    const idx =
      role === "source"
        ? clamp(Math.min(c, MAX_SHEEP_PER_ZONE) - 1, 0, tpl.length - 1)
        : clamp(Math.min(Math.max(c - 1, 0), MAX_SHEEP_PER_ZONE - 1), 0, tpl.length - 1);
    const s = tpl[idx] || tpl[0];
    return {
      x: s.x,
      y: meadowHillY(s.x) + s.dy,
    };
  }

  function createHerdingController() {
    const startX = 166;
    return {
      collie: {
        x: startX,
        y: meadowTrackY(startX),
        vx: 0,
        facing: -1,
        posture: "idle", // idle | patrol | sprint | crouch
        gaitPhase: 0,
        tailPhase: 0,
        speedNorm: 0,
      },
      dust: [],
      bounces: [], // { zone, x, y, age, duration }
      dustCooldown: 0,
      seq: 0,
    };
  }

  function spawnCollieDust(ctrl, x, y, facing, count) {
    if (!ctrl) return;
    const n = Math.max(1, Math.min(5, Number(count) || 2));
    for (let i = 0; i < n; i += 1) {
      ctrl.seq += 1;
      const r0 = _pseudoRand(ctrl.seq * 7.3 + i * 3.1);
      const r1 = _pseudoRand(ctrl.seq * 11.9 + i * 5.7);
      ctrl.dust.push({
        x: x - facing * (8 + r0 * 5),
        y: y + 1.5 - r1 * 2.5,
        vx: -facing * (12 + r0 * 16),
        vy: -(4 + r1 * 9),
        r: 0.75 + r0 * 0.75,
        age: 0,
        life: 0.34 + r1 * 0.24,
      });
    }
  }

  function spawnSheepLandingBounce(ctrl, zoneKey, x, y) {
    if (!ctrl) return;
    ctrl.bounces.push({
      zone: normalizeBucketName(zoneKey) || "running",
      x: Number(x) || MEADOW_ZONES.running.cx,
      y: Number(y) || meadowHillY(MEADOW_ZONES.running.cx),
      age: 0,
      duration: 0.56,
    });
  }

  function computeCollieHomeX(counts) {
    const c = extractThreeCounts(counts);
    if (c.running > 0) return MEADOW_ZONES.running.cx + 18;
    if (c.pending > 0) return MEADOW_ZONES.pending.cx + 12;
    return MEADOW_ZONES.done.cx - 24;
  }

  function stepHerdingController(ctrl, params) {
    if (!ctrl) return null;
    const p = params || {};
    const dt = clamp(Number(p.dtSec) || 0, 0, 1 / 30);
    const clockSec = Number(p.clockSec) || 0;
    const counts = extractThreeCounts(p.counts);
    const activeFlows = Array.isArray(p.activeFlows) ? p.activeFlows : [];
    const col = ctrl.collie;

    if (activeFlows.length > 0) {
      const fl = activeFlows[activeFlows.length - 1];
      const srcPt = pickZoneAnchorPoint(fl.from, counts[fl.from] + 1, "source");
      const tgtPt = pickZoneAnchorPoint(fl.to, counts[fl.to], "target");
      const dir = fl.dir >= 0 ? 1 : -1;
      const behindSrcX = clamp(srcPt.x - dir * 15, 18, MEADOW_WIDTH - 18);
      const escortEndX = clamp(tgtPt.x - dir * 10, 18, MEADOW_WIDTH - 18);
      const prog = clamp(Number(fl.progress) || 0, 0, 1);

      let targetX = behindSrcX;
      let posture = "sprint";
      let desiredFacing = dir;
      if (prog < 0.20) {
        targetX = behindSrcX;
        posture = "sprint";
        desiredFacing = targetX >= col.x ? 1 : -1;
      } else if (prog < 0.34) {
        targetX = behindSrcX;
        posture = "crouch";
        desiredFacing = dir;
      } else if (prog < 0.82) {
        const u = clamp((prog - 0.34) / 0.48, 0, 1);
        const smoothU = u * u * (3 - 2 * u);
        targetX = behindSrcX + (escortEndX - behindSrcX) * smoothU;
        posture = "sprint";
        desiredFacing = dir;
      } else {
        targetX = escortEndX;
        posture = "crouch";
        desiredFacing = dir;
      }

      const prevX = col.x;
      if (dt > 0) {
        const gain = posture === "sprint" ? 11.5 : 8.0;
        const step = 1 - Math.exp(-gain * dt);
        col.x = clamp(col.x + (targetX - col.x) * step, 16, MEADOW_WIDTH - 16);
        col.vx = (col.x - prevX) / dt;
      }
      col.y = meadowTrackY(col.x);
      col.facing = Math.abs(col.vx) > 8 ? (col.vx > 0 ? 1 : -1) : desiredFacing;
      col.posture = Math.abs(col.vx) > 22 ? "sprint" : posture;
      col.speedNorm = clamp(Math.abs(col.vx) / 110, 0, 1);
      col.gaitPhase += dt * (4.5 + col.speedNorm * 14.0);
      col.tailPhase += dt * (4.2 + col.speedNorm * 4.0);

      ctrl.dustCooldown = Math.max(0, ctrl.dustCooldown - dt);
      if (col.posture === "sprint" && col.speedNorm > 0.25 && ctrl.dustCooldown <= 0) {
        spawnCollieDust(ctrl, col.x, col.y, col.facing, 2);
        ctrl.dustCooldown = 0.065;
      }
    } else {
      const homeX = computeCollieHomeX(counts);
      const swayAmp = counts.running > 0 ? 13 : counts.pending > 0 ? 9 : 6;
      const swayFreq = counts.running > 0 ? 0.55 : 0.32;
      const targetX = clamp(homeX + Math.sin(clockSec * swayFreq) * swayAmp, 22, MEADOW_WIDTH - 22);
      const prevX = col.x;
      if (dt > 0) {
        const step = 1 - Math.exp(-3.4 * dt);
        col.x = clamp(col.x + (targetX - col.x) * step, 18, MEADOW_WIDTH - 18);
        col.vx = (col.x - prevX) / dt;
      } else {
        col.x = homeX;
        col.vx = 0;
      }
      col.y = meadowTrackY(col.x);
      const absV = Math.abs(col.vx);
      if (absV > 3.2) {
        col.facing = col.vx > 0 ? 1 : -1;
        col.posture = absV > 26 ? "sprint" : "patrol";
      } else {
        col.posture = "idle";
      }
      col.speedNorm = clamp(absV / 80, 0, 1);
      col.gaitPhase += dt * (absV > 2 ? 3.5 + col.speedNorm * 8.0 : 0.6);
      col.tailPhase += dt * (counts.running > 0 ? 3.6 : 2.2);
    }

    const liveDust = [];
    for (let i = 0; i < ctrl.dust.length; i += 1) {
      const d = ctrl.dust[i];
      d.age += dt;
      if (d.age >= d.life) continue;
      d.x += d.vx * dt;
      d.y += d.vy * dt;
      d.vx *= Math.pow(0.86, dt * 60);
      d.vy += 18 * dt;
      const alpha = (1 - d.age / d.life) * 0.58;
      liveDust.push({ x: d.x, y: d.y, r: d.r, alpha: clamp(alpha, 0, 1) });
    }
    ctrl.dust = ctrl.dust.filter((d) => d.age < d.life);

    const liveBounces = [];
    for (let i = 0; i < ctrl.bounces.length; i += 1) {
      const b = ctrl.bounces[i];
      b.age += dt;
      if (b.age >= b.duration) continue;
      const p = b.age / b.duration;
      const hop = Math.abs(Math.sin(p * Math.PI * 2.0)) * Math.exp(-p * 3.4) * 4.5;
      liveBounces.push({
        zone: b.zone,
        x: b.x,
        y: b.y,
        progress: p,
        hop,
        alpha: 1 - p,
      });
    }
    ctrl.bounces = ctrl.bounces.filter((b) => b.age < b.duration);

    return {
      collie: col,
      dust: liveDust,
      bounces: liveBounces,
    };
  }

  return {
    TANK_BUCKETS,
    TANK_LABELS,
    MEADOW_WIDTH,
    MEADOW_HEIGHT,
    MAX_SHEEP_PER_ZONE,
    MEADOW_FENCES,
    MEADOW_ZONES,
    extractThreeCounts,
    normalizeBucketName,
    normalizeItemBucket,
    resolveFlowRoute,
    diffTopicBuckets,
    createFlowTracker,
    spawnFlow,
    stepFlows,
    meadowHillY,
    meadowHillSlope,
    meadowBackHillY,
    meadowTrackY,
    computeMeadowSheepSlots,
    pickZoneAnchorPoint,
    createHerdingController,
    spawnCollieDust,
    spawnSheepLandingBounce,
    computeCollieHomeX,
    stepHerdingController,
  };
});

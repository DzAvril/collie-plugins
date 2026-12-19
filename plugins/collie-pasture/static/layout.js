/* Open 2.5D Meadow Spatial Layout: exact landmark coords, walkable/collision zones,
   Y-depth perspective scaling, anti-crowding flock clustering (>6/topic or >24 total), and soft repulsion. */
(function (global) {
  "use strict";

  const WORLD_W = 1920;
  const WORLD_H = 1080;

  const MAX_SHEEP_PER_TOPIC = 6;
  const MAX_TOTAL_VISIBLE_SHEEP = 24;

  // Continuous one-point perspective linear scale anchored to backdrop horizon geometry:
  // scale(y) = clamp((y - PERSPECTIVE_HORIZON_Y) / (PERSPECTIVE_REF_Y - PERSPECTIVE_HORIZON_Y), 0.50, 1.15)
  // Smooth continuous values: y=485 -> 0.50x (far hill), y=620 -> 0.69x (barn/mid), y=700 -> 0.81x (mid-front), y=850 -> 1.02x (foreground), y=920 -> 1.12x
  const PERSPECTIVE_HORIZON_Y = 140;
  const PERSPECTIVE_REF_Y = 835;
  const DEPTH_SCALE_MIN = 0.50;
  const DEPTH_SCALE_MAX = 1.15;

  /**
   * Exact pixel coordinates measured against 1920x1080 scaled day & night backdrops.
   */
  const LANDMARKS = Object.freeze({
    silo: {
      x: 278, y: 218, w: 444, h: 308,
      badgeX: 505, badgeY: 222,
    },
    trough: {
      x: 212, y: 504, w: 256, h: 146,
      badgeX: 336, badgeY: 462,
    },
    windmill: {
      x: 1264, y: 174, w: 176, h: 256,
      hubX: 1332, hubY: 228,
      bladeSize: 226,
      badgeX: 1352, badgeY: 438,
    },
    barn: {
      x: 1604, y: 444, w: 308, h: 234,
      roofSignX: 1762, roofSignY: 472,
      haySpots: [
        { x: 1732, y: 618, scale: 0.72 },
        { x: 1812, y: 626, scale: 0.74 },
      ],
    },
    // Roadside mailbox planted naturally at the sunny dirt-road fork
    mailbox: {
      footX: 760, footY: 636,
      x: 716, y: 504, w: 92, h: 138,
    },
  });

  /**
   * Walkable meadow boundary & solid obstacle colliders.
   * Used for sheep repulsion clamping AND reserved as collision extension points for future walkable farmer avatar.
   */
  const WALKABLE_BOUNDS = Object.freeze({
    minX: 185,
    maxX: 1690,
    minY: 455,
    maxY: 965,
  });

  /**
   * Safe grass bounds for user-dragged topic sheep placement (strictly below horizon/sky/top-HUD and clear of viewport edges).
   */
  const SHEEP_DROP_BOUNDS = Object.freeze({
    minX: 220,
    maxX: 1655,
    minY: 472,
    maxY: 942,
  });

  const COLLIDERS = Object.freeze([
    { id: "barn-silo", kind: "rect", x: 245, y: 200, w: 500, h: 332 },
    { id: "water-trough", kind: "rect", x: 205, y: 495, w: 270, h: 162 },
    { id: "windmill-hill", kind: "rect", x: 1230, y: 160, w: 240, h: 292 },
    { id: "windmill-rocks", kind: "rect", x: 1245, y: 465, w: 275, h: 78 },
    { id: "sheep-shed", kind: "rect", x: 1565, y: 430, w: 355, h: 275 },
    { id: "mailbox-post", kind: "circle", x: 760, y: 630, r: 112 },
    { id: "left-foliage", kind: "rect", x: 0, y: 0, w: 215, h: 780 },
    { id: "bottom-right-bush", kind: "rect", x: 1660, y: 840, w: 260, h: 240 },
  ]);

  /**
   * Scenic dirt-road & slope waypoints for Border Collie's natural patrol.
   */
  const PATROL_WAYPOINTS = Object.freeze([
    { x: 878, y: 654 }, // Sunny central road fork (home)
    { x: 645, y: 718 }, // Mid-left dirt road bend
    { x: 455, y: 810 }, // Foreground-left sunlit road
    { x: 735, y: 760 }, // Foreground meadow edge
    { x: 1095, y: 615 }, // Road crossing toward windmill
    { x: 1185, y: 505 }, // Mid-right path up to windmill
    { x: 965, y: 585 }, // Central valley lookout
  ]);

  /**
   * 3-Tier Depth-Layered Spatial Zones (1920x1080 world coords, clear of all landmarks & colliders):
   *  - Far Background (y ~ 468..536, scale ~0.73x..0.78x): WINDMILL_NAP_SLOTS — scheduled/timer napping sheep
   *  - Mid-ground (y ~ 588..668, scale ~0.82x..0.88x): IDLE_GRAZE_SLOTS — completed/idle head-down grazing sheep
   *  - Foreground (y ~ 815..928, scale ~0.99x..1.07x): ATTENTION_SLOTS & MEADOW_ROAM_SLOTS — working & attention sheep closest to camera
   */
  const WINDMILL_NAP_SLOTS = Object.freeze([
    { id: "wm-1", x: 1135, y: 478, rx: 22, ry: 12 },
    { id: "wm-2", x: 935, y: 492, rx: 22, ry: 12 },
    { id: "wm-3", x: 790, y: 482, rx: 22, ry: 12 },
    { id: "wm-4", x: 1265, y: 534, rx: 22, ry: 12 },
    { id: "wm-5", x: 1045, y: 522, rx: 22, ry: 12 },
    { id: "wm-6", x: 1450, y: 540, rx: 22, ry: 12 },
    { id: "wm-7", x: 880, y: 538, rx: 22, ry: 12 },
    { id: "wm-8", x: 1360, y: 526, rx: 22, ry: 12 },
  ]);

  // 16 spacious, naturally staggered mid-ground slots spanning LEFT, CENTER, and RIGHT open meadow
  // (every slot >=135px horizontal / >=68px vertical separation & strictly clear of mailbox/barn/trough!)
  const IDLE_GRAZE_SLOTS = Object.freeze([
    { id: "idle-1",  x: 1265, y: 604, rx: 28, ry: 14 },
    { id: "idle-2",  x: 560,  y: 638, rx: 28, ry: 14 },
    { id: "idle-3",  x: 1470, y: 668, rx: 28, ry: 14 },
    { id: "idle-4",  x: 1055, y: 626, rx: 28, ry: 14 },
    { id: "idle-5",  x: 1320, y: 716, rx: 28, ry: 14 },
    { id: "idle-6",  x: 455,  y: 718, rx: 28, ry: 14 },
    { id: "idle-7",  x: 1410, y: 598, rx: 28, ry: 14 },
    { id: "idle-8",  x: 965,  y: 592, rx: 28, ry: 14 },
    { id: "idle-9",  x: 1155, y: 706, rx: 28, ry: 14 },
    { id: "idle-10", x: 645,  y: 742, rx: 28, ry: 14 },
    { id: "idle-11", x: 1515, y: 746, rx: 28, ry: 14 },
    { id: "idle-12", x: 895,  y: 718, rx: 28, ry: 14 },
    { id: "idle-13", x: 350,  y: 752, rx: 28, ry: 14 },
    { id: "idle-14", x: 1035, y: 756, rx: 28, ry: 14 },
    { id: "idle-15", x: 1225, y: 762, rx: 28, ry: 14 },
    { id: "idle-16", x: 1390, y: 764, rx: 28, ry: 14 },
  ]);

  const ATTENTION_SLOTS = Object.freeze([
    { id: "attn-1", x: 955, y: 842, rx: 30, ry: 16 },
    { id: "attn-2", x: 740, y: 862, rx: 30, ry: 16 },
    { id: "attn-3", x: 1175, y: 856, rx: 30, ry: 16 },
    { id: "attn-4", x: 855, y: 912, rx: 30, ry: 16 },
    { id: "attn-5", x: 1080, y: 914, rx: 30, ry: 16 },
  ]);

  const MEADOW_ROAM_SLOTS = Object.freeze([
    { id: "roam-1", x: 1075, y: 846, rx: 86, ry: 30 },
    { id: "roam-2", x: 780, y: 856, rx: 84, ry: 30 },
    { id: "roam-3", x: 1320, y: 852, rx: 82, ry: 30 },
    { id: "roam-4", x: 560, y: 878, rx: 78, ry: 28 },
    { id: "roam-5", x: 930, y: 916, rx: 84, ry: 24 },
    { id: "roam-6", x: 1200, y: 916, rx: 82, ry: 24 },
    { id: "roam-7", x: 670, y: 916, rx: 76, ry: 24 },
    { id: "roam-8", x: 1445, y: 868, rx: 74, ry: 28 },
  ]);

  const MACHINE_CAMP_SLOTS = Object.freeze([
    { id: "camp-hub", grazeX: 1180, grazeY: 735, rx: 185, ry: 82 },
    { id: "camp-remote-1", grazeX: 590, grazeY: 828, rx: 155, ry: 68 },
    { id: "camp-remote-2", grazeX: 1475, grazeY: 790, rx: 148, ry: 68 },
    { id: "camp-remote-3", grazeX: 1030, grazeY: 560, rx: 140, ry: 52 },
  ]);

  // Dedicated sunlit foreground-left Visitor Meadow for online peer dogs (clear of sheep, trough, camps & mailbox).
  // Horizontally staggered from PEER_OFFLINE_SLOTS so unread bubbles above online peers never cover offline peers.
  const PEER_VISITOR_SLOTS = Object.freeze([
    { id: "peer-1", x: 298, y: 892, rx: 22, ry: 10 },
    { id: "peer-2", x: 434, y: 932, rx: 22, ry: 10 },
    { id: "peer-3", x: 520, y: 846, rx: 20, ry: 10 },
    { id: "peer-4", x: 366, y: 824, rx: 18, ry: 8 },
    { id: "peer-5", x: 222, y: 950, rx: 18, ry: 8 },
    { id: "peer-6", x: 234, y: 822, rx: 18, ry: 8 },
  ]);

  // Low-key quiet fence-side rest strip for offline/paused paired peers (well below water-trough & horizontally staggered from online slots).
  const PEER_OFFLINE_SLOTS = Object.freeze([
    { id: "peer-off-1", x: 516, y: 764, rx: 6, ry: 4 },
    { id: "peer-off-2", x: 380, y: 756, rx: 6, ry: 4 },
    { id: "peer-off-3", x: 244, y: 764, rx: 6, ry: 4 },
    { id: "peer-off-4", x: 540, y: 836, rx: 6, ry: 4 },
  ]);

  const PEER_COAT_ORDER = Object.freeze([
    "shiba",
    "husky",
    "ragdoll",
    "russian-blue",
    "black-cat",
    "border-collie",
  ]);

  function pickPeerCoat(peerId, hostCoat) {
    const h = hashStr(String(peerId || "peer"));
    const host = String(hostCoat || "border-collie").trim();
    const preferred = PEER_COAT_ORDER.filter((c) => c !== host);
    const pool = preferred.length ? preferred : PEER_COAT_ORDER;
    return pool[h % pool.length];
  }

  /**
   * Place paired visitor peer dogs in the dedicated visitor meadow (online) or quiet fence strip (offline),
   * strictly avoiding colliders, mailbox, topic sheep, machine camps, and pairwise overlap.
   */
  function computePeerNodes(peers, opts) {
    const list = Array.isArray(peers) ? peers : [];
    if (!list.length) return [];
    const cfg = opts || {};
    const sheepNodes = Array.isArray(cfg.sheepNodes) ? cfg.sheepNodes : [];
    const islands = Array.isArray(cfg.islands) ? cfg.islands : [];
    const mailbox = cfg.mailbox || LANDMARKS.mailbox;
    const hostCoat = cfg.hostCoat || "border-collie";
    const nodes = [];
    let onlineIdx = 0;
    let offlineIdx = 0;

    for (const p of list) {
      if (!p || !p.id) continue;
      const isOnline = Boolean(p.online);
      const h = hashStr(`peer:${p.id}:${p.hubId || ""}`);
      let base;
      if (isOnline) {
        if (onlineIdx < PEER_VISITOR_SLOTS.length) {
          base = PEER_VISITOR_SLOTS[onlineIdx];
        } else {
          const extra = onlineIdx - PEER_VISITOR_SLOTS.length;
          base = {
            x: 245 + (extra % 4) * 58,
            y: 845 + Math.floor(extra / 4) * 44,
            rx: 20,
            ry: 10,
          };
        }
        onlineIdx++;
      } else {
        if (offlineIdx < PEER_OFFLINE_SLOTS.length) {
          base = PEER_OFFLINE_SLOTS[offlineIdx];
        } else {
          const extra = offlineIdx - PEER_OFFLINE_SLOTS.length;
          base = {
            x: 224 + (extra % 3) * 44,
            y: 792 + Math.floor(extra / 3) * 34,
            rx: 6,
            ry: 4,
          };
        }
        offlineIdx++;
      }

      let px = base.x;
      let py = base.y;

      // Push clear of mailbox, machine camps, sheep, and previously placed peer dogs
      const PEER_SEP_X = 126;
      const PEER_SEP_Y = 68;
      for (let iter = 0; iter < 18; iter++) {
        let moved = false;
        // Mailbox clearance (>= 135px)
        const mbx = mailbox.footX ?? 760;
        const mby = mailbox.footY ?? 636;
        const mdx = px - mbx;
        const mdy = py - mby;
        const mdist = Math.hypot(mdx, mdy) || 1;
        if (mdist < 135) {
          px += (mdx / mdist) * (135 - mdist + 4);
          py += (mdy / mdist) * (135 - mdist + 4);
          moved = true;
        }
        // Machine camp ellipse clearance
        for (const isl of islands) {
          const rx = (isl.rx || 140) + 46;
          const ry = (isl.ry || 64) + 34;
          const dx = (px - isl.centerX) / rx;
          const dy = (py - isl.centerY) / ry;
          const d = Math.hypot(dx, dy);
          if (d < 1) {
            const nx = d > 0.001 ? dx / d : -1;
            const ny = d > 0.001 ? dy / d : 0.4;
            px = isl.centerX + nx * rx;
            py = isl.centerY + ny * ry;
            moved = true;
          }
        }
        // Sheep clearance (>= 104px so unread greeting bubbles stay clear of nearby sheep)
        for (const sn of sheepNodes) {
          const dx = px - sn.x;
          const dy = py - sn.y;
          const dist = Math.hypot(dx, dy) || 1;
          if (dist < 104) {
            const push = (104 - dist) + 4;
            px += (dx / dist) * push;
            py += (dy / dist) * push;
            moved = true;
          }
        }
        // Pairwise peer separation (>= 126px horizontal / 68px vertical to keep sprites, nameplates & bubbles clear)
        for (const other of nodes) {
          const dx = px - other.x;
          const dy = py - other.y;
          const ell = Math.hypot(dx / PEER_SEP_X, dy / PEER_SEP_Y);
          if (ell < 1) {
            const ang = (Math.abs(dx) + Math.abs(dy) > 1) ? Math.atan2(dy / PEER_SEP_Y, dx / PEER_SEP_X) : ((h % 628) / 100);
            const deficit = (1 - ell) + 0.06;
            px += Math.cos(ang) * PEER_SEP_X * deficit * 0.65;
            py += Math.sin(ang) * PEER_SEP_Y * deficit * 0.65;
            moved = true;
          }
        }
        const safe = resolveCollision(
          clamp(px, WALKABLE_BOUNDS.minX + 26, 548),
          clamp(py, 742, WALKABLE_BOUNDS.maxY - 10),
          24
        );
        px = safe.x;
        py = safe.y;
        if (!moved) break;
      }

      const facing = (h % 2 === 0) ? 1 : -1;
      nodes.push({
        kind: "peer",
        id: p.id,
        peer: p,
        name: p.name,
        online: isOnline,
        coatId: pickPeerCoat(p.id, hostCoat),
        x: px,
        y: py,
        homeX: px,
        homeY: py,
        roamRx: isOnline ? (base.rx || 26) : 0,
        roamRy: isOnline ? (base.ry || 12) : 0,
        scale: depthScale(py) * 0.88,
        facing,
        dir: facing >= 0 ? "SE" : "SW",
        phase: (h % 628) / 100,
      });
    }
    return nodes;
  }

  function machineSlotForIndex(idx) {
    if (idx < MACHINE_CAMP_SLOTS.length) return MACHINE_CAMP_SLOTS[idx];
    return slotForIndex(idx);
  }

  /**
   * Place a machine camp's wooden plaque cleanly at the 6-o'clock bottom outer rim BELOW every sheep's hooves
   * so it never covers any sheep or pushes any overhead topic pill upward!
   */
  function computeMachinePlaquePosition(island, campSheep) {
    const cx = Number(island?.centerX ?? 960);
    const cy = Number(island?.centerY ?? 720);
    const ry = Number(island?.ry ?? 76);
    let maxSheepY = cy + ry * 0.55;
    if (Array.isArray(campSheep) && campSheep.length) {
      for (const s of campSheep) {
        if (Number.isFinite(s.y) && s.y > maxSheepY) maxSheepY = s.y;
      }
    }
    const y = clamp(Math.max(cy + ry + 26, maxSheepY + 34), 520, 995);
    return { x: Math.round(cx), y: Math.round(y) };
  }
  const TOPIC_SLOTS = Object.freeze([
    { id: "center-front", signX: 1035, signY: 735, grazeX: 1155, grazeY: 780, rx: 175, ry: 82 },
    { id: "mid-right-slope", signX: 1190, signY: 582, grazeX: 1320, grazeY: 602, rx: 145, ry: 55 },
    { id: "lower-left-grass", signX: 590, signY: 832, grazeX: 720, grazeY: 866, rx: 165, ry: 72 },
    { id: "right-meadow", signX: 1395, signY: 702, grazeX: 1485, grazeY: 772, rx: 155, ry: 78 },
    { id: "lower-center", signX: 985, signY: 886, grazeX: 1145, grazeY: 912, rx: 175, ry: 56 },
    { id: "mid-left-knoll", signX: 540, signY: 588, grazeX: 625, grazeY: 572, rx: 110, ry: 44 },
    { id: "upper-valley", signX: 915, signY: 522, grazeX: 1010, grazeY: 514, rx: 115, ry: 42 },
    { id: "far-right-front", signX: 1435, signY: 868, grazeX: 1540, grazeY: 886, rx: 120, ry: 52 },
    { id: "roadside-south", signX: 410, signY: 888, grazeX: 505, grazeY: 908, rx: 110, ry: 50 },
    { id: "hill-west", signX: 795, signY: 506, grazeX: 870, grazeY: 494, rx: 95, ry: 38 },
  ]);

  // Free pasture (__free__, unclassified sheep) sits organically in the open foreground meadow (well clear of mailbox)
  const FREE_PASTURE_SLOT = Object.freeze({
    id: "free-meadow",
    signX: 835,
    signY: 858,
    grazeX: 915,
    grazeY: 895,
    rx: 150,
    ry: 62,
  });

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function hashStr(str) {
    let h = 2166136261;
    const s = String(str || "");
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  /**
   * Continuous one-point perspective depth scaling:
   * Linear with (y - PERSPECTIVE_HORIZON_Y) so scale grows smoothly from far hill (~0.50x) -> mid-ground (~0.70-0.81x) -> foreground (~1.00-1.12x).
   */
  function depthScale(y) {
    const raw = (Number(y) - PERSPECTIVE_HORIZON_Y) / (PERSPECTIVE_REF_Y - PERSPECTIVE_HORIZON_Y);
    return Number(clamp(raw, DEPTH_SCALE_MIN, DEPTH_SCALE_MAX).toFixed(4));
  }

  /**
   * Check whether a world point (wx, wy) is inside the walkable open meadow (outside building colliders).
   */
  function isWalkable(wx, wy, radius) {
    const r = Number(radius || 0);
    if (
      wx - r < WALKABLE_BOUNDS.minX ||
      wx + r > WALKABLE_BOUNDS.maxX ||
      wy - r < WALKABLE_BOUNDS.minY ||
      wy + r > WALKABLE_BOUNDS.maxY
    ) {
      return false;
    }
    for (const c of COLLIDERS) {
      if (c.kind === "circle") {
        if (Math.hypot(wx - c.x, wy - c.y) < c.r + r) return false;
      } else {
        if (wx + r > c.x && wx - r < c.x + c.w && wy + r > c.y && wy - r < c.y + c.h) return false;
      }
    }
    return true;
  }

  /**
   * Push a world coordinate gently out of any solid obstacle and into walkable bounds.
   * Clean extension point shared by sheep repulsion, Collie movement, and future farmer avatar.
   */
  function resolveCollision(wx, wy, radius) {
    const r = Number(radius || 18);
    let x = clamp(wx, WALKABLE_BOUNDS.minX + r, WALKABLE_BOUNDS.maxX - r);
    let y = clamp(wy, WALKABLE_BOUNDS.minY + r, WALKABLE_BOUNDS.maxY - r);

    for (let pass = 0; pass < 2; pass++) {
      for (const c of COLLIDERS) {
        if (c.kind === "circle") {
          const dx = x - c.x;
          const dy = y - c.y;
          const d = Math.hypot(dx, dy);
          const minD = c.r + r;
          if (d < minD) {
            const nx = d > 0.01 ? dx / d : 1;
            const ny = d > 0.01 ? dy / d : 0;
            x = c.x + nx * minD;
            y = c.y + ny * minD;
          }
        } else {
          const left = c.x - r;
          const right = c.x + c.w + r;
          const top = c.y - r;
          const bottom = c.y + c.h + r;
          if (x > left && x < right && y > top && y < bottom) {
            const dl = Math.abs(x - left);
            const dr = Math.abs(right - x);
            const dt = Math.abs(y - top);
            const db = Math.abs(bottom - y);
            const m = Math.min(dl, dr, dt, db);
            if (m === db) y = bottom;
            else if (m === dt) y = top;
            else if (m === dl) x = left;
            else x = right;
          }
        }
      }
      x = clamp(x, WALKABLE_BOUNDS.minX + r, WALKABLE_BOUNDS.maxX - r);
      y = clamp(y, WALKABLE_BOUNDS.minY + r, WALKABLE_BOUNDS.maxY - r);
    }
    return { x, y };
  }

  function statePriority(ag) {
    if (!ag) return 0;
    if (ag.state === "attention") return 40;
    if (ag.state === "working") return 30;
    if (ag.state === "scheduled") return 20;
    return 10;
  }

  /**
   * High-capacity anti-crowding flock clustering:
   * - Single group > 6 active sheep (unless expandedKey matches) -> keep top 6 + flockExtra on lead sheep
   * - Total visible sheep across meadow > 24 -> proportionally fold non-expanded groups while preserving attention sheep
   */
  function clusterFlocks(groups, expandedKey, maxPerTopic, maxTotal) {
    const perLimit = maxPerTopic || MAX_SHEEP_PER_TOPIC;
    const totalLimit = maxTotal || MAX_TOTAL_VISIBLE_SHEEP;

    // Sort agents inside each group by priority (attention > working > scheduled > idle), then deterministic name
    const prepared = groups.map((g) => {
      const sorted = [...(g.agents || [])].sort((a, b) => {
        const dp = statePriority(b) - statePriority(a);
        if (dp !== 0) return dp;
        return String(a.name || "").localeCompare(String(b.name || ""));
      });
      const isExpanded = Boolean(expandedKey && g.key === expandedKey);
      const cap = isExpanded ? sorted.length : Math.min(sorted.length, perLimit);
      return {
        ...g,
        isExpanded,
        sorted,
        cap,
      };
    });

    // Global anti-crowding pass when total visible exceeds MAX_TOTAL_VISIBLE_SHEEP (24)
    let totalVis = prepared.reduce((acc, g) => acc + g.cap, 0);
    if (totalVis > totalLimit) {
      // Iteratively trim largest non-expanded groups down (never hiding attention sheep or reducing below 1)
      let safety = 200;
      while (totalVis > totalLimit && safety-- > 0) {
        let pick = null;
        for (const g of prepared) {
          if (g.isExpanded) continue;
          const attnCnt = g.sorted.filter((a) => a.state === "attention").length;
          const floor = Math.max(1, Math.min(g.sorted.length, attnCnt + 1));
          if (g.cap > floor && (!pick || g.cap > pick.cap)) {
            pick = g;
          }
        }
        if (!pick) {
          // If even floors exceed totalLimit, allow trimming non-expanded groups down to 1 lead sheep
          for (const g of prepared) {
            if (!g.isExpanded && g.cap > 1 && (!pick || g.cap > pick.cap)) pick = g;
          }
        }
        if (!pick) break;
        pick.cap -= 1;
        totalVis -= 1;
      }
    }

    return prepared.map((g) => {
      const visible = g.sorted.slice(0, g.cap);
      const collapsedCount = Math.max(0, g.sorted.length - visible.length);
      return {
        ...g,
        visibleAgents: visible,
        collapsedCount,
        totalAgents: g.sorted.length,
      };
    });
  }

  /**
   * Soft repulsion relaxation: keeps sheep naturally spaced across the meadow with zero pileups.
   */
  function relaxSheepPositions(nodes, iterations, signposts) {
    const iters = iterations || 12;
    const count = nodes.length;
    if (count === 0) return nodes;
    const posts = Array.isArray(signposts) ? signposts : [];

    for (let step = 0; step < iters; step++) {
      // Pairwise soft repulsion
      for (let i = 0; i < count; i++) {
        for (let j = i + 1; j < count; j++) {
          const a = nodes[i];
          const b = nodes[j];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const avgScale = (a.scale + b.scale) * 0.5;
          // Generous elliptical separation: >= 120px horizontal & >= 64px vertical even at far perspective scale
          const minDx = Math.max(132, 198 * avgScale);
          const minDy = Math.max(70, 104 * avgScale);
          const nx = dx / minDx;
          const ny = dy / minDy;
          const dist = Math.hypot(nx, ny);
          if (dist < 1.0) {
            if (a.locked && b.locked) continue;
            const angle = dist > 0.001 ? Math.atan2(ny, nx) : ((i * 2.39996 + j) % (Math.PI * 2));
            const push = (1.0 - dist) * 0.46;
            const px = Math.cos(angle) * push * minDx;
            const py = Math.sin(angle) * push * minDy;
            if (a.locked) {
              b.x += px;
              b.y += py;
            } else if (b.locked) {
              a.x -= px;
              a.y -= py;
            } else {
              a.x -= px * 0.5;
              a.y -= py * 0.5;
              b.x += px * 0.5;
              b.y += py * 0.5;
            }
          }
        }
      }

      // Softly steer sheep clear of wooden signpost poles so labels & posts stay crisp
      for (let i = 0; i < count; i++) {
        const n = nodes[i];
        if (n.locked) continue;
        for (let p = 0; p < posts.length; p++) {
          const sp = posts[p];
          const dx = n.x - sp.x;
          const dy = n.y - sp.y;
          const minDx = 82 * n.scale;
          const minDy = 46 * n.scale;
          const dist = Math.hypot(dx / minDx, dy / minDy);
          if (dist < 1.0) {
            const ang = dist > 0.001 ? Math.atan2(dy / minDy, dx / minDx) : 0.4;
            n.x += Math.cos(ang) * (1.0 - dist) * minDx * 0.55;
            n.y += Math.sin(ang) * (1.0 - dist) * minDy * 0.55;
          }
        }
        // Gentle elastic pull toward each sheep's topic grazing center + obstacle/bounds resolution
        n.x += (n.homeX - n.x) * 0.06;
        n.y += (n.homeY - n.y) * 0.08;
        if (n.depthBand) {
          n.y = clamp(n.y, n.depthBand[0], n.depthBand[1]);
        }
        const resolved = resolveCollision(n.x, n.y, 36 * n.scale);
        n.x = resolved.x;
        n.y = resolved.y;
        n.scale = depthScale(n.y);
      }
    }

    for (const n of nodes) {
      if (!n.locked) {
        n.x = Math.round(n.x * 10) / 10;
        n.y = Math.round(n.y * 10) / 10;
      }
      n.scale = depthScale(n.y);
    }
    return nodes;
  }

  function createStickySpots() {
    return { idle: new Map(), scheduled: new Map() };
  }

  const defaultStickySpots = createStickySpots();

  function pickBestStickySpot(state, occupiedList, keyHash) {
    const pool = state === "scheduled" ? WINDMILL_NAP_SLOTS : IDLE_GRAZE_SLOTS;
    // Build candidate list: all primary slots + full walkable meadow grid for high-density overflow (zero obstacle-edge pileups!)
    const candidates = pool.map((s) => ({ x: s.x, y: s.y, rx: s.rx, ry: s.ry }));
    if (occupiedList.length >= pool.length) {
      if (state === "scheduled") {
        for (let gx = 780; gx <= 1500; gx += 120) {
          for (let gy = 472; gy <= 548; gy += 36) {
            if (isWalkable(gx, gy, 32)) candidates.push({ x: gx, y: gy, rx: 22, ry: 12 });
          }
        }
      } else {
        for (let gx = 340; gx <= 1530; gx += 118) {
          for (let gy = 590; gy <= 770; gy += 45) {
            if (isWalkable(gx, gy, 36)) candidates.push({ x: gx, y: gy, rx: 28, ry: 14 });
          }
        }
      }
    }

    let best = candidates[0];
    let bestScore = -1;
    const startIdx = Math.abs(keyHash) % candidates.length;
    for (let step = 0; step < candidates.length; step++) {
      const cand = candidates[(startIdx + step) % candidates.length];
      let minDist = Infinity;
      for (const occ of occupiedList) {
        const d = Math.hypot((cand.x - occ.x) / 138, (cand.y - occ.y) / 68);
        if (d < minDist) minDist = d;
      }
      if (minDist > bestScore) {
        bestScore = minDist;
        best = cand;
      }
    }
    const safe = resolveCollision(best.x, best.y, 34);
    return { x: Math.round(safe.x * 10) / 10, y: Math.round(safe.y * 10) / 10, rx: best.rx, ry: best.ry };
  }

  function slotForIndex(idx) {
    if (idx < TOPIC_SLOTS.length) return TOPIC_SLOTS[idx];
    // Deterministic organic overflow slot in the wide central/lower meadow
    const extra = idx - TOPIC_SLOTS.length;
    const angle = extra * 2.39996;
    const gx = clamp(1060 + Math.cos(angle) * (240 + extra * 26), 440, 1540);
    const gy = clamp(745 + Math.sin(angle) * (120 + extra * 14), 520, 920);
    const c = resolveCollision(gx, gy, 48);
    return {
      id: `extra-${extra}`,
      signX: clamp(c.x - 68, 300, 1560),
      signY: clamp(c.y - 24, 480, 920),
      grazeX: c.x,
      grazeY: c.y,
      rx: 120,
      ry: 58,
    };
  }

  function pickTopicSlot(state, counters) {
    if (state === "scheduled") {
      const idx = counters.sched++;
      if (idx < WINDMILL_NAP_SLOTS.length) return WINDMILL_NAP_SLOTS[idx];
      // Overflow scheduled sheep stay clustered in the far hillside meadow
      const extra = idx - WINDMILL_NAP_SLOTS.length;
      const ang = extra * 2.1 + 0.5;
      const c = resolveCollision(1240 + Math.cos(ang) * (175 + extra * 26), 545 + Math.sin(ang) * (42 + extra * 10), 38);
      return { id: `wm-extra-${extra}`, x: c.x, y: clamp(c.y, 490, 610), rx: 22, ry: 12 };
    }
    if (state === "attention") {
      const idx = counters.attn++;
      if (idx < ATTENTION_SLOTS.length) return ATTENTION_SLOTS[idx];
      const extra = idx - ATTENTION_SLOTS.length;
      const c = resolveCollision(960 + ((extra % 2 === 0 ? 1 : -1) * (150 + extra * 48)), 855 + (extra % 2) * 48, 38);
      return { id: `attn-extra-${extra}`, x: c.x, y: clamp(c.y, 820, 930), rx: 30, ry: 16 };
    }
    if (state === "idle") {
      const idx = counters.idle++;
      if (idx < IDLE_GRAZE_SLOTS.length) return IDLE_GRAZE_SLOTS[idx];
      // Overflow idle sheep stay in the mid-ground left/right grazing band
      const extra = idx - IDLE_GRAZE_SLOTS.length;
      const side = extra % 2 === 0 ? 1 : -1;
      const c = resolveCollision(960 + side * (220 + (extra * 45) % 360), 705 + (extra % 3) * 28, 38);
      return { id: `idle-extra-${extra}`, x: c.x, y: clamp(c.y, 665, 785), rx: 30, ry: 16 };
    }
    const idx = counters.roam++;
    if (idx < MEADOW_ROAM_SLOTS.length) return MEADOW_ROAM_SLOTS[idx];
    const extra = idx - MEADOW_ROAM_SLOTS.length;
    const c = resolveCollision(960 + ((extra % 2 === 0 ? 1 : -1) * (130 + (extra * 65) % 420)), 848 + (extra % 2) * 52, 38);
    return { id: `roam-extra-${extra}`, x: c.x, y: clamp(c.y, 820, 930), rx: 80, ry: 28 };
  }

  /**
   * Clamp & collision-resolve a user-dragged topic sheep drop point into valid meadow grass bounds
   * with continuous perspective depthScale adaptation (never allows placing in sky/HUD or inside landmarks).
   */
  function clampTopicDropPosition(wx, wy, opts) {
    const bounds = (opts && opts.bounds) || SHEEP_DROP_BOUNDS;
    const rawX = Number(wx);
    const rawY = Number(wy);
    const cx = clamp(Number.isFinite(rawX) ? rawX : 960, bounds.minX, bounds.maxX);
    const cy = clamp(Number.isFinite(rawY) ? rawY : 740, bounds.minY, bounds.maxY);
    const safe = resolveCollision(cx, cy, 36);
    const x = Math.round(clamp(safe.x, bounds.minX, bounds.maxX) * 10) / 10;
    const y = Math.round(clamp(safe.y, bounds.minY, bounds.maxY) * 10) / 10;
    return { x, y, scale: depthScale(y) };
  }

  /**
   * Generous hit-box for dragging a sheep into the right-side wooden 羊圈 shed.
   */
  function isPointInBarnDropZone(wx, wy, barnRect) {
    const b = barnRect || LANDMARKS.barn;
    if (!b) return false;
    const pad = 52;
    return wx >= b.x - pad && wx <= b.x + b.w + pad && wy >= b.y - pad && wy <= b.y + b.h + pad;
  }

  /**
   * Compute full 1920x1080 Topic-first open-meadow world layout:
   * - 1 Sheep = 1 Active Topic (zero wooden signposts on the grass!)
   * - Scheduled topics nap near the hillside windmill
   * - Attention topics stand prominently near the central road & mailbox
   * - Working & recent active topics roam naturally across the sunlit meadow
   */
  function computeLayout(model, viewMode, opts) {
    const mode = viewMode === "machine" ? "machine" : "topic";

    // Roadside mailbox aggregates all pending cards across the pasture
    const attentionCards = model?.attentionCards || [];
    const reviewCards = model?.reviewCards || [];
    const mailbox = {
      ...LANDMARKS.mailbox,
      attentionCount: attentionCards.length,
      reviewCount: reviewCards.length,
      cards: [...attentionCards, ...reviewCards],
      penKey: attentionCards[0]?.topic || reviewCards[0]?.topic || "",
    };

    const collieHome = { x: PATROL_WAYPOINTS[0].x, y: PATROL_WAYPOINTS[0].y };

    if (!model) {
      return {
        mode,
        width: WORLD_W,
        height: WORLD_H,
        silo: LANDMARKS.silo,
        trough: LANDMARKS.trough,
        windmill: LANDMARKS.windmill,
        barn: LANDMARKS.barn,
        mailbox,
        collieHome,
        patrolWaypoints: PATROL_WAYPOINTS,
        signposts: [],
        pens: [],
        islands: [],
        sheepNodes: [],
        walkableBounds: WALKABLE_BOUNDS,
        colliders: COLLIDERS,
      };
    }

    const signposts = []; // Topic-first: topics ARE the sheep; zero grass signposts!
    const pens = [];
    const islands = [];
    const sheepNodes = [];

    const meadowTopics = Array.isArray(model.meadowTopics)
      ? model.meadowTopics
      : (Array.isArray(model.pens) ? model.pens : []);

    if (mode === "topic") {
      const counters = { sched: 0, attn: 0, idle: 0, roam: 0 };
      const sticky = (opts && opts.stickySpots) ? opts.stickySpots : defaultStickySpots;

      // 1. Prune sticky spots for topics that left idle/scheduled (e.g., started working or moved to 羊圈)
      const activeIdleKeys = new Set();
      const activeSchedKeys = new Set();
      for (const topic of meadowTopics) {
        const st = topic.state || (topic.attentionTotal > 0 ? "attention" : topic.workingCount > 0 ? "working" : topic.hasWaitingTimer ? "scheduled" : "idle");
        if (st === "idle") activeIdleKeys.add(topic.key);
        else if (st === "scheduled") activeSchedKeys.add(topic.key);
      }
      for (const k of sticky.idle.keys()) {
        if (!activeIdleKeys.has(k)) sticky.idle.delete(k);
      }
      for (const k of sticky.scheduled.keys()) {
        if (!activeSchedKeys.has(k)) sticky.scheduled.delete(k);
      }

      // 2. Assign sticky spots first for existing locked topics, then pick farthest empty slot for newly arrived idle/scheduled topics
      const customPositions = (opts && opts.customPositions) || (model && model.customSheepPositions) || null;
      const occupiedIdle = Array.from(sticky.idle.values());
      const occupiedSched = Array.from(sticky.scheduled.values());

      // Seed occupied lists with user custom-placed sheep so newly auto-placed sheep avoid landing directly on top of them
      if (customPositions && typeof customPositions === "object") {
        for (const topic of meadowTopics) {
          const cp = customPositions[topic.key];
          if (!cp || !Number.isFinite(Number(cp.x)) || !Number.isFinite(Number(cp.y))) continue;
          const st = topic.state || (topic.attentionTotal > 0 ? "attention" : topic.workingCount > 0 ? "working" : topic.hasWaitingTimer ? "scheduled" : "idle");
          const clamped = clampTopicDropPosition(cp.x, cp.y);
          if (st === "scheduled") occupiedSched.push({ x: clamped.x, y: clamped.y });
          else if (st === "idle") occupiedIdle.push({ x: clamped.x, y: clamped.y });
        }
      }

      for (const topic of meadowTopics) {
        const st = topic.state || (topic.attentionTotal > 0 ? "attention" : topic.workingCount > 0 ? "working" : topic.hasWaitingTimer ? "scheduled" : "idle");
        const h = hashStr(topic.key || topic.title);
        let safe;
        let roamRx = 28;
        let roamRy = 14;
        let locked = false;
        let customPlaced = false;

        const rawCustom = customPositions && typeof customPositions === "object" ? customPositions[topic.key] : null;
        if (rawCustom && Number.isFinite(Number(rawCustom.x)) && Number.isFinite(Number(rawCustom.y))) {
          const placed = clampTopicDropPosition(rawCustom.x, rawCustom.y);
          safe = { x: placed.x, y: placed.y };
          roamRx = st === "working" ? 54 : 0;
          roamRy = st === "working" ? 22 : 0;
          locked = true;
          customPlaced = true;
        } else if (st === "idle" || st === "scheduled") {
          const map = st === "scheduled" ? sticky.scheduled : sticky.idle;
          const occ = st === "scheduled" ? occupiedSched : occupiedIdle;
          let spot = map.get(topic.key);
          if (!spot) {
            spot = pickBestStickySpot(st, occ, h);
            map.set(topic.key, spot);
            occ.push(spot);
          }
          safe = { x: spot.x, y: spot.y };
          roamRx = spot.rx;
          roamRy = spot.ry;
          locked = true;
        } else {
          const slot = pickTopicSlot(st, counters);
          const jitterX = (((h % 31) - 15) * 1.4);
          const jitterY = ((((h >> 5) % 21) - 10) * 1.1);
          safe = resolveCollision(slot.x + jitterX, slot.y + jitterY, 38);
          roamRx = slot.rx;
          roamRy = slot.ry;
        }

        const sc = depthScale(safe.y);
        const facing = st === "attention" ? (safe.x >= collieHome.x ? -1 : 1) : ((h & 1) === 0 ? 1 : -1);
        const dir = facing >= 0 ? "SE" : "SW";
        const focusRect = {
          x: Math.max(120, safe.x - 180),
          y: Math.max(380, safe.y - 135),
          w: 360,
          h: 270,
        };
        const depthBand = customPlaced
          ? null
          : (st === "scheduled"
            ? [465, 548]
            : (st === "idle" ? [584, 712] : [795, 935]));
        sheepNodes.push({
          kind: "topic",
          key: topic.key,
          title: topic.title,
          topic,
          state: st,
          depthBand,
          locked,
          customPlaced,
          activeAgentCount: Number(topic.activeAgentCount ?? (topic.agents ? topic.agents.length : 0)),
          timerCount: Number(topic.timerCount || 0),
          groupKey: topic.key,
          penKey: topic.key,
          machineId: topic.agents?.[0]?.machine || "",
          x: safe.x,
          y: safe.y,
          homeX: safe.x,
          homeY: safe.y,
          roamRx,
          roamRy,
          scale: sc,
          facing,
          dir,
          phase: ((h % 628) / 100),
          flockExtra: 0,
          focusRect,
        });
        pens.push({
          pen: topic,
          x: focusRect.x,
          y: focusRect.y,
          w: focusRect.w,
          h: focusRect.h,
          signpost: null,
          overflow: 0,
        });
      }
    } else {
      // Machine distribution view: group topic sheep by primary machine cleanly without signposts
      const machines = model.machines || [];
      const byMachine = new Map();
      for (const m of machines) byMachine.set(m.id, []);
      for (const topic of meadowTopics) {
        const mid = topic.agents?.[0]?.machine && byMachine.has(topic.agents[0].machine) ? topic.agents[0].machine : "";
        if (!byMachine.has(mid)) byMachine.set(mid, []);
        byMachine.get(mid).push(topic);
      }
      machines.forEach((m, mIdx) => {
        const slot = machineSlotForIndex(mIdx);
        const list = byMachine.get(m.id) || [];
        const focusRect = {
          x: Math.max(120, slot.grazeX - slot.rx - 70),
          y: Math.max(380, slot.grazeY - slot.ry - 60),
          w: slot.rx * 2 + 140,
          h: slot.ry * 2 + 120,
        };
        islands.push({
          machine: m,
          topics: list,
          agents: (model.liveAgents || []).filter((a) => a.machine === m.id),
          x: focusRect.x,
          y: focusRect.y,
          w: focusRect.w,
          h: focusRect.h,
          centerX: slot.grazeX,
          centerY: slot.grazeY,
          rx: slot.rx,
          ry: slot.ry,
          overflow: 0,
        });
        list.forEach((topic, idx) => {
          const h = hashStr(topic.key || topic.title);
          const angle = idx * 2.39996 + 0.45;
          const ring = list.length <= 1 ? 0 : Math.sqrt((idx + 0.5) / list.length);
          const safe = resolveCollision(
            slot.grazeX + Math.cos(angle) * slot.rx * ring * 0.92,
            slot.grazeY + Math.sin(angle) * slot.ry * ring * 0.92,
            38
          );
          const st = topic.state || "idle";
          const facing = (h & 1) === 0 ? 1 : -1;
          sheepNodes.push({
            kind: "topic",
            key: topic.key,
            title: topic.title,
            topic,
            state: st,
            activeAgentCount: Number(topic.activeAgentCount ?? (topic.agents ? topic.agents.length : 0)),
            timerCount: Number(topic.timerCount || 0),
            groupKey: `m:${m.id}`,
            penKey: topic.key,
            machineId: m.id,
            x: safe.x,
            y: safe.y,
            homeX: safe.x,
            homeY: safe.y,
            roamRx: st === "scheduled" ? 24 : 68,
            roamRy: st === "scheduled" ? 14 : 32,
            scale: depthScale(safe.y),
            facing,
            dir: facing >= 0 ? "SE" : "SW",
            phase: ((h % 628) / 100),
            flockExtra: 0,
            focusRect: { x: safe.x - 160, y: safe.y - 120, w: 320, h: 240 },
          });
        });
      });
    }

    relaxSheepPositions(sheepNodes, 24, []);
    // Anchor roaming home centers to the relaxed conflict-free positions
    for (const n of sheepNodes) {
      n.homeX = n.x;
      n.homeY = n.y;
    }

    const peerNodes = computePeerNodes(model.peers, {
      sheepNodes,
      islands,
      mailbox,
      hostCoat: opts && opts.hostCoat ? opts.hostCoat : "border-collie",
    });

    return {
      mode,
      width: WORLD_W,
      height: WORLD_H,
      silo: LANDMARKS.silo,
      trough: LANDMARKS.trough,
      windmill: LANDMARKS.windmill,
      barn: LANDMARKS.barn,
      mailbox,
      collieHome,
      patrolWaypoints: PATROL_WAYPOINTS,
      signposts,
      pens,
      islands,
      sheepNodes,
      peerNodes,
      walkableBounds: WALKABLE_BOUNDS,
      colliders: COLLIDERS,
    };
  }

  /**
   * O(N) in-place layout metadata sync when topology/positions haven't changed (terrainDirty === false).
   * Avoids running 24 iterations of O(N^2) relaxSheepPositions on every SSE tick!
   */
  function syncLayoutData(prevLayout, model) {
    if (!prevLayout || !model) return null;
    const meadowTopics = Array.isArray(model.meadowTopics)
      ? model.meadowTopics
      : (Array.isArray(model.pens) ? model.pens : []);
    if (prevLayout.sheepNodes.length !== meadowTopics.length) return null;

    const topicByKey = new Map();
    for (const tp of meadowTopics) topicByKey.set(tp.key, tp);
    for (const sn of prevLayout.sheepNodes) {
      const tp = topicByKey.get(sn.key);
      if (!tp || tp.state !== sn.state) return null;
      sn.topic = tp;
      sn.title = tp.title;
      sn.activeAgentCount = Number(tp.activeAgentCount ?? (tp.agents ? tp.agents.length : 0));
      sn.timerCount = Number(tp.timerCount || 0);
    }

    const attentionCards = model.attentionCards || [];
    const reviewCards = model.reviewCards || [];
    prevLayout.mailbox.attentionCount = attentionCards.length;
    prevLayout.mailbox.reviewCount = reviewCards.length;
    prevLayout.mailbox.cards = [...attentionCards, ...reviewCards];
    prevLayout.mailbox.penKey = attentionCards[0]?.topic || reviewCards[0]?.topic || "";

    if (prevLayout.mode === "machine" && Array.isArray(prevLayout.islands)) {
      const machById = new Map((model.machines || []).map((m) => [m.id, m]));
      for (const isl of prevLayout.islands) {
        const nm = machById.get(isl.machine.id);
        if (nm) isl.machine = nm;
        isl.topics = meadowTopics.filter((tp) => {
          const mid = tp.agents?.[0]?.machine && machById.has(tp.agents[0].machine) ? tp.agents[0].machine : "";
          return mid === isl.machine.id;
        });
        isl.agents = (model.liveAgents || []).filter((a) => a.machine === isl.machine.id);
      }
    }

    const nextPeers = Array.isArray(model.peers) ? model.peers : [];
    const prevPeerNodes = Array.isArray(prevLayout.peerNodes) ? prevLayout.peerNodes : [];
    if (prevPeerNodes.length !== nextPeers.length) return null;
    const peerById = new Map(nextPeers.map((p) => [p.id, p]));
    for (const pn of prevPeerNodes) {
      const np = peerById.get(pn.id);
      if (!np || Boolean(np.online) !== Boolean(pn.online)) return null;
      pn.peer = np;
      pn.name = np.name;
    }
    return prevLayout;
  }

  const api = Object.freeze({
    WORLD_W,
    WORLD_H,
    MAX_SHEEP_PER_TOPIC,
    MAX_TOTAL_VISIBLE_SHEEP,
    LANDMARKS,
    WALKABLE_BOUNDS,
    SHEEP_DROP_BOUNDS,
    COLLIDERS,
    PATROL_WAYPOINTS,
    WINDMILL_NAP_SLOTS,
    IDLE_GRAZE_SLOTS,
    ATTENTION_SLOTS,
    MEADOW_ROAM_SLOTS,
    PEER_VISITOR_SLOTS,
    PEER_OFFLINE_SLOTS,
    PEER_COAT_ORDER,
    pickPeerCoat,
    computePeerNodes,
    depthScale,
    isWalkable,
    resolveCollision,
    clampTopicDropPosition,
    isPointInBarnDropZone,
    clusterFlocks,
    relaxSheepPositions,
    computeMachinePlaquePosition,
    createStickySpots,
    computeLayout,
    syncLayoutData,
  });

  global.ColliePastureLayout = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);

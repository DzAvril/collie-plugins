/* Open 2.5D Meadow Spatial Layout: exact landmark coords, walkable/collision zones,
   Y-depth perspective scaling, anti-crowding flock clustering (>6/topic or >24 total), and soft repulsion. */
(function (global) {
  "use strict";

  const WORLD_SCALE = 1.45;
  const WORLD_W = 2784; // 1920 * 1.45 (exact 16:9, ~2.10x world area)
  const WORLD_H = 1566; // 1080 * 1.45

  const MAX_SHEEP_PER_TOPIC = 6;
  const MAX_TOTAL_VISIBLE_SHEEP = 24;

  // Continuous one-point perspective linear scale anchored to backdrop horizon geometry:
  // scale(y) = clamp((y - PERSPECTIVE_HORIZON_Y) / (PERSPECTIVE_REF_Y - PERSPECTIVE_HORIZON_Y), 0.50, 1.15)
  // Scaled proportionally with WORLD_SCALE=1.45 so depthScale preserves identical perspective ratio across the 2x map.
  const PERSPECTIVE_HORIZON_Y = 203;
  const PERSPECTIVE_REF_Y = 1211;
  const DEPTH_SCALE_MIN = 0.50;
  const DEPTH_SCALE_MAX = 1.15;

  /**
   * Exact pixel coordinates measured against 16:9 day & night backdrops, scaled to 2784x1566 world space.
   */
  const LANDMARKS = Object.freeze({
    silo: {
      x: 403, y: 316, w: 644, h: 447,
      badgeX: 732, badgeY: 322,
    },
    trough: {
      x: 307, y: 731, w: 371, h: 212,
      badgeX: 487, badgeY: 670,
    },
    windmill: {
      x: 1833, y: 252, w: 255, h: 371,
      hubX: 1931, hubY: 331,
      bladeSize: 328,
      badgeX: 1960, badgeY: 635,
    },
    barn: {
      x: 2326, y: 644, w: 447, h: 339,
      roofSignX: 2555, roofSignY: 684,
      haySpots: [
        { x: 2511, y: 896, scale: 0.72 },
        { x: 2627, y: 908, scale: 0.74 },
      ],
    },
    // Roadside mailbox planted naturally at the sunny dirt-road fork
    mailbox: {
      footX: 1102, footY: 922,
      x: 1038, y: 731, w: 133, h: 200,
    },
  });

  /**
   * Resolve active world-space landmarks (2784x1566) with optional skin.json `scene.landmarks` overrides
   * (specified in 1920x1080 design coordinates, matching `windmillHub` / `moon` / `lanterns`).
   * Supported keys: `barn` (-> silo), `bowl` (-> trough), `pen` (-> barn archive gate/shed + haySpots), `mailbox`.
   * When omitted or empty, returns built-in `LANDMARKS` untouched.
   */
  function resolveLandmarks(sceneLandmarks) {
    if (!sceneLandmarks || typeof sceneLandmarks !== "object") return LANDMARKS;
    const hasAny = Boolean(sceneLandmarks.barn || sceneLandmarks.bowl || sceneLandmarks.pen || sceneLandmarks.mailbox);
    if (!hasAny) return LANDMARKS;

    const num = (v) => {
      if (v === null || v === undefined || v === "") return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const sc = (v) => Math.round(v * WORLD_SCALE * 10) / 10;

    let silo = LANDMARKS.silo;
    if (sceneLandmarks.barn && typeof sceneLandmarks.barn === "object") {
      const b = sceneLandmarks.barn;
      const x = num(b.x) !== null ? sc(num(b.x)) : silo.x;
      const y = num(b.y) !== null ? sc(num(b.y)) : silo.y;
      const w = num(b.w) !== null ? sc(num(b.w)) : silo.w;
      const h = num(b.h) !== null ? sc(num(b.h)) : silo.h;
      const badgeX = num(b.badgeX) !== null
        ? sc(num(b.badgeX))
        : (num(b.x) !== null || num(b.w) !== null ? Math.round((x + w * 0.51) * 10) / 10 : silo.badgeX);
      const badgeY = num(b.badgeY) !== null
        ? sc(num(b.badgeY))
        : (num(b.y) !== null ? Math.round((y + 6) * 10) / 10 : silo.badgeY);
      silo = { x, y, w, h, badgeX, badgeY };
    }

    let trough = LANDMARKS.trough;
    if (sceneLandmarks.bowl && typeof sceneLandmarks.bowl === "object") {
      const b = sceneLandmarks.bowl;
      const x = num(b.x) !== null ? sc(num(b.x)) : trough.x;
      const y = num(b.y) !== null ? sc(num(b.y)) : trough.y;
      const w = num(b.w) !== null ? sc(num(b.w)) : trough.w;
      const h = num(b.h) !== null ? sc(num(b.h)) : trough.h;
      const badgeX = num(b.badgeX) !== null
        ? sc(num(b.badgeX))
        : (num(b.x) !== null || num(b.w) !== null ? Math.round((x + w * 0.485) * 10) / 10 : trough.badgeX);
      const badgeY = num(b.badgeY) !== null
        ? sc(num(b.badgeY))
        : (num(b.y) !== null ? Math.round(Math.max(24, y - 60) * 10) / 10 : trough.badgeY);
      trough = { x, y, w, h, badgeX, badgeY };
    }

    let barn = LANDMARKS.barn;
    if (sceneLandmarks.pen && typeof sceneLandmarks.pen === "object") {
      const p = sceneLandmarks.pen;
      const x = num(p.x) !== null ? sc(num(p.x)) : barn.x;
      const y = num(p.y) !== null ? sc(num(p.y)) : barn.y;
      const w = num(p.w) !== null ? sc(num(p.w)) : barn.w;
      const h = num(p.h) !== null ? sc(num(p.h)) : barn.h;
      const rawSignX = num(p.signX) ?? num(p.roofSignX) ?? num(p.badgeX);
      const rawSignY = num(p.signY) ?? num(p.roofSignY) ?? num(p.badgeY);
      const roofSignX = rawSignX !== null ? sc(rawSignX) : Math.round((x + w * 0.512) * 10) / 10;
      const roofSignY = rawSignY !== null ? sc(rawSignY) : Math.round((y + h * 0.118) * 10) / 10;

      const rawSpots = Array.isArray(p.haySpots) ? p.haySpots : (Array.isArray(p.restSpots) ? p.restSpots : null);
      let haySpots;
      if (rawSpots && rawSpots.length > 0) {
        haySpots = rawSpots
          .map((sp) => {
            if (!sp || typeof sp !== "object") return null;
            const sx = num(sp.x);
            const sy = num(sp.y);
            if (sx === null || sy === null) return null;
            const wx = sc(sx);
            const wy = sc(sy);
            const spScale = num(sp.scale) !== null
              ? Number(clamp(num(sp.scale), 0.35, 1.4).toFixed(3))
              : Number(clamp(depthScale(wy), 0.50, 0.90).toFixed(3));
            return { x: wx, y: wy, scale: spScale };
          })
          .filter(Boolean);
        if (haySpots.length === 1) {
          haySpots.push({
            x: Math.round((haySpots[0].x + 96) * 10) / 10,
            y: Math.round((haySpots[0].y + 10) * 10) / 10,
            scale: haySpots[0].scale,
          });
        }
      }
      if (!haySpots || haySpots.length === 0) {
        const s0y = Math.round((y + h * 0.743) * 10) / 10;
        const s1y = Math.round((y + h * 0.779) * 10) / 10;
        haySpots = [
          { x: Math.round((x + w * 0.414) * 10) / 10, y: s0y, scale: Number(clamp(depthScale(s0y), 0.52, 0.88).toFixed(3)) },
          { x: Math.round((x + w * 0.673) * 10) / 10, y: s1y, scale: Number(clamp(depthScale(s1y), 0.52, 0.88).toFixed(3)) },
        ];
      }
      barn = { x, y, w, h, roofSignX, roofSignY, haySpots };
    }

    let mailbox = LANDMARKS.mailbox;
    if (sceneLandmarks.mailbox && typeof sceneLandmarks.mailbox === "object") {
      const m = sceneLandmarks.mailbox;
      const w = num(m.w) !== null ? sc(num(m.w)) : mailbox.w;
      const h = num(m.h) !== null ? sc(num(m.h)) : mailbox.h;
      const fxRaw = num(m.footX);
      const fyRaw = num(m.footY);
      const xRaw = num(m.x);
      const yRaw = num(m.y);
      const footX = fxRaw !== null ? sc(fxRaw) : (xRaw !== null ? Math.round((sc(xRaw) + w * 0.48) * 10) / 10 : mailbox.footX);
      const footY = fyRaw !== null ? sc(fyRaw) : (yRaw !== null ? Math.round((sc(yRaw) + h * 0.955) * 10) / 10 : mailbox.footY);
      const x = xRaw !== null ? sc(xRaw) : Math.round((footX - w * 0.48) * 10) / 10;
      const y = yRaw !== null ? sc(yRaw) : Math.round((footY - h * 0.955) * 10) / 10;
      mailbox = { footX, footY, x, y, w, h };
    }

    return {
      silo,
      trough,
      windmill: LANDMARKS.windmill,
      barn,
      mailbox,
    };
  }

  /**
   * Universal flat walkable ground safe polygon (2784x1566 world coords, clockwise, convex & star-shaped).
   * Covers the full lower-middle 65% wide flat ground across all 4 wide-ground maps:
   * - Horizontal: full width x ∈ [100, 2684]
   * - Vertical: from distant-landmark base y = 610 down to foreground y = 1500
   * - Top-left / top-right corners gently beveled only to clear upper sky & distant corner silhouettes.
   */
  const WALKABLE_GROUND_POLYGON = Object.freeze([
    Object.freeze({ x: 260,  y: 610 }),  // (0.093, 0.390) upper-left wide plaza below horizon/sky
    Object.freeze({ x: 2524, y: 610 }),  // (0.907, 0.390) upper-right wide plaza below horizon/sky
    Object.freeze({ x: 2684, y: 740 }),  // (0.964, 0.473) far-right upper flat ground (gentle corner bevel)
    Object.freeze({ x: 2684, y: 1500 }), // (0.964, 0.958) far-right foreground flat ground
    Object.freeze({ x: 100,  y: 1500 }), // (0.036, 0.958) far-left foreground flat ground
    Object.freeze({ x: 100,  y: 740 }),  // (0.036, 0.473) far-left upper flat ground (gentle corner bevel)
  ]);
  const WALKABLE_GROUND_CENTER = Object.freeze({ x: 1392, y: 1080 });

  /**
   * Axis-aligned bounding envelope of WALKABLE_GROUND_POLYGON.
   * Fine-grained containment is always enforced against WALKABLE_GROUND_POLYGON + COLLIDERS.
   */
  const WALKABLE_BOUNDS = Object.freeze({
    minX: 100,
    maxX: 2684,
    minY: 610,
    maxY: 1500,
  });

  /**
   * Safe grass bounds for user-dragged topic sheep placement (full lower-middle wide flat ground).
   */
  const SHEEP_DROP_BOUNDS = Object.freeze({
    minX: 112,
    maxX: 2672,
    minY: 618,
    maxY: 1492,
  });

  /**
   * Active foreground obstacle colliders shared across all wide-ground maps.
   * Only the dynamically rendered roadside mailbox post blocks ground placement;
   * old narrow-map static foliage/building boxes were removed so all 4 wide maps stay open edge-to-edge.
   */
  const COLLIDERS = Object.freeze([
    { id: "mailbox-post", kind: "circle", x: 1102, y: 914, r: 128 },
  ]);

  /**
   * Scenic patrol waypoints for Border Collie spanning the full wide flat ground.
   */
  const PATROL_WAYPOINTS = Object.freeze([
    { x: 1360, y: 1088 }, // Sunny central courtyard road fork (home)
    { x: 840,  y: 1210 }, // Mid-left open meadow
    { x: 460,  y: 1310 }, // Far-left sunlit ground
    { x: 1280, y: 1340 }, // Foreground central meadow
    { x: 1920, y: 1210 }, // Mid-right open meadow
    { x: 2340, y: 1140 }, // Far-right sunlit clearing
    { x: 1560, y: 780 },  // Upper-middle plaza lookout
  ]);

  /**
   * 3-Tier Depth-Layered Spatial Zones (2784x1566 wide flat ground, strictly inside WALKABLE_GROUND_POLYGON):
   *  - Upper Plaza (y ~ 680..850): WINDMILL_NAP_SLOTS — scheduled/timer napping sheep
   *  - Mid-Ground Full-Width Meadow (y ~ 920..1240): IDLE_GRAZE_SLOTS — completed/idle grazing sheep (30 spacious slots across full width)
   *  - Foreground Wide Meadow (y ~ 1300..1455): ATTENTION_SLOTS & MEADOW_ROAM_SLOTS — working & attention sheep
   */
  const WINDMILL_NAP_SLOTS = Object.freeze([
    { id: "wm-1",  x: 560,  y: 700, rx: 32, ry: 14 },
    { id: "wm-2",  x: 860,  y: 690, rx: 32, ry: 14 },
    { id: "wm-3",  x: 1160, y: 685, rx: 32, ry: 14 },
    { id: "wm-4",  x: 1460, y: 685, rx: 32, ry: 14 },
    { id: "wm-5",  x: 1760, y: 690, rx: 32, ry: 14 },
    { id: "wm-6",  x: 2060, y: 700, rx: 32, ry: 14 },
    { id: "wm-7",  x: 2340, y: 720, rx: 30, ry: 14 },
    { id: "wm-8",  x: 710,  y: 790, rx: 32, ry: 14 },
    { id: "wm-9",  x: 1380, y: 785, rx: 32, ry: 14 },
    { id: "wm-10", x: 1680, y: 790, rx: 32, ry: 14 },
    { id: "wm-11", x: 1980, y: 795, rx: 32, ry: 14 },
    { id: "wm-12", x: 2280, y: 805, rx: 30, ry: 14 },
  ]);

  // 30 spacious, brick-staggered mid-ground slots ordered FRONT-to-BACK (largest Y first -> smallest Y last)
  // so higher-activity idle topics sit closer to the foreground and lower-activity idle topics sit farther back,
  // while horizontally alternating across full LEFT, CENTER, and RIGHT wide flat ground (avoiding mailbox at 1102,914).
  const IDLE_GRAZE_SLOTS = Object.freeze([
    // Row 1 — Front-Mid (y ~ 1236..1254, highest idle activity)
    { id: "idle-1",  x: 1540, y: 1248, rx: 36, ry: 16 },
    { id: "idle-2",  x: 1020, y: 1244, rx: 36, ry: 16 },
    { id: "idle-3",  x: 1920, y: 1246, rx: 36, ry: 16 },
    { id: "idle-4",  x: 640,  y: 1242, rx: 36, ry: 16 },
    { id: "idle-5",  x: 2280, y: 1244, rx: 36, ry: 16 },
    { id: "idle-6",  x: 300,  y: 1240, rx: 34, ry: 16 },
    { id: "idle-7",  x: 2540, y: 1238, rx: 32, ry: 15 },
    { id: "idle-8",  x: 1280, y: 1236, rx: 36, ry: 16 },
    // Row 2 — Center-Mid (y ~ 1138..1158, medium-high idle activity)
    { id: "idle-9",  x: 1390, y: 1154, rx: 36, ry: 16 },
    { id: "idle-10", x: 1760, y: 1152, rx: 36, ry: 16 },
    { id: "idle-11", x: 860,  y: 1150, rx: 36, ry: 16 },
    { id: "idle-12", x: 2120, y: 1148, rx: 36, ry: 16 },
    { id: "idle-13", x: 500,  y: 1146, rx: 36, ry: 16 },
    { id: "idle-14", x: 2460, y: 1144, rx: 34, ry: 16 },
    { id: "idle-15", x: 230,  y: 1142, rx: 34, ry: 16 },
    { id: "idle-16", x: 1140, y: 1140, rx: 36, ry: 16 },
    // Row 3 — Upper-Mid (y ~ 1034..1054, medium-low idle activity)
    { id: "idle-17", x: 1620, y: 1052, rx: 36, ry: 16 },
    { id: "idle-18", x: 740,  y: 1050, rx: 36, ry: 16 },
    { id: "idle-19", x: 1980, y: 1048, rx: 36, ry: 16 },
    { id: "idle-20", x: 400,  y: 1046, rx: 36, ry: 16 },
    { id: "idle-21", x: 2320, y: 1044, rx: 36, ry: 16 },
    { id: "idle-22", x: 1340, y: 1042, rx: 36, ry: 16 },
    { id: "idle-23", x: 2550, y: 1038, rx: 32, ry: 15 },
    { id: "idle-24", x: 920,  y: 1036, rx: 36, ry: 16 },
    // Row 4 — Back-Mid (y ~ 920..944, lowest idle activity; clears mailbox at 1102,914)
    { id: "idle-25", x: 1520, y: 940,  rx: 36, ry: 16 },
    { id: "idle-26", x: 780,  y: 938,  rx: 36, ry: 16 },
    { id: "idle-27", x: 1860, y: 936,  rx: 36, ry: 16 },
    { id: "idle-28", x: 480,  y: 934,  rx: 36, ry: 16 },
    { id: "idle-29", x: 2200, y: 930,  rx: 36, ry: 16 },
    { id: "idle-30", x: 2480, y: 924,  rx: 34, ry: 16 },
  ]);

  // Foreground slots ordered FRONT-to-BACK (most urgent/active closest to foreground y ~ 1430..1448)
  const ATTENTION_SLOTS = Object.freeze([
    { id: "attn-1", x: 1392, y: 1444, rx: 38, ry: 16 },
    { id: "attn-2", x: 1080, y: 1438, rx: 38, ry: 16 },
    { id: "attn-3", x: 1705, y: 1440, rx: 38, ry: 16 },
    { id: "attn-4", x: 780,  y: 1432, rx: 36, ry: 16 },
    { id: "attn-5", x: 2010, y: 1434, rx: 36, ry: 16 },
    { id: "attn-6", x: 1235, y: 1354, rx: 36, ry: 16 },
    { id: "attn-7", x: 1550, y: 1356, rx: 36, ry: 16 },
    { id: "attn-8", x: 1865, y: 1352, rx: 36, ry: 16 },
  ]);

  const MEADOW_ROAM_SLOTS = Object.freeze([
    { id: "roam-1",  x: 1420, y: 1434, rx: 170, ry: 32 },
    { id: "roam-2",  x: 980,  y: 1428, rx: 165, ry: 32 },
    { id: "roam-3",  x: 1860, y: 1430, rx: 165, ry: 32 },
    { id: "roam-4",  x: 560,  y: 1422, rx: 155, ry: 32 },
    { id: "roam-5",  x: 2260, y: 1424, rx: 155, ry: 32 },
    { id: "roam-6",  x: 1200, y: 1352, rx: 170, ry: 34 },
    { id: "roam-7",  x: 1640, y: 1354, rx: 170, ry: 34 },
    { id: "roam-8",  x: 780,  y: 1348, rx: 160, ry: 34 },
    { id: "roam-9",  x: 2060, y: 1350, rx: 160, ry: 34 },
    { id: "roam-10", x: 320,  y: 1362, rx: 140, ry: 36 },
    { id: "roam-11", x: 2480, y: 1360, rx: 140, ry: 36 },
  ]);

  const MACHINE_CAMP_SLOTS = Object.freeze([
    { id: "camp-hub",      grazeX: 1392, grazeY: 1160, rx: 310, ry: 120 },
    { id: "camp-remote-1", grazeX: 560,  grazeY: 1260, rx: 280, ry: 110 },
    { id: "camp-remote-2", grazeX: 2220, grazeY: 1220, rx: 280, ry: 110 },
    { id: "camp-remote-3", grazeX: 1392, grazeY: 790,  rx: 260, ry: 78 },
  ]);

  // Dedicated sunlit foreground-left Visitor Meadow for online peer dogs (strictly inside safe ground polygon).
  // Horizontally staggered from PEER_OFFLINE_SLOTS so unread bubbles above online peers never cover offline peers.
  const PEER_VISITOR_SLOTS = Object.freeze([
    { id: "peer-1", x: 320, y: 1288, rx: 32, ry: 14 },
    { id: "peer-2", x: 465, y: 1365, rx: 30, ry: 14 },
    { id: "peer-3", x: 560, y: 1275, rx: 28, ry: 14 },
    { id: "peer-4", x: 350, y: 1435, rx: 26, ry: 12 },
    { id: "peer-5", x: 240, y: 1385, rx: 26, ry: 12 },
    { id: "peer-6", x: 515, y: 1440, rx: 26, ry: 12 },
  ]);

  // Low-key quiet rest strip for offline/paused paired peers (strictly inside safe ground polygon & horizontally staggered from online slots).
  const PEER_OFFLINE_SLOTS = Object.freeze([
    { id: "peer-off-1", x: 530, y: 1215, rx: 8, ry: 4 },
    { id: "peer-off-2", x: 380, y: 1210, rx: 8, ry: 4 },
    { id: "peer-off-3", x: 235, y: 1220, rx: 8, ry: 4 },
    { id: "peer-off-4", x: 645, y: 1240, rx: 8, ry: 4 },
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
            x: 638 + (extra % 4) * 76,
            y: 1272 + Math.floor(extra / 4) * 52,
            rx: 22,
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
            x: 626 + (extra % 3) * 62,
            y: 1255 + Math.floor(extra / 3) * 44,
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
        // Mailbox clearance (>= 165px)
        const mbx = mailbox.footX ?? LANDMARKS.mailbox.footX;
        const mby = mailbox.footY ?? LANDMARKS.mailbox.footY;
        const mdx = px - mbx;
        const mdy = py - mby;
        const mdist = Math.hypot(mdx, mdy) || 1;
        if (mdist < 165) {
          px += (mdx / mdist) * (165 - mdist + 4);
          py += (mdy / mdist) * (165 - mdist + 4);
          moved = true;
        }
        // Machine camp ellipse clearance
        for (const isl of islands) {
          const rx = (isl.rx || 180) + 54;
          const ry = (isl.ry || 80) + 40;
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
        // Sheep clearance (>= 115px)
        for (const sn of sheepNodes) {
          const dx = px - sn.x;
          const dy = py - sn.y;
          const dist = Math.hypot(dx, dy) || 1;
          if (dist < 115) {
            const push = (115 - dist) + 4;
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
          clamp(px, WALKABLE_BOUNDS.minX + 26, 980),
          clamp(py, 1140, WALKABLE_BOUNDS.maxY - 14),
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
    const cx = Number(island?.centerX ?? 1440);
    const cy = Number(island?.centerY ?? 1185);
    const ry = Number(island?.ry ?? 96);
    let maxSheepY = cy + ry * 0.55;
    if (Array.isArray(campSheep) && campSheep.length) {
      for (const s of campSheep) {
        if (Number.isFinite(s.y) && s.y > maxSheepY) maxSheepY = s.y;
      }
    }
    const y = clamp(Math.max(cy + ry + 30, maxSheepY + 42), 680, 1520);
    return { x: Math.round(cx), y: Math.round(y) };
  }
  const TOPIC_SLOTS = Object.freeze([
    { id: "center-front",     signX: 1360, signY: 1140, grazeX: 1475, grazeY: 1180, rx: 260, ry: 110 },
    { id: "mid-right-slope",  signX: 1860, signY: 1060, grazeX: 2020, grazeY: 1090, rx: 230, ry: 90 },
    { id: "lower-left-grass", signX: 620,  signY: 1260, grazeX: 780,  grazeY: 1295, rx: 250, ry: 95 },
    { id: "right-meadow",     signX: 2220, signY: 1165, grazeX: 2360, grazeY: 1215, rx: 210, ry: 95 },
    { id: "lower-center",     signX: 1340, signY: 1350, grazeX: 1510, grazeY: 1385, rx: 250, ry: 72 },
    { id: "mid-left-knoll",   signX: 460,  signY: 980,  grazeX: 590,  grazeY: 1015, rx: 220, ry: 85 },
    { id: "upper-valley",     signX: 1350, signY: 720,  grazeX: 1470, grazeY: 750,  rx: 230, ry: 75 },
    { id: "far-right-front",  signX: 2180, signY: 1345, grazeX: 2320, grazeY: 1380, rx: 210, ry: 72 },
    { id: "roadside-south",   signX: 280,  signY: 1340, grazeX: 410,  grazeY: 1375, rx: 185, ry: 72 },
    { id: "hill-west",        signX: 820,  signY: 740,  grazeX: 940,  grazeY: 770,  rx: 210, ry: 70 },
  ]);

  // Free pasture (__free__, unclassified sheep) sits organically in the open foreground meadow (well clear of mailbox)
  const FREE_PASTURE_SLOT = Object.freeze({
    id: "free-meadow",
    signX: 1210,
    signY: 1280,
    grazeX: 1325,
    grazeY: 1320,
    rx: 195,
    ry: 72,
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

  function closestPointOnSegment(px, py, ax, ay, bx, by) {
    const abx = bx - ax;
    const aby = by - ay;
    const lenSq = abx * abx + aby * aby;
    if (lenSq <= 1e-6) return { x: ax, y: ay, distSq: (px - ax) * (px - ax) + (py - ay) * (py - ay) };
    const t = clamp(((px - ax) * abx + (py - ay) * aby) / lenSq, 0, 1);
    const cx = ax + abx * t;
    const cy = ay + aby * t;
    const dx = px - cx;
    const dy = py - cy;
    return { x: cx, y: cy, distSq: dx * dx + dy * dy };
  }

  /**
   * Ray-casting test against WALKABLE_GROUND_POLYGON (optionally requiring inward clearance `margin`).
   */
  function isPointInGroundPolygon(wx, wy, margin, poly) {
    const pts = Array.isArray(poly) && poly.length >= 3 ? poly : WALKABLE_GROUND_POLYGON;
    const x = Number(wx);
    const y = Number(wy);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const xi = pts[i].x, yi = pts[i].y;
      const xj = pts[j].x, yj = pts[j].y;
      const intersect = ((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / ((yj - yi) || 1e-9) + xi);
      if (intersect) inside = !inside;
    }
    if (!inside) return false;
    const m = Math.max(0, Number(margin || 0));
    if (m <= 0) return true;
    const mSq = m * m;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const cp = closestPointOnSegment(x, y, pts[j].x, pts[j].y, pts[i].x, pts[i].y);
      if (cp.distSq < mSq) return false;
    }
    return true;
  }

  /**
   * Project any world coordinate cleanly into WALKABLE_GROUND_POLYGON with inward clearance `margin`.
   * Because WALKABLE_GROUND_POLYGON is star-shaped around WALKABLE_GROUND_CENTER, inward pull toward
   * the interior center is strictly guaranteed to land inside the safe flat ground!
   */
  function clampToGroundPolygon(wx, wy, margin) {
    const inset = clamp(Number(margin || 0), 0, 42);
    let x = Number.isFinite(Number(wx)) ? Number(wx) : WALKABLE_GROUND_CENTER.x;
    let y = Number.isFinite(Number(wy)) ? Number(wy) : WALKABLE_GROUND_CENTER.y;

    if (isPointInGroundPolygon(x, y, inset)) {
      return { x, y };
    }

    // Find closest boundary point on the polygon
    let best = null;
    for (let i = 0, j = WALKABLE_GROUND_POLYGON.length - 1; i < WALKABLE_GROUND_POLYGON.length; j = i++) {
      const a = WALKABLE_GROUND_POLYGON[j];
      const b = WALKABLE_GROUND_POLYGON[i];
      const cp = closestPointOnSegment(x, y, a.x, a.y, b.x, b.y);
      if (!best || cp.distSq < best.distSq) best = cp;
    }

    if (!isPointInGroundPolygon(x, y, 0)) {
      // Outside: snap to nearest boundary point, then pull cleanly inside toward interior center
      const cx = WALKABLE_GROUND_CENTER.x;
      const cy = WALKABLE_GROUND_CENTER.y;
      const dx = cx - best.x;
      const dy = cy - best.y;
      const d = Math.hypot(dx, dy) || 1;
      // Compute a step toward center guaranteed to satisfy the inward margin (idempotent on re-clamp!)
      let step = Math.min(d * 0.5, inset + 4);
      x = best.x + (dx / d) * step;
      y = best.y + (dy / d) * step;
      for (let k = 0; k < 6 && !isPointInGroundPolygon(x, y, inset); k++) {
        step = Math.min(d, step + Math.max(4, inset * 0.5));
        x = best.x + (dx / d) * step;
        y = best.y + (dy / d) * step;
      }
    } else if (inset > 0 && best) {
      // Inside but within margin of an edge: nudge cleanly inward until margin is satisfied
      const cx = WALKABLE_GROUND_CENTER.x;
      const cy = WALKABLE_GROUND_CENTER.y;
      const dx = x - best.x;
      const dy = y - best.y;
      const d = Math.hypot(dx, dy);
      if (d > 0.5) {
        const push = inset - d + 0.5;
        const candX = x + (dx / d) * push;
        const candY = y + (dy / d) * push;
        if (isPointInGroundPolygon(candX, candY, inset)) {
          x = candX;
          y = candY;
        } else {
          const cdx = cx - x;
          const cdy = cy - y;
          const cd = Math.hypot(cdx, cdy) || 1;
          for (let s = 4; s <= Math.min(cd, inset * 3); s += 4) {
            const tx = x + (cdx / cd) * s;
            const ty = y + (cdy / cd) * s;
            if (isPointInGroundPolygon(tx, ty, inset)) {
              x = tx;
              y = ty;
              break;
            }
          }
        }
      }
    }

    // Star-shaped safety guard: binary-step toward interior center if sharp corner still fell outside
    if (!isPointInGroundPolygon(x, y, 0)) {
      const cx = WALKABLE_GROUND_CENTER.x;
      const cy = WALKABLE_GROUND_CENTER.y;
      for (let t = 0.08; t <= 1.0; t += 0.08) {
        const tx = x + (cx - x) * t;
        const ty = y + (cy - y) * t;
        if (isPointInGroundPolygon(tx, ty, 0)) {
          x = tx;
          y = ty;
          break;
        }
      }
    }
    return { x, y };
  }

  /**
   * Check whether a world point (wx, wy) is inside the flat walkable ground polygon and clear of solid colliders.
   */
  function isWalkable(wx, wy, radius) {
    const r = Number(radius || 0);
    if (
      wx < WALKABLE_BOUNDS.minX ||
      wx > WALKABLE_BOUNDS.maxX ||
      wy < WALKABLE_BOUNDS.minY ||
      wy > WALKABLE_BOUNDS.maxY
    ) {
      return false;
    }
    const edgeInset = Math.min(r * 0.45, 18);
    if (!isPointInGroundPolygon(wx, wy, edgeInset)) {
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
   * Push a world coordinate gently out of any solid obstacle and strictly inside WALKABLE_GROUND_POLYGON.
   * Clean extension point shared by sheep repulsion, Collie movement, drag-drop, and whistle rally.
   */
  function resolveCollision(wx, wy, radius) {
    const r = Number(radius || 18);
    const polyInset = Math.min(r * 0.45, 18);
    let pt = clampToGroundPolygon(wx, wy, polyInset);
    let x = pt.x;
    let y = pt.y;

    for (let pass = 0; pass < 3; pass++) {
      for (const c of COLLIDERS) {
        if (c.kind === "circle") {
          const dx = x - c.x;
          const dy = y - c.y;
          const d = Math.hypot(dx, dy);
          const minD = c.r + r;
          if (d < minD) {
            // Try radial push first; if it would exit the safe ground polygon, escape cleanly toward polygon center!
            const nx = d > 0.01 ? dx / d : 0.72;
            const ny = d > 0.01 ? dy / d : 0.69;
            const candX = c.x + nx * (minD + 0.8);
            const candY = c.y + ny * (minD + 0.8);
            if (isPointInGroundPolygon(candX, candY, polyInset)) {
              x = candX;
              y = candY;
            } else {
              const cdx = WALKABLE_GROUND_CENTER.x - c.x;
              const cdy = WALKABLE_GROUND_CENTER.y - c.y;
              const cd = Math.hypot(cdx, cdy) || 1;
              x = c.x + (cdx / cd) * (minD + 1.0);
              y = c.y + (cdy / cd) * (minD + 1.0);
            }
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
            if (m === db) y = bottom + 0.5;
            else if (m === dt) y = top - 0.5;
            else if (m === dl) x = left - 0.5;
            else x = right + 0.5;
          }
        }
      }
      pt = clampToGroundPolygon(x, y, polyInset);
      x = pt.x;
      y = pt.y;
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

    const densityScale = count > 24 ? Math.max(0.80, Math.sqrt(24 / count)) : 1.0;
    const homePullX = count > 24 ? 0.05 : 0.08;
    const homePullY = count > 24 ? 0.05 : 0.09;

    for (let step = 0; step < iters; step++) {
      // Pairwise soft repulsion
      for (let i = 0; i < count; i++) {
        for (let j = i + 1; j < count; j++) {
          const a = nodes[i];
          const b = nodes[j];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const avgScale = (a.scale + b.scale) * 0.5;
          // Generous elliptical separation for 2x world, smoothly adapting for 25..40+ topics
          const minDx = Math.max(158, Math.round(Math.max(188, 236 * avgScale) * densityScale));
          const minDy = Math.max(82, Math.round(Math.max(92, 114 * avgScale) * densityScale));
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
        // Gentle elastic pull toward each sheep's home center + obstacle/bounds resolution
        n.x += (n.homeX - n.x) * homePullX;
        n.y += (n.homeY - n.y) * homePullY;
        if (n.depthBand) {
          n.y = clamp(n.y, n.depthBand[0], n.depthBand[1]);
        }
        const resolved = resolveCollision(n.x, n.y, Math.max(24, 36 * n.scale));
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

  const ACTIVITY_HOUR_MS = 60 * 60 * 1000;
  const ACTIVITY_DAY_MS = 24 * ACTIVITY_HOUR_MS;
  const ACTIVITY_DEPTH_BANDS = Object.freeze({
    scheduled: Object.freeze([645, 820]),
    idle: Object.freeze([890, 1275]),
    foreground: Object.freeze([1305, 1465]),
  });

  // Organic 2.5D front-to-back depth scatter parameters:
  // More recent / higher-activity topics sit closer to the foreground (larger Y, larger perspective scale);
  // older topics recede continuously toward the back (smaller Y), and scheduled/timer topics rest in the far back.
  // X is distributed via a golden-ratio low-discrepancy sequence + per-topic-ID jitter to break rigid rows/columns.
  const ORGANIC_DEPTH_CONFIG = Object.freeze({
    frontY: 1438,
    backY: 678,
    nonSchedBackWithSchedY: 865,
    scheduledFrontY: 808,
    scheduledBackY: 662,
    maxStepY: 135,
    schedMaxStepY: 72,
    goldenRatioConj: (Math.sqrt(5) - 1) / 2, // ~0.61803398875
    xBaseOffset: 0.5,
    xSchedOffset: 0.81,
    xEdgePad: 96,
    xJitterPx: 92,
    yJitterMaxPx: 28,
    yJitterMinPx: 12,
  });

  /**
   * Compute an organic, deterministic 2.5D depth position for a topic by its front-to-back rank.
   * - Y maps continuously from foreground (larger Y = newer/hotter) to background (smaller Y = older/scheduled),
   *   plus per-topic-ID deterministic vertical undulation so topics never line up on flat horizontal rows.
   * - X uses golden-ratio low-discrepancy dispersion across the polygon's walkable width at that depth
   *   plus per-topic-ID jitter so topics never align into vertical columns.
   * - Automatically adapts depth & width span for 1..40+ topics and enforces polygon + collider clearance.
   */
  function computeOrganicDepthSlot(rankIdx, totalCount, topicKey, opts) {
    const o = opts || {};
    const cfg = o.config || ORGANIC_DEPTH_CONFIG;
    const isSched = Boolean(o.isScheduled);
    const hasSched = Boolean(o.hasScheduled);
    const idx = Math.max(0, Math.floor(Number(rankIdx) || 0));
    const count = Math.max(1, Math.floor(Number(totalCount) || 1));
    const key = String(topicKey || `topic-${idx}`);

    // Two independent deterministic pseudo-random offsets in [-1, 1] keyed by topic ID
    const uX = ((hashStr(`orgx:${key}`) % 10000) / 5000) - 1;
    const uY = ((hashStr(`orgy:${key}`) % 10000) / 5000) - 1;

    let rawY;
    let minBandY;
    let maxBandY;

    if (isSched) {
      minBandY = ACTIVITY_DEPTH_BANDS.scheduled[0] + 10;
      maxBandY = ACTIVITY_DEPTH_BANDS.scheduled[1] - 10;
      if (count === 1) {
        rawY = (cfg.scheduledFrontY + cfg.scheduledBackY) * 0.5 + uY * 18;
      } else {
        const maxSpan = cfg.scheduledFrontY - cfg.scheduledBackY;
        const span = Math.min(maxSpan, (count - 1) * cfg.schedMaxStepY);
        const midY = (cfg.scheduledFrontY + cfg.scheduledBackY) * 0.5;
        const yStart = midY + span * 0.5;
        const stepY = span / (count - 1);
        const t = idx / (count - 1);
        const yJitterAmp = clamp(stepY * 0.30, 10, 20);
        rawY = yStart - t * span + uY * yJitterAmp;
      }
      rawY = clamp(rawY, minBandY, maxBandY);
    } else {
      const yFront = cfg.frontY;
      const yBackLimit = hasSched ? cfg.nonSchedBackWithSchedY : cfg.backY;
      minBandY = yBackLimit;
      maxBandY = 1455;
      if (count === 1) {
        rawY = 1385 + uY * 18;
      } else {
        const maxSpan = yFront - yBackLimit;
        const span = Math.min(maxSpan, (count - 1) * cfg.maxStepY);
        const stepY = span / (count - 1);
        const t = idx / (count - 1);
        const yJitterAmp = clamp(stepY * 0.34, cfg.yJitterMinPx, cfg.yJitterMaxPx);
        rawY = yFront - t * span + uY * yJitterAmp;
      }
      rawY = clamp(rawY, minBandY, maxBandY);
    }

    // Respect top-corner bevel of WALKABLE_GROUND_POLYGON (y in [610, 740])
    const bevelT = clamp((740 - rawY) / (740 - 610), 0, 1);
    const polyLeft = 100 + bevelT * (260 - 100) + cfg.xEdgePad;
    const polyRight = 2684 - bevelT * (2684 - 2524) - cfg.xEdgePad;
    const centerX = (polyLeft + polyRight) * 0.5;
    const maxHalfW = (polyRight - polyLeft) * 0.5;

    // Smoothly widen horizontal scatter as topic count grows so 1..5 topics stay comfortably framed
    const widthFactor = count <= 1 ? 0.14 : Math.min(1, 0.36 + (count - 1) * 0.14);
    const halfW = maxHalfW * widthFactor;
    const baseOffset = isSched ? cfg.xSchedOffset : cfg.xBaseOffset;
    const uSeq = (baseOffset + idx * cfg.goldenRatioConj) % 1;
    const normX = uSeq * 2 - 1;
    const xJitter = uX * cfg.xJitterPx * Math.max(0.45, widthFactor);
    const rawX = clamp(centerX + normX * halfW + xJitter, polyLeft, polyRight);

    const safe = resolveCollision(rawX, rawY, 36);
    const finalY = isSched
      ? clamp(safe.y, ACTIVITY_DEPTH_BANDS.scheduled[0], ACTIVITY_DEPTH_BANDS.scheduled[1])
      : clamp(safe.y, hasSched ? cfg.nonSchedBackWithSchedY - 20 : ACTIVITY_DEPTH_BANDS.scheduled[0], 1465);

    return {
      x: Math.round(safe.x * 10) / 10,
      y: Math.round(finalY * 10) / 10,
    };
  }

  // Central foreground comfort zone for Zen focus mode:
  // Centered around 1:1 comfort camera focus (x=1392) so 1..N Zen topics stay balanced & crisp
  // with organic front-to-back depth scatter, never scattering into the 2x wide-map left/right margins.
  const ZEN_COMFORT_ZONE = Object.freeze({
    centerX: 1392,
    centerY: 1205,
    minX: 740,
    maxX: 2044,
    minY: 960,
    maxY: 1425,
    cameraFocusX: 1392,
    cameraFocusY: 1185,
  });

  // Organic 2.5D front-to-back scatter parameters for Zen focus mode:
  // Mirrors normal mode's recency-to-depth mapping & golden-ratio X dispersion within ZEN_COMFORT_ZONE,
  // with per-topic-ID deterministic jitter and lightweight anti-overlap relaxation.
  const ZEN_ORGANIC_CONFIG = Object.freeze({
    frontY: 1404,
    backY: 984,
    maxStepY: 96,
    singleY: 1288,
    goldenRatioConj: (Math.sqrt(5) - 1) / 2, // ~0.61803398875
    xBaseOffset: 0.5,
    xEdgePad: 36,
    xJitterPx: 74,
    yJitterMinPx: 14,
    yJitterMaxPx: 26,
    relaxIterations: 22,
  });

  function clampZenPointSafe(wx, wy, radius) {
    const r = Math.max(22, Number(radius || 32));
    let x = clamp(Number(wx), ZEN_COMFORT_ZONE.minX, ZEN_COMFORT_ZONE.maxX);
    let y = clamp(Number(wy), ZEN_COMFORT_ZONE.minY, ZEN_COMFORT_ZONE.maxY);
    const resolved = resolveCollision(x, y, r);
    x = clamp(resolved.x, ZEN_COMFORT_ZONE.minX, ZEN_COMFORT_ZONE.maxX);
    y = clamp(resolved.y, ZEN_COMFORT_ZONE.minY, ZEN_COMFORT_ZONE.maxY);
    if (!isWalkable(x, y, 20)) {
      const dx = ZEN_COMFORT_ZONE.centerX - x;
      const dy = ZEN_COMFORT_ZONE.centerY - y;
      const d = Math.hypot(dx, dy) || 1;
      for (let step = 12; step <= d; step += 12) {
        const candX = clamp(x + (dx / d) * step, ZEN_COMFORT_ZONE.minX, ZEN_COMFORT_ZONE.maxX);
        const candY = clamp(y + (dy / d) * step, ZEN_COMFORT_ZONE.minY, ZEN_COMFORT_ZONE.maxY);
        if (isWalkable(candX, candY, 20)) {
          x = candX;
          y = candY;
          break;
        }
      }
    }
    return { x, y };
  }

  /**
   * Compute organic, deterministic front-to-back scattered slots for 1..N Zen topics inside ZEN_COMFORT_ZONE.
   * - Y maps continuously from foreground (newer/hotter = larger Y) to background (older = smaller Y),
   *   with per-topic-ID deterministic vertical undulation to break flat rows.
   * - X uses golden-ratio low-discrepancy dispersion + per-topic-ID jitter to break vertical columns.
   * - Lightweight anti-overlap relaxation keeps sheep & overhead name bubbles crisp and strictly within bounds.
   */
  function computeZenForegroundSlots(count, topicKeys, opts) {
    const n = Math.max(0, Math.floor(Number(count) || 0));
    if (n === 0) return [];
    const cfg = (opts && opts.config) || ZEN_ORGANIC_CONFIG;
    const keys = Array.isArray(topicKeys) ? topicKeys : null;

    const minX = ZEN_COMFORT_ZONE.minX + cfg.xEdgePad;
    const maxX = ZEN_COMFORT_ZONE.maxX - cfg.xEdgePad;
    const centerX = (minX + maxX) * 0.5;
    const maxHalfW = (maxX - minX) * 0.5;
    const widthFactor = n <= 1 ? 0.12 : Math.min(1, 0.34 + (n - 1) * 0.13);
    const halfW = maxHalfW * widthFactor;

    const maxSpanY = cfg.frontY - cfg.backY;
    const spanY = n <= 1 ? 0 : Math.min(maxSpanY, (n - 1) * cfg.maxStepY);
    const yStart = n <= 1
      ? cfg.singleY
      : Math.min(cfg.frontY, cfg.singleY + spanY * 0.5);
    const stepY = n <= 1 ? 0 : spanY / (n - 1);
    const yJitterAmp = n <= 1
      ? 18
      : clamp(stepY * 0.34, cfg.yJitterMinPx, cfg.yJitterMaxPx);

    const nodes = [];
    for (let idx = 0; idx < n; idx++) {
      const key = String((keys && keys[idx]) || `zen-slot-${idx}`);
      const uX = ((hashStr(`zenx:${key}`) % 10000) / 5000) - 1;
      const uY = ((hashStr(`zeny:${key}`) % 10000) / 5000) - 1;

      const t = n <= 1 ? 0 : idx / (n - 1);
      const rawY = clamp(
        yStart - t * spanY + uY * yJitterAmp,
        ZEN_COMFORT_ZONE.minY + 12,
        ZEN_COMFORT_ZONE.maxY - 12
      );
      const uSeq = (cfg.xBaseOffset + idx * cfg.goldenRatioConj) % 1;
      const normX = uSeq * 2 - 1;
      const xJitter = uX * cfg.xJitterPx * Math.max(0.45, widthFactor);
      const rawX = clamp(centerX + normX * halfW + xJitter, minX, maxX);
      const safe = clampZenPointSafe(rawX, rawY, 34);
      const sc = depthScale(safe.y);

      nodes.push({
        id: `zen-${idx}`,
        x: safe.x,
        y: safe.y,
        homeX: safe.x,
        homeY: safe.y,
        scale: sc,
        rx: 22,
        ry: 10,
      });
    }

    // Lightweight anti-overlap relaxation inside ZEN_COMFORT_ZONE while preserving front-to-back depth gradient
    if (nodes.length > 1) {
      const iters = Math.max(8, Number(cfg.relaxIterations || 22));
      const densityScale = n > 10 ? Math.max(0.76, Math.sqrt(10 / n)) : 1.0;
      const homePullX = n > 10 ? 0.05 : 0.07;
      const homePullY = n > 10 ? 0.08 : 0.11;

      for (let step = 0; step < iters; step++) {
        const isSettlePass = step >= iters - 2;
        for (let i = 0; i < nodes.length; i++) {
          for (let j = i + 1; j < nodes.length; j++) {
            const a = nodes[i];
            const b = nodes[j];
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const avgScale = (a.scale + b.scale) * 0.5;
            const minDx = Math.max(158, Math.round(Math.max(186, 228 * avgScale) * densityScale));
            const minDy = Math.max(96, Math.round(Math.max(108, 124 * avgScale) * densityScale));
            const nx = dx / minDx;
            const ny = dy / minDy;
            const dist = Math.hypot(nx, ny);
            if (dist < 1.0) {
              const angle = dist > 0.001 ? Math.atan2(ny, nx) : ((i * 2.39996 + j) % (Math.PI * 2));
              const push = (1.0 - dist) * 0.48;
              const px = Math.cos(angle) * push * minDx;
              const py = Math.sin(angle) * push * minDy;
              a.x -= px * 0.5;
              a.y -= py * 0.5;
              b.x += px * 0.5;
              b.y += py * 0.5;
            }
          }
        }
        for (let i = 0; i < nodes.length; i++) {
          const nd = nodes[i];
          if (!isSettlePass) {
            nd.x += (nd.homeX - nd.x) * homePullX;
            nd.y += (nd.homeY - nd.y) * homePullY;
          }
          const safe = clampZenPointSafe(nd.x, nd.y, Math.max(24, 34 * nd.scale));
          nd.x = safe.x;
          nd.y = safe.y;
          nd.scale = depthScale(nd.y);
        }
      }
    }

    return nodes.map((nd) => ({
      id: nd.id,
      x: Math.round(nd.x * 10) / 10,
      y: Math.round(nd.y * 10) / 10,
      rx: nd.rx,
      ry: nd.ry,
    }));
  }

  function resolveZenKeySet(model, opts) {
    const raw = (opts && opts.zenTopicKeys !== undefined)
      ? opts.zenTopicKeys
      : (model && model.zenTopicKeys);
    const out = new Set();
    if (raw instanceof Set) {
      for (const k of raw) {
        const clean = String(k || "").trim();
        if (clean) out.add(clean);
      }
    } else if (Array.isArray(raw)) {
      for (const k of raw) {
        const clean = String(k || "").trim();
        if (clean) out.add(clean);
      }
    }
    return out;
  }

  function resolveTopicState(topic) {
    if (!topic) return "idle";
    if (topic.isTimerOnly) return "scheduled";
    if (topic.state) return topic.state;
    if (Number(topic.attentionTotal || 0) > 0) return "attention";
    if (Number(topic.workingCount || 0) > 0 || topic.routerBusy) return "working";
    if (topic.hasWaitingTimer || Number(topic.scheduledAgentCount || 0) > 0) return "scheduled";
    return "idle";
  }

  function isScheduledTopic(topic) {
    if (!topic) return false;
    return Boolean(topic.isTimerOnly) || resolveTopicState(topic) === "scheduled";
  }

  function extractTopicActivityMeta(topic, nowMs) {
    const now = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Number(nowMs) : Date.now();
    let latestMs = Number(topic?.latestMsgMs || 0);
    if (!Number.isFinite(latestMs) || latestMs <= 0) {
      latestMs = topic?.latestAt ? (Date.parse(topic.latestAt) || 0) : 0;
    }
    const entries = Array.isArray(topic?.entries) ? topic.entries : [];
    let recentMsgCount = Number(topic?.recentMsgCount);
    if (!Number.isFinite(recentMsgCount) || recentMsgCount < 0) {
      recentMsgCount = 0;
      const cutoff24h = now - ACTIVITY_DAY_MS;
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        const t = e && e.at ? (Date.parse(e.at) || 0) : 0;
        if (t > latestMs) latestMs = t;
        if (t >= cutoff24h) recentMsgCount++;
      }
    }
    const totalMsgCount = Math.max(
      Number(topic?.entryCount || 0) || 0,
      entries.length,
      recentMsgCount
    );
    return { now, latestMs, recentMsgCount, totalMsgCount };
  }

  /**
   * Deterministic activity score for depth-layered topic sorting:
   * - Scheduled / timer topics always score in a dedicated lowest tier (< 0) so they sit in the backmost row.
   * - Non-scheduled topics:
   *   - attention (待拍板 / 待答): 3000+
   *   - working (正在执行 / routerBusy): 2000+
   *   - idle (近期活跃 / 静息): 0..950 based on recency decay + recent message frequency + unread/pinned/review signals
   */
  function computeTopicActivityScore(topic, nowMs) {
    if (!topic) return 0;
    const st = resolveTopicState(topic);
    const { now, latestMs, recentMsgCount, totalMsgCount } = extractTopicActivityMeta(topic, nowMs);

    if (st === "scheduled" || topic.isTimerOnly) {
      const nextRunMs = topic.waitingTimerNextRun ? (Date.parse(topic.waitingTimerNextRun) || 0) : 0;
      const soonBonus = nextRunMs > now
        ? Math.max(0, 100 / (1 + (nextRunMs - now) / ACTIVITY_HOUR_MS))
        : (nextRunMs > 0 ? 100 : 0);
      return Number((-1000 + soonBonus).toFixed(2));
    }

    let recencyScore = 0;
    if (latestMs > 0) {
      const ageMs = Math.max(0, now - latestMs);
      recencyScore = 500 / (1 + ageMs / (2 * ACTIVITY_HOUR_MS));
    }

    const freqScore = Math.min(220, recentMsgCount * 18 + Math.log1p(totalMsgCount) * 20);
    const unreadBonus = (topic.hasUnread || Number(topic.unreadCount || 0) > 0)
      ? 90 + Math.min(40, Number(topic.unreadCount || 0) * 10)
      : 0;
    const pinnedBonus = topic.pinned ? 80 : 0;
    const reviewBonus = Array.isArray(topic.reviewCards) && topic.reviewCards.length > 0 ? 30 : 0;
    const liveAgentBonus = Math.min(40, Number(topic.activeAgentCount ?? (topic.agents ? topic.agents.length : 0)) * 20);

    const subScore = Math.min(950, recencyScore + freqScore + unreadBonus + pinnedBonus + reviewBonus + liveAgentBonus);

    if (st === "attention") {
      const attnWeight = Math.min(400, Number(topic.attentionTotal || 1) * 80 + Number(topic.workingCount || 0) * 30);
      return Number((3000 + attnWeight + subScore * 0.5).toFixed(2));
    }
    if (st === "working") {
      const workWeight = Math.min(400, Number(topic.workingCount || 0) * 70 + (topic.routerBusy ? 50 : 0));
      return Number((2000 + workWeight + subScore * 0.5).toFixed(2));
    }
    return Number(subScore.toFixed(2));
  }

  /**
   * Deterministic comparator: higher-activity non-scheduled topics first, scheduled/timer topics always last.
   */
  function compareTopicsByActivity(a, b, nowMs) {
    const aSched = isScheduledTopic(a);
    const bSched = isScheduledTopic(b);
    if (aSched !== bSched) return aSched ? 1 : -1;
    const sa = computeTopicActivityScore(a, nowMs);
    const sb = computeTopicActivityScore(b, nowMs);
    if (sb !== sa) return sb - sa;
    const ma = extractTopicActivityMeta(a, nowMs);
    const mb = extractTopicActivityMeta(b, nowMs);
    if (mb.latestMs !== ma.latestMs) return mb.latestMs - ma.latestMs;
    if (mb.recentMsgCount !== ma.recentMsgCount) return mb.recentMsgCount - ma.recentMsgCount;
    return String(a?.key || a?.title || "").localeCompare(String(b?.key || b?.title || ""));
  }

  /**
   * Alternative deterministic comparator: strictly sort non-scheduled topics by latest message timestamp descending
   * (scheduled/timer topics remain in the back windmill row).
   */
  function compareTopicsByRecent(a, b, nowMs) {
    const aSched = isScheduledTopic(a);
    const bSched = isScheduledTopic(b);
    if (aSched !== bSched) return aSched ? 1 : -1;
    const ma = extractTopicActivityMeta(a, nowMs);
    const mb = extractTopicActivityMeta(b, nowMs);
    if (mb.latestMs !== ma.latestMs) return mb.latestMs - ma.latestMs;
    const sa = computeTopicActivityScore(a, nowMs);
    const sb = computeTopicActivityScore(b, nowMs);
    if (sb !== sa) return sb - sa;
    return String(a?.key || a?.title || "").localeCompare(String(b?.key || b?.title || ""));
  }

  function createStickySpots() {
    return { idle: new Map(), scheduled: new Map(), byZone: new Map() };
  }

  const defaultStickySpots = createStickySpots();

  function resolveZoneSticky(sticky, activeZoneId) {
    const base = sticky || defaultStickySpots;
    const z = String(activeZoneId || "all").trim().toLowerCase() || "all";
    if (z === "all") return base;
    if (!(base.byZone instanceof Map)) base.byZone = new Map();
    if (!base.byZone.has(z)) {
      base.byZone.set(z, { idle: new Map(), scheduled: new Map() });
    }
    return base.byZone.get(z);
  }

  function resetStickySpots(sticky) {
    const target = sticky || defaultStickySpots;
    if (target && target.idle && typeof target.idle.clear === "function") target.idle.clear();
    if (target && target.scheduled && typeof target.scheduled.clear === "function") target.scheduled.clear();
    if (target && target.byZone instanceof Map) target.byZone.clear();
    return target;
  }

  function resolveActiveZoneId(model, opts) {
    const raw = (opts && opts.activeZoneId !== undefined)
      ? opts.activeZoneId
      : (model && model.activeZoneId);
    const id = String(raw || "all").trim().toLowerCase();
    return id || "all";
  }

  function topicMatchesActiveZone(tp, activeZoneId) {
    if (!tp) return false;
    if (!activeZoneId || activeZoneId === "all") return true;
    if (activeZoneId === "today") return Boolean(tp.isToday);
    return tp.zoneId === activeZoneId;
  }

  function pickBestStickySpot(state, occupiedList, keyHash, targetY) {
    const pool = state === "scheduled" ? WINDMILL_NAP_SLOTS : IDLE_GRAZE_SLOTS;
    const candidates = pool.map((s, idx) => ({ x: s.x, y: s.y, rx: s.rx, ry: s.ry, order: idx }));
    if (occupiedList.length >= pool.length) {
      if (state === "scheduled") {
        for (let gy = 665; gy <= 810; gy += 62) {
          for (let gx = 340; gx <= 2440; gx += 180) {
            if (isWalkable(gx, gy, 32)) candidates.push({ x: gx, y: gy, rx: 30, ry: 14, order: candidates.length });
          }
        }
      } else {
        for (let gy = 1245; gy >= 915; gy -= 78) {
          for (let gx = 200; gx <= 2580; gx += 190) {
            if (isWalkable(gx, gy, 36)) candidates.push({ x: gx, y: gy, rx: 36, ry: 16, order: candidates.length });
          }
        }
      }
    }

    // Activity-guided selection for idle topics: pick non-overlapping slot closest to targetY (front-to-back)
    if (state === "idle" && Number.isFinite(Number(targetY))) {
      const wantY = clamp(Number(targetY), 920, 1254);
      let bestClear = null;
      let bestClearCost = Infinity;
      let bestFallback = candidates[0];
      let bestFallbackDist = -1;

      for (let i = 0; i < candidates.length; i++) {
        const cand = candidates[i];
        let minDist = Infinity;
        for (const occ of occupiedList) {
          const d = Math.hypot((cand.x - occ.x) / 195, (cand.y - occ.y) / 88);
          if (d < minDist) minDist = d;
        }
        if (minDist > bestFallbackDist) {
          bestFallbackDist = minDist;
          bestFallback = cand;
        }
        if (minDist >= 0.95) {
          // Strong Y-alignment to activity rank, with subtle row-order preference for balanced L/R horizontal stagger
          const yErr = Math.abs(cand.y - wantY);
          const cost = yErr + cand.order * 0.45;
          if (cost < bestClearCost) {
            bestClearCost = cost;
            bestClear = cand;
          }
        }
      }
      const chosen = bestClear || bestFallback;
      const safe = resolveCollision(chosen.x, chosen.y, 34);
      return { x: Math.round(safe.x * 10) / 10, y: Math.round(safe.y * 10) / 10, rx: chosen.rx, ry: chosen.ry };
    }

    // Scheduled back-row selection: deterministic spread across WINDMILL_NAP_SLOTS (strictly y <= 815)
    let best = candidates[0];
    let bestScore = -1;
    const startIdx = Math.abs(keyHash) % candidates.length;
    for (let step = 0; step < candidates.length; step++) {
      const cand = candidates[(startIdx + step) % candidates.length];
      let minDist = Infinity;
      for (const occ of occupiedList) {
        const d = Math.hypot((cand.x - occ.x) / 195, (cand.y - occ.y) / 88);
        if (d < minDist) minDist = d;
      }
      if (minDist > bestScore) {
        bestScore = minDist;
        best = cand;
      }
    }
    const safe = resolveCollision(best.x, best.y, 34);
    const clampedY = state === "scheduled" ? clamp(safe.y, ACTIVITY_DEPTH_BANDS.scheduled[0], ACTIVITY_DEPTH_BANDS.scheduled[1]) : safe.y;
    return { x: Math.round(safe.x * 10) / 10, y: Math.round(clampedY * 10) / 10, rx: best.rx, ry: best.ry };
  }

  function slotForIndex(idx) {
    if (idx < TOPIC_SLOTS.length) return TOPIC_SLOTS[idx];
    // Deterministic organic overflow slot across the full wide flat ground
    const extra = idx - TOPIC_SLOTS.length;
    const angle = extra * 2.39996;
    const gx = clamp(1392 + Math.cos(angle) * (460 + extra * 48), 220, 2560);
    const gy = clamp(1080 + Math.sin(angle) * (220 + extra * 24), 680, 1440);
    const c = resolveCollision(gx, gy, 48);
    return {
      id: `extra-${extra}`,
      signX: clamp(c.x - 86, 180, 2560),
      signY: clamp(c.y - 28, 660, 1440),
      grazeX: c.x,
      grazeY: c.y,
      rx: 185,
      ry: 82,
    };
  }

  function pickTopicSlot(state, counters) {
    if (state === "scheduled") {
      const idx = counters.sched++;
      if (idx < WINDMILL_NAP_SLOTS.length) return WINDMILL_NAP_SLOTS[idx];
      // Overflow scheduled sheep stay inside upper flat plaza
      const extra = idx - WINDMILL_NAP_SLOTS.length;
      const ang = extra * 2.1 + 0.5;
      const c = resolveCollision(1392 + Math.cos(ang) * (420 + extra * 58), 760 + Math.sin(ang) * (72 + extra * 14), 38);
      return { id: `wm-extra-${extra}`, x: c.x, y: clamp(c.y, 650, 890), rx: 30, ry: 14 };
    }
    if (state === "attention") {
      const idx = counters.attn++;
      if (idx < ATTENTION_SLOTS.length) return ATTENTION_SLOTS[idx];
      const extra = idx - ATTENTION_SLOTS.length;
      const c = resolveCollision(1392 + ((extra % 2 === 0 ? 1 : -1) * (240 + (extra * 88) % 920)), 1345 + (extra % 2) * 76, 38);
      return { id: `attn-extra-${extra}`, x: c.x, y: clamp(c.y, 1280, 1455), rx: 38, ry: 18 };
    }
    if (state === "idle") {
      const idx = counters.idle++;
      if (idx < IDLE_GRAZE_SLOTS.length) return IDLE_GRAZE_SLOTS[idx];
      // Overflow idle sheep stay in the broad mid-ground flat clearing across full width
      const extra = idx - IDLE_GRAZE_SLOTS.length;
      const side = extra % 2 === 0 ? 1 : -1;
      const c = resolveCollision(1392 + side * (280 + (extra * 96) % 980), 960 + (extra % 4) * 84, 38);
      return { id: `idle-extra-${extra}`, x: c.x, y: clamp(c.y, 900, 1340), rx: 36, ry: 16 };
    }
    const idx = counters.roam++;
    if (idx < MEADOW_ROAM_SLOTS.length) return MEADOW_ROAM_SLOTS[idx];
    const extra = idx - MEADOW_ROAM_SLOTS.length;
    const c = resolveCollision(1392 + ((extra % 2 === 0 ? 1 : -1) * (220 + (extra * 104) % 980)), 1335 + (extra % 2) * 82, 38);
    return { id: `roam-extra-${extra}`, x: c.x, y: clamp(c.y, 1245, 1455), rx: 155, ry: 48 };
  }

  /**
   * Clamp & collision-resolve a user-dragged topic sheep drop point strictly inside WALKABLE_GROUND_POLYGON
   * with continuous perspective depthScale adaptation (never allows placing on cliffs/walls/sky/HUD or inside landmarks).
   */
  function clampTopicDropPosition(wx, wy, opts) {
    const bounds = (opts && opts.bounds) || SHEEP_DROP_BOUNDS;
    const rawX = Number(wx);
    const rawY = Number(wy);
    const cx = clamp(Number.isFinite(rawX) ? rawX : WALKABLE_GROUND_CENTER.x, bounds.minX, bounds.maxX);
    const cy = clamp(Number.isFinite(rawY) ? rawY : WALKABLE_GROUND_CENTER.y, bounds.minY, bounds.maxY);
    const safe = resolveCollision(cx, cy, 36);
    const x = Math.round(clamp(safe.x, bounds.minX, bounds.maxX) * 10) / 10;
    const y = Math.round(clamp(safe.y, bounds.minY, bounds.maxY) * 10) / 10;
    return { x, y, scale: depthScale(y) };
  }

  /**
   * Generous hit-box for dragging a sheep into the right-side wooden 羊圈 shed / portal.
   */
  function isPointInBarnDropZone(wx, wy, barnRect) {
    const b = barnRect || LANDMARKS.barn;
    if (!b) return false;
    const pad = 76;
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
    const isZenMode = Boolean(
      opts && opts.zenMode !== undefined ? opts.zenMode : model?.zenMode
    );
    const zenKeySet = isZenMode ? resolveZenKeySet(model, opts) : null;
    const activeZoneId = resolveActiveZoneId(model, opts);

    const allMeadowTopics = Array.isArray(model?.meadowTopics)
      ? model.meadowTopics
      : (Array.isArray(model?.pens) ? model.pens : []);
    const zoneTopicKeySet = activeZoneId !== "all"
      ? new Set(
          (Array.isArray(model?.allPens) ? model.allPens : allMeadowTopics)
            .filter((tp) => topicMatchesActiveZone(tp, activeZoneId))
            .map((tp) => String(tp.key || "").trim())
            .filter(Boolean)
        )
      : null;

    // Roadside mailbox aggregates pending cards (filtered by Zen and activeZoneId; outside alerts surface in HUD / Zone Bar)
    const rawAttentionCards = model?.attentionCards || [];
    const rawReviewCards = model?.reviewCards || [];
    const cardVisible = (c) => {
      if (!c) return false;
      const tk = String(c.topic || "").trim();
      if (isZenMode && !zenKeySet.has(tk)) return false;
      if (activeZoneId !== "all" && !zoneTopicKeySet.has(tk || "__free__")) return false;
      return true;
    };
    const attentionCards = (isZenMode || activeZoneId !== "all")
      ? rawAttentionCards.filter(cardVisible)
      : rawAttentionCards;
    const reviewCards = (isZenMode || activeZoneId !== "all")
      ? rawReviewCards.filter(cardVisible)
      : rawReviewCards;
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
        activeZoneId,
        zenMode: isZenMode,
        zenTopicKeys: isZenMode ? Array.from(zenKeySet) : [],
        zenCenter: { x: ZEN_COMFORT_ZONE.cameraFocusX, y: ZEN_COMFORT_ZONE.cameraFocusY },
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

    let meadowTopics = isZenMode
      ? allMeadowTopics.filter((tp) => tp && !tp.isFreePasture && !tp.isTimerOnly && zenKeySet.has(tp.key))
      : allMeadowTopics;
    if (activeZoneId !== "all") {
      meadowTopics = meadowTopics.filter((tp) => topicMatchesActiveZone(tp, activeZoneId));
    }

    if (mode === "topic" && isZenMode) {
      const nowMs = Number(model.now || Date.now());
      const sortMode = String((opts && opts.activitySortMode) || "activity");
      const topicComparator = sortMode === "recent" ? compareTopicsByRecent : compareTopicsByActivity;
      const rankedTopics = meadowTopics.slice().sort((a, b) => topicComparator(a, b, nowMs));
      const zenSlots = computeZenForegroundSlots(
        rankedTopics.length,
        rankedTopics.map((tp) => tp.key || tp.title)
      );

      rankedTopics.forEach((topic, idx) => {
        const st = resolveTopicState(topic);
        const h = hashStr(topic.key || topic.title);
        const slot = zenSlots[idx] || { x: ZEN_COMFORT_ZONE.centerX, y: ZEN_COMFORT_ZONE.centerY, rx: 22, ry: 10 };
        const sc = depthScale(slot.y);
        const facing = slot.x > ZEN_COMFORT_ZONE.centerX + 20 ? -1 : (slot.x < ZEN_COMFORT_ZONE.centerX - 20 ? 1 : ((h & 1) === 0 ? 1 : -1));
        const dir = facing >= 0 ? "SE" : "SW";
        const focusRect = {
          x: Math.max(0, slot.x - 240),
          y: Math.max(420, slot.y - 180),
          w: 480,
          h: 360,
        };
        sheepNodes.push({
          kind: "topic",
          key: topic.key,
          title: topic.title,
          topic,
          state: st,
          activityScore: computeTopicActivityScore(topic, nowMs),
          activityRank: idx,
          depthBand: [ZEN_COMFORT_ZONE.minY, ZEN_COMFORT_ZONE.maxY],
          locked: true,
          customPlaced: false,
          zenPlaced: true,
          activeAgentCount: Number(topic.activeAgentCount ?? (topic.agents ? topic.agents.length : 0)),
          timerCount: Number(topic.timerCount || 0),
          groupKey: topic.key,
          penKey: topic.key,
          machineId: topic.agents?.[0]?.machine || "",
          x: slot.x,
          y: slot.y,
          homeX: slot.x,
          homeY: slot.y,
          roamRx: slot.rx,
          roamRy: slot.ry,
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
      });
    } else if (mode === "topic") {
      const nowMs = Number(model.now || Date.now());
      const sticky = resolveZoneSticky((opts && opts.stickySpots) ? opts.stickySpots : defaultStickySpots, activeZoneId);
      const customPositions = (opts && opts.customPositions) || (model && model.customSheepPositions) || null;
      const sortMode = String((opts && opts.activitySortMode) || "activity");
      const topicComparator = sortMode === "recent" ? compareTopicsByRecent : compareTopicsByActivity;

      // Sort all meadow topics deterministically according to active sort strategy (scheduled/timer always last)
      const rankedTopics = meadowTopics.slice().sort((a, b) => topicComparator(a, b, nowMs));
      const scoreByKey = new Map();
      const rankByKey = new Map();
      rankedTopics.forEach((tp, idx) => {
        scoreByKey.set(tp.key, computeTopicActivityScore(tp, nowMs));
        rankByKey.set(tp.key, idx);
      });

      // 1. Prune sticky spots for topics that left idle/scheduled, or idle topics that received fresh activity
      const activeIdleKeys = new Set();
      const activeSchedKeys = new Set();
      const idleTopicByKey = new Map();
      for (const topic of rankedTopics) {
        const st = resolveTopicState(topic);
        if (st === "idle") {
          activeIdleKeys.add(topic.key);
          idleTopicByKey.set(topic.key, topic);
        } else if (st === "scheduled") {
          activeSchedKeys.add(topic.key);
        }
      }
      for (const [k, spot] of sticky.idle.entries()) {
        if (!activeIdleKeys.has(k)) {
          sticky.idle.delete(k);
          continue;
        }
        const tp = idleTopicByKey.get(k);
        const meta = extractTopicActivityMeta(tp, nowMs);
        const prevLatest = Number(spot?.latestMsgMs || 0);
        const prevPinned = Boolean(spot?.pinned);
        // Only invalidate an existing idle sticky spot if THIS topic received genuinely new activity or pin change
        // (In "stable" sort mode, preserve idle positions across minor message updates to minimize sheep shuffling.)
        if (Boolean(tp?.pinned) !== prevPinned || (sortMode !== "stable" && prevLatest > 0 && meta.latestMs > prevLatest + 1000)) {
          sticky.idle.delete(k);
        }
      }
      for (const k of sticky.scheduled.keys()) {
        if (!activeSchedKeys.has(k)) sticky.scheduled.delete(k);
      }

      // 2. Pre-compute front-to-back organic depth ranks for auto-placed (non-custom) topics
      const autoNonSchedTopics = [];
      const autoSchedTopics = [];
      for (const topic of rankedTopics) {
        const rawCustom = customPositions && typeof customPositions === "object" ? customPositions[topic.key] : null;
        const hasCustom = Boolean(rawCustom && Number.isFinite(Number(rawCustom.x)) && Number.isFinite(Number(rawCustom.y)));
        if (hasCustom) continue;
        if (isScheduledTopic(topic)) autoSchedTopics.push(topic);
        else autoNonSchedTopics.push(topic);
      }
      const autoNonSchedRankByKey = new Map();
      for (let i = 0; i < autoNonSchedTopics.length; i++) {
        autoNonSchedRankByKey.set(autoNonSchedTopics[i].key, i);
      }
      const autoSchedRankByKey = new Map();
      for (let i = 0; i < autoSchedTopics.length; i++) {
        autoSchedRankByKey.set(autoSchedTopics[i].key, i);
      }
      const hasAutoScheduled = autoSchedTopics.length > 0;
      const pendingStickySaves = [];

      for (const topic of rankedTopics) {
        const st = resolveTopicState(topic);
        const isSched = isScheduledTopic(topic);
        const h = hashStr(topic.key || topic.title);
        const meta = extractTopicActivityMeta(topic, nowMs);
        let safe;
        let roamRx = 28;
        let roamRy = 14;
        let locked = false;
        let customPlaced = false;
        let needsStickySave = false;

        const rawCustom = customPositions && typeof customPositions === "object" ? customPositions[topic.key] : null;
        if (rawCustom && Number.isFinite(Number(rawCustom.x)) && Number.isFinite(Number(rawCustom.y))) {
          const placed = clampTopicDropPosition(rawCustom.x, rawCustom.y);
          safe = { x: placed.x, y: placed.y };
          roamRx = st === "working" ? 54 : 0;
          roamRy = st === "working" ? 22 : 0;
          locked = true;
          customPlaced = true;
        } else if ((st === "idle" || st === "scheduled") && (st === "scheduled" ? sticky.scheduled : sticky.idle).has(topic.key)) {
          const spot = (st === "scheduled" ? sticky.scheduled : sticky.idle).get(topic.key);
          safe = { x: spot.x, y: spot.y };
          roamRx = spot.rx;
          roamRy = spot.ry;
          locked = true;
        } else {
          const slot = isSched
            ? computeOrganicDepthSlot(
                autoSchedRankByKey.get(topic.key) ?? 0,
                autoSchedTopics.length,
                topic.key || topic.title,
                { isScheduled: true, hasScheduled: true }
              )
            : computeOrganicDepthSlot(
                autoNonSchedRankByKey.get(topic.key) ?? 0,
                autoNonSchedTopics.length,
                topic.key || topic.title,
                { isScheduled: false, hasScheduled: hasAutoScheduled }
              );
          safe = { x: slot.x, y: slot.y };
          if (st === "scheduled") {
            roamRx = 24;
            roamRy = 12;
            needsStickySave = true;
          } else if (st === "idle") {
            roamRx = 32;
            roamRy = 15;
            needsStickySave = true;
          } else if (st === "attention") {
            roamRx = 34;
            roamRy = 15;
          } else {
            roamRx = 86;
            roamRy = 34;
          }
          // Leave newly placed auto nodes unlocked so relaxSheepPositions ensures clean minimum spacing
          locked = false;
        }

        const sc = depthScale(safe.y);
        const facing = st === "attention"
          ? (safe.x >= collieHome.x ? -1 : 1)
          : (Math.abs(safe.x - WALKABLE_GROUND_CENTER.x) > 360
            ? (safe.x > WALKABLE_GROUND_CENTER.x ? -1 : 1)
            : ((h & 1) === 0 ? 1 : -1));
        const dir = facing >= 0 ? "SE" : "SW";
        const focusRect = {
          x: Math.max(0, safe.x - 240),
          y: Math.max(420, safe.y - 180),
          w: 480,
          h: 360,
        };
        const depthBand = customPlaced
          ? null
          : (isSched
            ? ACTIVITY_DEPTH_BANDS.scheduled
            : (hasAutoScheduled
              ? [ORGANIC_DEPTH_CONFIG.nonSchedBackWithSchedY - 20, 1465]
              : [ACTIVITY_DEPTH_BANDS.scheduled[0], 1465]));
        const node = {
          kind: "topic",
          key: topic.key,
          title: topic.title,
          topic,
          state: st,
          activityScore: scoreByKey.get(topic.key) ?? 0,
          activityRank: rankByKey.get(topic.key) ?? 0,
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
        };
        sheepNodes.push(node);
        if (needsStickySave) {
          pendingStickySaves.push({ node, state: st, latestMsgMs: meta.latestMs, pinned: Boolean(topic.pinned) });
        }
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

      // Relax all newly placed auto nodes against each other, locked sticky/custom nodes, and landmarks
      relaxSheepPositions(sheepNodes, 24, []);
      for (const item of pendingStickySaves) {
        const map = item.state === "scheduled" ? sticky.scheduled : sticky.idle;
        map.set(item.node.key, {
          x: item.node.x,
          y: item.node.y,
          rx: item.node.roamRx,
          ry: item.node.roamRy,
          latestMsgMs: item.latestMsgMs,
          pinned: item.pinned,
        });
        item.node.locked = true;
      }
    } else {
      // Machine distribution view: group topic sheep by primary machine cleanly without signposts
      const nowMs = Number(model.now || Date.now());
      const machines = model.machines || [];
      const byMachine = new Map();
      for (const m of machines) byMachine.set(m.id, []);
      for (const topic of meadowTopics) {
        const mid = topic.agents?.[0]?.machine && byMachine.has(topic.agents[0].machine) ? topic.agents[0].machine : "";
        if (!byMachine.has(mid)) byMachine.set(mid, []);
        byMachine.get(mid).push(topic);
      }
      const sortMode = String((opts && opts.activitySortMode) || "activity");
      const machineComparator = sortMode === "recent" ? compareTopicsByRecent : compareTopicsByActivity;
      machines.forEach((m, mIdx) => {
        const slot = machineSlotForIndex(mIdx);
        const list = (byMachine.get(m.id) || []).slice().sort((a, b) => machineComparator(a, b, nowMs));
        const focusRect = {
          x: Math.max(0, slot.grazeX - slot.rx - 90),
          y: Math.max(420, slot.grazeY - slot.ry - 80),
          w: slot.rx * 2 + 180,
          h: slot.ry * 2 + 160,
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
          const t = list.length <= 1 ? 0 : idx / (list.length - 1);
          // Front-to-back inside each machine camp: most active near front (+ry), scheduled/least active near back (-ry)
          const side = (idx % 2 === 0 ? 1 : -1) * (idx === 0 ? 0 : Math.min(1, 0.35 + ((idx + 1) % 3) * 0.28));
          const safe = resolveCollision(
            slot.grazeX + side * slot.rx * 0.85,
            slot.grazeY + (0.85 - t * 1.7) * slot.ry * 0.9,
            38
          );
          const st = resolveTopicState(topic);
          const facing = (h & 1) === 0 ? 1 : -1;
          sheepNodes.push({
            kind: "topic",
            key: topic.key,
            title: topic.title,
            topic,
            state: st,
            activityScore: computeTopicActivityScore(topic, nowMs),
            activityRank: idx,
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
            focusRect: { x: safe.x - 220, y: safe.y - 165, w: 440, h: 330 },
          });
        });
      });
    }

    if (!isZenMode && mode !== "topic") {
      relaxSheepPositions(sheepNodes, 24, []);
    }
    // Anchor roaming home centers and focusRects to the relaxed conflict-free positions
    for (const n of sheepNodes) {
      n.homeX = n.x;
      n.homeY = n.y;
      if (n.focusRect) {
        n.focusRect.x = Math.max(0, n.x - 240);
        n.focusRect.y = Math.max(420, n.y - 180);
      }
    }

    let zenCenter = { x: ZEN_COMFORT_ZONE.cameraFocusX, y: ZEN_COMFORT_ZONE.cameraFocusY };
    if (isZenMode && sheepNodes.length > 0) {
      const sumX = sheepNodes.reduce((s, n) => s + n.x, 0);
      const sumY = sheepNodes.reduce((s, n) => s + n.y, 0);
      zenCenter = {
        x: Math.round((sumX / sheepNodes.length) * 10) / 10,
        y: Math.round(clamp((sumY / sheepNodes.length) - 80, 960, 1260) * 10) / 10,
      };
    }

    const peerNodes = isZenMode
      ? []
      : computePeerNodes(model.peers, {
          sheepNodes,
          islands,
          mailbox,
          hostCoat: opts && opts.hostCoat ? opts.hostCoat : "border-collie",
        });

    return {
      mode,
      activeZoneId,
      zenMode: isZenMode,
      zenTopicKeys: isZenMode ? Array.from(zenKeySet) : [],
      zenCenter,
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
      walkableGroundPolygon: WALKABLE_GROUND_POLYGON,
      colliders: COLLIDERS,
    };
  }

  /**
   * O(N) in-place layout metadata sync when topology/positions haven't changed (terrainDirty === false).
   * Avoids running 24 iterations of O(N^2) relaxSheepPositions on every SSE tick!
   */
  function syncLayoutData(prevLayout, model, opts) {
    if (!prevLayout || !model) return null;
    const isZenMode = Boolean(
      opts && opts.zenMode !== undefined ? opts.zenMode : model?.zenMode
    );
    if (Boolean(prevLayout.zenMode) !== isZenMode) return null;
    const activeZoneId = resolveActiveZoneId(model, opts);
    if ((prevLayout.activeZoneId || "all") !== activeZoneId) return null;
    const zenKeySet = isZenMode ? resolveZenKeySet(model, opts) : null;

    const allMeadowTopics = Array.isArray(model.meadowTopics)
      ? model.meadowTopics
      : (Array.isArray(model.pens) ? model.pens : []);
    let meadowTopics = isZenMode
      ? allMeadowTopics.filter((tp) => tp && !tp.isFreePasture && !tp.isTimerOnly && zenKeySet.has(tp.key))
      : allMeadowTopics;
    if (activeZoneId !== "all") {
      meadowTopics = meadowTopics.filter((tp) => topicMatchesActiveZone(tp, activeZoneId));
    }
    if (prevLayout.sheepNodes.length !== meadowTopics.length) return null;

    const topicByKey = new Map();
    for (const tp of meadowTopics) topicByKey.set(tp.key, tp);
    for (const sn of prevLayout.sheepNodes) {
      const tp = topicByKey.get(sn.key);
      if (!tp || tp.state !== sn.state) return null;
      if (activeZoneId === "today" && Boolean(tp.isToday) !== Boolean(sn.topic?.isToday)) return null;
      sn.topic = tp;
      sn.title = tp.title;
      sn.activeAgentCount = Number(tp.activeAgentCount ?? (tp.agents ? tp.agents.length : 0));
      sn.timerCount = Number(tp.timerCount || 0);
    }

    const zoneTopicKeySet = activeZoneId !== "all"
      ? new Set(
          (Array.isArray(model.allPens) ? model.allPens : allMeadowTopics)
            .filter((tp) => topicMatchesActiveZone(tp, activeZoneId))
            .map((tp) => String(tp.key || "").trim())
            .filter(Boolean)
        )
      : null;
    const cardVisible = (c) => {
      if (!c) return false;
      const tk = String(c.topic || "").trim();
      if (isZenMode && !zenKeySet.has(tk)) return false;
      if (activeZoneId !== "all" && !zoneTopicKeySet.has(tk || "__free__")) return false;
      return true;
    };
    const rawAttentionCards = model.attentionCards || [];
    const rawReviewCards = model.reviewCards || [];
    const attentionCards = (isZenMode || activeZoneId !== "all")
      ? rawAttentionCards.filter(cardVisible)
      : rawAttentionCards;
    const reviewCards = (isZenMode || activeZoneId !== "all")
      ? rawReviewCards.filter(cardVisible)
      : rawReviewCards;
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

    const nextPeers = isZenMode ? [] : (Array.isArray(model.peers) ? model.peers : []);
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
    WORLD_SCALE,
    WORLD_W,
    WORLD_H,
    MAX_SHEEP_PER_TOPIC,
    MAX_TOTAL_VISIBLE_SHEEP,
    LANDMARKS,
    resolveLandmarks,
    WALKABLE_GROUND_POLYGON,
    WALKABLE_GROUND_CENTER,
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
    isPointInGroundPolygon,
    clampToGroundPolygon,
    isWalkable,
    resolveCollision,
    clampTopicDropPosition,
    isPointInBarnDropZone,
    ACTIVITY_DEPTH_BANDS,
    ORGANIC_DEPTH_CONFIG,
    computeOrganicDepthSlot,
    ZEN_COMFORT_ZONE,
    ZEN_ORGANIC_CONFIG,
    computeZenForegroundSlots,
    resolveTopicState,
    isScheduledTopic,
    computeTopicActivityScore,
    compareTopicsByActivity,
    compareTopicsByRecent,
    clusterFlocks,
    relaxSheepPositions,
    computeMachinePlaquePosition,
    createStickySpots,
    resetStickySpots,
    computeLayout,
    syncLayoutData,
  });

  global.ColliePastureLayout = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);

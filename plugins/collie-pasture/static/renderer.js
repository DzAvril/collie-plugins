/* 6-Layer Living 2.5D Meadow Canvas Renderer:
   L1: 1920x1080 Day/Night WebP Backdrop (smooth crossfade)
   L2: Pluggable WeatherEngine Atmosphere (tint, sunbeams, wind, vignette)
   L3: Aligned Landmarks (windmill hub blades, water trough quota, barn silo, shed archive, roadside mailbox)
   L4: Y-Depth Sorted Entities (open-meadow topic signposts, live sheep + engine bandana + soft repulsion, 6-coat Router pet)
   L5: Fixed 120-slot Object-Pool Particle Engine (dandelion/dust, fireflies, rain, grazing grass, whistle rings)
   L6: Minimap & 4-Tier Adaptive FPS (60fps interactive / 22fps active / 0fps idle / background pause)
*/
(function (global) {
  "use strict";

  const MAX_PARTICLES = 120;
  const MAX_DPR = 1.5;
  const INPUT_COOLDOWN_MS = 450;

  function isTextInputElement(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (tag === "TEXTAREA" || tag === "SELECT") return true;
    if (tag === "INPUT") {
      const t = String(el.type || "text").toLowerCase();
      return t !== "button" && t !== "submit" && t !== "reset" && t !== "checkbox" && t !== "radio" && t !== "range" && t !== "color" && t !== "file";
    }
    return Boolean(el.isContentEditable);
  }

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function roundRect(ctx, x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }

  function truncate(str, maxLen) {
    const s = String(str || "");
    return s.length > maxLen ? s.slice(0, maxLen - 1) + "…" : s;
  }

  const FONT_SANS = '"PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "Microsoft YaHei", "WenQuanYi Micro Hei", -apple-system, BlinkMacSystemFont, "Segoe UI", "DejaVu Sans", sans-serif';
  const FONT_MONO = '"JetBrains Mono", "SF Mono", ui-monospace, Menlo, Consolas, "DejaVu Sans Mono", monospace';

  const VALID_FILTER_STATES = Object.freeze(new Set(["working", "scheduled", "attention", "idle"]));

  function normalizeFilterState(nextFilter) {
    return VALID_FILTER_STATES.has(nextFilter) ? nextFilter : null;
  }

  function normalizeSearchQuery(nextQuery) {
    return String(nextQuery || "").trim().toLowerCase();
  }

  function matchesTopicFilterSpec(topic, filterState, searchQuery) {
    if (!topic) return true;
    const f = normalizeFilterState(filterState);
    const q = normalizeSearchQuery(searchQuery);
    if (f === "attention" && topic.state !== "attention" && Number(topic.attentionTotal || 0) === 0) return false;
    if (f === "working" && topic.state !== "working" && Number(topic.workingCount || 0) === 0) return false;
    if (f === "scheduled" && topic.state !== "scheduled" && !topic.hasWaitingTimer) return false;
    if (f === "idle" && topic.state !== "idle") return false;
    if (q) {
      const hay = `${topic.title || ""} ${topic.preview || ""} ${topic.latestSummary || ""} ${topic.stateLabel || ""}`.toLowerCase();
      if (hay.includes(q)) return true;
      if (Array.isArray(topic.agents) && topic.agents.some((a) => `${a.label || ""} ${a.kind || ""} ${a.model || ""}`.toLowerCase().includes(q))) {
        return true;
      }
      return false;
    }
    return true;
  }

  /**
   * Reconcile an active 4-state spotlight filter against live meadow topics.
   * When an SSE state transition leaves 0 matching sheep on the meadow (e.g. last working sheep finishes -> idle),
   * automatically clear the filter so the entire flock never gets stranded at 0.24 opacity!
   */
  function reconcileSpotlightFilter(activeFilter, meadowTopics) {
    const f = normalizeFilterState(activeFilter);
    const topics = Array.isArray(meadowTopics) ? meadowTopics : [];
    if (!f) return { filter: null, cleared: false, matchCount: topics.length };
    let matchCount = 0;
    for (let i = 0; i < topics.length; i++) {
      if (matchesTopicFilterSpec(topics[i], f, "")) matchCount++;
    }
    if (topics.length > 0 && matchCount === 0) {
      return { filter: null, cleared: true, matchCount: 0 };
    }
    return { filter: f, cleared: false, matchCount };
  }

  /**
   * Declarative sheep alpha calculator (1 = normal, 0.22 = actively dragged ghost on grass, 0.24 = non-matching spotlight filter).
   */
  function computeSheepRenderAlpha({ isBeingDragged, matched } = {}) {
    if (isBeingDragged) return 0.22;
    if (matched === false) return 0.24;
    return 1;
  }

  /**
   * Detect lost mouseup (e.g. released outside browser window/iframe) on the next mousemove.
   */
  function shouldCancelDragOnMouseMove(hasDrag, mouseEvent) {
    return Boolean(hasDrag && mouseEvent && typeof mouseEvent.buttons === "number" && (mouseEvent.buttons & 1) === 0);
  }

  /**
   * Compute non-overlapping corner badge descriptors for a Topic Sheep (pill corner or hidden-label head anchor).
   * - Pending/approval items render as a crisp `!` badge in the exact same style & prime top-right slot as unread badges.
   * - When both pending (`!`) and unread messages exist, `!` keeps the prime top-right slot and unread sits neatly to its left with a 3px gap.
   */
  function computeTopicCornerBadges({ anchorX, anchorY, hasPending, unreadCount, pal } = {}) {
    const badges = [];
    const pending = Boolean(hasPending);
    const unread = Math.max(0, Math.floor(Number(unreadCount || 0)));
    if (!pending && unread === 0) return badges;

    const stroke = (pal && pal.badgeStroke) || "#ffffff";
    const pendingFill = (pal && (pal.pendingBadgeBg || pal.amber)) || "#e37e22";
    const unreadFill = (pal && pal.unreadBadgeBg) || "#e5484d";
    const PENDING_R = 8;
    const GAP = 3;

    if (unread > 0) {
      const isSingle = unread === 1;
      const label = isSingle ? "" : (unread > 9 ? "9+" : String(unread));
      const uw = isSingle ? 10.8 : (label.length > 1 ? 20 : 16);
      const uh = isSingle ? 10.8 : 16;
      const ux = pending ? (anchorX - PENDING_R - GAP - uw / 2) : anchorX;
      badges.push({
        kind: "unread",
        shape: isSingle ? "circle" : "pill",
        x: ux,
        y: anchorY,
        r: isSingle ? 5.4 : 8,
        w: uw,
        h: uh,
        fill: unreadFill,
        stroke,
        textColor: "#ffffff",
        text: label,
      });
    }

    if (pending) {
      badges.push({
        kind: "pending",
        shape: "circle",
        x: anchorX,
        y: anchorY,
        r: PENDING_R,
        w: PENDING_R * 2,
        h: PENDING_R * 2,
        fill: pendingFill,
        stroke,
        textColor: "#ffffff",
        text: "!",
      });
    }

    return badges;
  }

  function drawTopicCornerBadges(targetCtx, opts) {
    const badges = computeTopicCornerBadges(opts);
    if (!badges.length) return badges;
    for (let i = 0; i < badges.length; i++) {
      const b = badges[i];
      targetCtx.save();
      targetCtx.fillStyle = b.fill;
      targetCtx.strokeStyle = b.stroke;
      targetCtx.lineWidth = 1.8;
      if (b.shape === "circle") {
        targetCtx.beginPath();
        targetCtx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
        targetCtx.fill();
        targetCtx.stroke();
      } else {
        roundRect(targetCtx, b.x - b.w / 2, b.y - b.h / 2, b.w, b.h, b.r);
        targetCtx.fill();
        targetCtx.stroke();
      }
      if (b.text) {
        targetCtx.fillStyle = b.textColor;
        targetCtx.font = b.kind === "pending"
          ? `800 11px ${FONT_MONO}`
          : `700 10px ${FONT_MONO}`;
        targetCtx.textAlign = "center";
        targetCtx.textBaseline = "middle";
        targetCtx.fillText(b.text, b.x, b.y + 0.5);
      }
      targetCtx.restore();
    }
    return badges;
  }

  function createRenderer({ canvas, minimapCanvas, minimapWrap, onHover, onClick, onDoubleClick, onStats, onWeatherChange, onCelebrate, onDropTopicToBarn, onMoveTopicSheep, onResetTopicSheepPosition, onTopicContextMenu, onFreePastureHint }) {
    const ctx = canvas.getContext("2d");
    const miniCtx = minimapCanvas ? minimapCanvas.getContext("2d") : null;

    const CameraMod = global.ColliePastureCamera;
    const WeatherMod = global.ColliePastureWeather;
    const SpritesMod = global.ColliePastureSprites;
    const CreaturesMod = global.ColliePastureCreatures;
    const LayoutMod = global.ColliePastureLayout;

    const WORLD_SCALE = Number(LayoutMod.WORLD_SCALE) || (LayoutMod.WORLD_W / 1920);
    const camera = CameraMod.createCamera({ worldW: LayoutMod.WORLD_W, worldH: LayoutMod.WORLD_H });
    const weather = WeatherMod.createWeatherEngine("auto");

    let theme = "light";
    let coat = "border-collie";
    let skinId = SpritesMod && typeof SpritesMod.resolveSkinId === "function"
      ? SpritesMod.resolveSkinId(global.ColliePastureAppearance ? global.ColliePastureAppearance.getState().skin : "pasture")
      : "pasture";
    let effectsEnabled = true;
    let minimapEnabled = true;
    let reducedMotion = false;
    let labelsHidden = false;
    let pinnedCharacterCoords = Object.create(null); // topicKey -> { x, y }
    let gameBridge = null;
    function isGameActive() {
      return Boolean(gameBridge && typeof gameBridge.isActive === "function" && gameBridge.isActive());
    }
    function isGamePlaying() {
      return Boolean(gameBridge && typeof gameBridge.isPlaying === "function" && gameBridge.isPlaying());
    }
    function isGameOverlay() {
      return Boolean(isGameActive() && typeof gameBridge.getMode === "function" && gameBridge.getMode() === "overlay");
    }
    function isGameSandbox() {
      return Boolean(isGameActive() && !isGameOverlay());
    }
    function isWindAnimActive() {
      return Boolean(effectsEnabled && !reducedMotion);
    }
    let model = null;
    let layout = null;
    let viewMode = "topic";
    let filterState = null;
    let searchQuery = "";
    let selectedTarget = null;
    let hoveredTarget = null;
    const PINNED_OVERLAYS_KEY = "collie.pasture.pinnedOverlays";
    const pinnedOverlays = { silo: false, trough: false };
    try {
      if (typeof localStorage !== "undefined") {
        const savedPins = JSON.parse(localStorage.getItem(PINNED_OVERLAYS_KEY) || "null");
        if (savedPins && typeof savedPins === "object") {
          pinnedOverlays.silo = Boolean(savedPins.silo);
          pinnedOverlays.trough = Boolean(savedPins.trough);
        }
      }
    } catch (_) {}
    let siloOverlayHoverUntil = 0;
    let troughOverlayHoverUntil = 0;
    let overlayGraceTimer = 0;
    const SHEEP_DRAG_THRESHOLD_PX = 8;
    let sheepDrag = null; // { key, title, sn, startClientX, startClientY, currX, currY, active, overBarn }
    const lastRenderedSheepStates = new Map(); // topic.key -> { key, state, opacity, opacityCss, matched, isBeingDragged }

    function savePinnedOverlays() {
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem(PINNED_OVERLAYS_KEY, JSON.stringify({
            silo: Boolean(pinnedOverlays.silo),
            trough: Boolean(pinnedOverlays.trough),
          }));
        }
      } catch (_) {}
    }

    function setOverlayPinned(kind, next) {
      if (kind !== "silo" && kind !== "trough") return false;
      pinnedOverlays[kind] = Boolean(next);
      savePinnedOverlays();
      renderOnce();
      return pinnedOverlays[kind];
    }

    function toggleOverlayPinned(kind) {
      if (kind !== "silo" && kind !== "trough") return false;
      return setOverlayPinned(kind, !pinnedOverlays[kind]);
    }

    function scheduleOverlayGraceRedraw() {
      if (overlayGraceTimer) clearTimeout(overlayGraceTimer);
      overlayGraceTimer = setTimeout(() => {
        overlayGraceTimer = 0;
        renderOnce();
      }, 280);
    }

    let viewW = 1280, viewH = 720, dpr = 1;

    // Entity dynamic motion states (all in 1920x1080 world coordinates, keyed by Topic key)
    const sheepMotion = new Map(); // topic.key -> { x, y, tx, ty, vx, vy, dir, gaitPhase, pauseTimer, behavior, phase }
    const peerMotion = new Map();  // peer.id -> { x, y, tx, ty, vx, vy, dir, gaitPhase, pauseTimer, moving, phase }
    const knownTopicKeys = new Set();
    let newestTopicKey = null;
    let newestTopicUntil = 0;

    const collie = {
      x: LayoutMod.PATROL_WAYPOINTS[0].x,
      y: LayoutMod.PATROL_WAYPOINTS[0].y,
      tx: LayoutMod.PATROL_WAYPOINTS[0].x,
      ty: LayoutMod.PATROL_WAYPOINTS[0].y,
      vx: 0,
      vy: 0,
      dir: "SE",
      gaitPhase: 0,
      patrolIdx: 0,
      patrolPause: 2.2,
      visitIdx: 0,
      visitTimer: 6.5,
      moving: false,
    };

    // Fixed object pool for particles (0 per-frame GC allocation)
    const particles = Array.from({ length: MAX_PARTICLES }, () => ({
      active: false,
      kind: "dandelion",
      x: 0, y: 0, vx: 0, vy: 0,
      life: 0, maxLife: 1,
      r: 2, phase: 0,
      color: "#fff8d6",
    }));

    // 4-tier adaptive FPS + zero-latency input guardrail + offscreen caches (world + screen + plaques + pills + minimap)
    let rafId = 0;
    let lastFrameAt = 0;
    let animClock = 0;
    let windmillAngle = 0.35;
    let grassSwayPhase = 0;
    let treeSwayPhase = 0;
    let lastWindVelocity = 0;
    let highFpsUntil = 0;
    let currentTier = "0fps";
    let lastReportedZoom = -1;
    let lastReportedTier = "";
    const hitItems = []; // pooled, cleared per frame via .length = 0

    let typingCooldownUntil = 0;
    let inputResumeTimer = 0;

    const WORLD_CACHE_W = 1344;
    const WORLD_CACHE_H = 756;
    const SKY_OCCLUSION_MASK_H = 280; // Native height of backdrop-fg-mask-*.webp (280/756 = 0.3704 of world height)
    const SKY_OCCLUSION_WORLD_H = Math.round(LayoutMod.WORLD_H * (SKY_OCCLUSION_MASK_H / WORLD_CACHE_H));
    const worldBackdropCache = typeof document !== "undefined" ? document.createElement("canvas") : null;
    const worldBackdropCacheCtx = worldBackdropCache ? worldBackdropCache.getContext("2d") : null;
    if (worldBackdropCache) {
      worldBackdropCache.width = WORLD_CACHE_W;
      worldBackdropCache.height = WORLD_CACHE_H;
    }
    let worldBackdropCacheKey = "";

    // Pixel-accurate mountain/tree/windmill foreground matte (weather-tinted, rebuilt only when backdrop cache rebuilds!)
    const skyFgCache = typeof document !== "undefined" ? document.createElement("canvas") : null;
    const skyFgCacheCtx = skyFgCache ? skyFgCache.getContext("2d") : null;
    if (skyFgCache) {
      skyFgCache.width = WORLD_CACHE_W;
      skyFgCache.height = SKY_OCCLUSION_MASK_H;
    }
    let skyFgCacheReady = false;

    const backdropCache = typeof document !== "undefined" ? document.createElement("canvas") : null;
    const backdropCacheCtx = backdropCache ? backdropCache.getContext("2d") : null;
    let backdropCacheKey = "";
    let backdropImgRev = 0;
    let backdropCacheBuilds = 0;
    let backdropCacheHits = 0;
    let backdropCacheInvalidations = 0;

    // Pre-baked offscreen minimap background cache + 8fps redraw throttle
    const minimapBgCache = typeof document !== "undefined" ? document.createElement("canvas") : null;
    const minimapBgCtx = minimapBgCache ? minimapBgCache.getContext("2d") : null;
    let minimapBgKey = "";
    let lastMinimapDrawAt = 0;
    let lastMinimapCamSig = "";
    let minimapDrawCount = 0;
    let minimapSkipCount = 0;

    // Pre-baked radial glow sprites (eliminates ALL per-frame createRadialGradient calls!)
    function makeRadialGlowSprite(size, stops) {
      if (typeof document === "undefined") return null;
      const c = document.createElement("canvas");
      c.width = size;
      c.height = size;
      const gctx = c.getContext("2d");
      const half = size * 0.5;
      const g = gctx.createRadialGradient(half, half, 0.5, half, half, half);
      for (let i = 0; i < stops.length; i++) g.addColorStop(stops[i][0], stops[i][1]);
      gctx.fillStyle = g;
      gctx.fillRect(0, 0, size, size);
      return c;
    }
    const fireflyGlowSprite = makeRadialGlowSprite(64, [
      [0, "rgba(255, 244, 168, 0.96)"],
      [0.45, "rgba(232, 214, 96, 0.44)"],
      [1, "rgba(232, 214, 96, 0)"],
    ]);
    const lanternGlowSprite = makeRadialGlowSprite(128, [
      [0, "rgba(255, 214, 126, 0.95)"],
      [0.5, "rgba(244, 168, 72, 0.38)"],
      [1, "rgba(244, 168, 72, 0)"],
    ]);
    const mailboxAuraSprite = makeRadialGlowSprite(128, [
      [0, "rgba(240, 152, 48, 0.85)"],
      [0.55, "rgba(240, 152, 48, 0.32)"],
      [1, "rgba(240, 152, 48, 0)"],
    ]);
    const moonGlowSprite = makeRadialGlowSprite(128, [
      [0, "rgba(232, 242, 255, 0.82)"],
      [0.36, "rgba(186, 212, 248, 0.28)"],
      [1, "rgba(140, 178, 232, 0)"],
    ]);
    const softMistSprite = makeRadialGlowSprite(128, [
      [0, "rgba(240, 246, 248, 0.56)"],
      [0.52, "rgba(232, 240, 244, 0.24)"],
      [1, "rgba(226, 236, 240, 0)"],
    ]);
    const darkCloudSprite = makeRadialGlowSprite(128, [
      [0, "rgba(74, 92, 114, 0.52)"],
      [0.52, "rgba(86, 104, 124, 0.24)"],
      [1, "rgba(96, 114, 134, 0)"],
    ]);
    const warmCloudSprite = makeRadialGlowSprite(128, [
      [0, "rgba(255, 226, 186, 0.46)"],
      [0.52, "rgba(252, 206, 162, 0.20)"],
      [1, "rgba(248, 192, 148, 0)"],
    ]);

    // Pre-baked hand-painted grass & wildflower tuft sprites (0 per-frame path/gradient cost!)
    function makeGrassTuftSprite(variant, isNight) {
      if (typeof document === "undefined") return null;
      const c = document.createElement("canvas");
      c.width = 76;
      c.height = 58;
      const g = c.getContext("2d");
      const baseCol = isNight ? "#244236" : "#4b7434";
      const midCol = isNight ? "#335a47" : "#6b9944";
      const tipCol = isNight ? "#4b775d" : "#96be56";
      const blades = [
        [-18, -28, -26, -14, 2.2, baseCol],
        [-11, -38, -17, -18, 2.5, midCol],
        [-4,  -44, -8,  -22, 2.6, tipCol],
        [3,   -42, 6,   -20, 2.5, midCol],
        [11,  -36, 16,  -16, 2.3, tipCol],
        [18,  -26, 24,  -12, 2.0, baseCol],
        [0,   -32, -2,  -16, 2.1, baseCol],
      ];
      g.lineCap = "round";
      for (let i = 0; i < blades.length; i++) {
        const b = blades[i];
        g.strokeStyle = b[5];
        g.lineWidth = b[4];
        g.beginPath();
        g.moveTo(38 + b[0] * 0.32, 56);
        g.quadraticCurveTo(38 + b[2], 56 + b[3], 38 + b[0], 56 + b[1]);
        g.stroke();
      }
      if (variant > 0) {
        const petalCol = variant === 1
          ? (isNight ? "#cad8d4" : "#fffbf0")
          : variant === 2
            ? (isNight ? "#b6aa62" : "#f4d458")
            : (isNight ? "#8f8eb8" : "#b9a6dc");
        const coreCol = isNight ? "#9d9258" : "#e3a634";
        const flowers = variant === 1
          ? [[-9, -41, 3.1], [10, -35, 2.7]]
          : variant === 2
            ? [[-5, -43, 3.0], [14, -33, 2.6]]
            : [[-12, -37, 2.8], [5, -41, 2.9]];
        for (let i = 0; i < flowers.length; i++) {
          const f = flowers[i];
          g.fillStyle = petalCol;
          g.beginPath();
          g.arc(38 + f[0], 56 + f[1], f[2], 0, Math.PI * 2);
          g.fill();
          g.fillStyle = coreCol;
          g.beginPath();
          g.arc(38 + f[0], 56 + f[1], f[2] * 0.42, 0, Math.PI * 2);
          g.fill();
        }
      }
      return c;
    }
    const grassSpritesDay = [0, 1, 2, 3].map((v) => makeGrassTuftSprite(v, false));
    const grassSpritesNight = [0, 1, 2, 3].map((v) => makeGrassTuftSprite(v, true));

    // Pre-baked calligraphic Chinese ink-wash reed / wild-orchid grass tufts for shanshui skin
    function makeShanshuiGrassSprite(variant, isNight) {
      if (typeof document === "undefined") return null;
      const c = document.createElement("canvas");
      c.width = 76;
      c.height = 58;
      const g = c.getContext("2d");
      const inkCol = isNight ? "rgba(38, 64, 58, 0.72)" : "rgba(74, 96, 66, 0.62)";
      const midCol = isNight ? "rgba(54, 88, 76, 0.68)" : "rgba(104, 128, 84, 0.60)";
      const washCol = isNight ? "rgba(74, 110, 96, 0.64)" : "rgba(132, 152, 98, 0.56)";
      const blades = [
        [-16, -20, -22, -9,  1.5, inkCol],
        [-9,  -31, -13, -15, 1.7, midCol],
        [-2,  -37, -5,  -19, 1.8, washCol],
        [5,   -33, 9,   -17, 1.6, midCol],
        [13,  -26, 18,  -12, 1.5, washCol],
        [1,   -24, 0,   -12, 1.4, inkCol],
      ];
      g.lineCap = "round";
      for (let i = 0; i < blades.length; i++) {
        const b = blades[i];
        g.strokeStyle = b[5];
        g.lineWidth = b[4];
        g.beginPath();
        g.moveTo(38 + b[0] * 0.30, 56);
        g.quadraticCurveTo(38 + b[2], 56 + b[3], 38 + b[0], 56 + b[1]);
        g.stroke();
      }
      if (variant > 0) {
        const dotCol = variant === 1
          ? (isNight ? "rgba(214, 218, 206, 0.62)" : "rgba(248, 242, 224, 0.78)")
          : variant === 2
            ? (isNight ? "rgba(182, 168, 118, 0.58)" : "rgba(210, 180, 102, 0.72)")
            : (isNight ? "rgba(128, 152, 164, 0.58)" : "rgba(148, 170, 180, 0.68)");
        const pts = [[-7, -32, 2.0], [8, -28, 1.8]];
        g.fillStyle = dotCol;
        for (let i = 0; i < pts.length; i++) {
          g.beginPath();
          g.arc(38 + pts[i][0], 56 + pts[i][1], pts[i][2], 0, Math.PI * 2);
          g.fill();
        }
      }
      return c;
    }
    const shanshuiGrassDay = [0, 1, 2, 3].map((v) => makeShanshuiGrassSprite(v, false));
    const shanshuiGrassNight = [0, 1, 2, 3].map((v) => makeShanshuiGrassSprite(v, true));

    // Pre-baked harmonious 2D cel-shaded cartoon meadow grass & daisy tufts for cartoon-style skins
    function makeCartoonGrassSprite(variant, isNight) {
      if (typeof document === "undefined") return null;
      const c = document.createElement("canvas");
      c.width = 76;
      c.height = 58;
      const g = c.getContext("2d");
      const c1 = isNight ? "rgba(44, 102, 84, 0.72)" : "rgba(86, 168, 56, 0.76)";
      const c2 = isNight ? "rgba(58, 124, 98, 0.70)" : "rgba(116, 198, 66, 0.76)";
      const c3 = isNight ? "rgba(76, 146, 114, 0.68)" : "rgba(148, 218, 82, 0.74)";
      const blades = [
        [-15, -19, -20, -9,  2.0, c1],
        [-8,  -27, -12, -14, 2.2, c2],
        [-1,  -32, -3,  -17, 2.3, c3],
        [6,   -28, 10,  -15, 2.1, c2],
        [14,  -21, 18,  -10, 1.9, c1],
      ];
      g.lineCap = "round";
      for (let i = 0; i < blades.length; i++) {
        const b = blades[i];
        g.strokeStyle = b[5];
        g.lineWidth = b[4];
        g.beginPath();
        g.moveTo(38 + b[0] * 0.28, 56);
        g.quadraticCurveTo(38 + b[2], 56 + b[3], 38 + b[0], 56 + b[1]);
        g.stroke();
      }
      if (variant > 0) {
        const petal = variant === 1 ? (isNight ? "rgba(216, 233, 255, 0.78)" : "rgba(255, 255, 255, 0.90)")
          : variant === 2 ? (isNight ? "rgba(232, 207, 114, 0.76)" : "rgba(255, 224, 86, 0.90)")
          : (isNight ? "rgba(240, 166, 196, 0.72)" : "rgba(255, 164, 196, 0.86)");
        const fx = variant === 2 ? 45 : 31;
        const fy = variant === 2 ? 29 : 26;
        g.fillStyle = petal;
        for (let p = 0; p < 5; p++) {
          const a = (p / 5) * Math.PI * 2;
          g.beginPath();
          g.arc(fx + Math.cos(a) * 2.6, fy + Math.sin(a) * 2.6, 1.8, 0, Math.PI * 2);
          g.fill();
        }
        g.fillStyle = isNight ? "rgba(229, 184, 66, 0.82)" : "rgba(255, 190, 46, 0.92)";
        g.beginPath();
        g.arc(fx, fy, 1.7, 0, Math.PI * 2);
        g.fill();
      }
      return c;
    }
    const cartoonGrassDay = [0, 1, 2, 3].map((v) => makeCartoonGrassSprite(v, false));
    const cartoonGrassNight = [0, 1, 2, 3].map((v) => makeCartoonGrassSprite(v, true));

    // Deterministic grass/wildflower tuft placement (clear of dirt road, barn, and trough; rich phase stagger)
    const GRASS_TUFTS = [
      // Mid-hillside & upper meadow (drawn beneath sheep)
      { x: 1060, y: 492, scale: 0.56, kind: 1, phase: 0.4, freqMul: 0.94, leanMul: 0.85 },
      { x: 1188, y: 520, scale: 0.60, kind: 2, phase: 1.5, freqMul: 1.06, leanMul: 0.90 },
      { x: 1412, y: 556, scale: 0.64, kind: 0, phase: 2.7, freqMul: 0.90, leanMul: 0.92 },
      { x: 965,  y: 618, scale: 0.68, kind: 3, phase: 3.8, freqMul: 1.08, leanMul: 0.95 },
      { x: 1290, y: 632, scale: 0.72, kind: 1, phase: 5.0, freqMul: 0.96, leanMul: 0.96 },
      { x: 1485, y: 696, scale: 0.76, kind: 0, phase: 1.1, freqMul: 1.04, leanMul: 1.00 },
      { x: 640,  y: 742, scale: 0.78, kind: 2, phase: 2.3, freqMul: 0.92, leanMul: 1.00 },
      { x: 1140, y: 760, scale: 0.82, kind: 1, phase: 3.6, freqMul: 1.10, leanMul: 1.02 },
      { x: 890,  y: 816, scale: 0.86, kind: 0, phase: 4.9, freqMul: 0.95, leanMul: 1.04 },
      { x: 1365, y: 830, scale: 0.88, kind: 3, phase: 0.8, freqMul: 1.05, leanMul: 1.05 },
      { x: 1580, y: 806, scale: 0.86, kind: 1, phase: 2.0, freqMul: 0.98, leanMul: 1.04 },
      { x: 470,  y: 896, scale: 0.92, kind: 2, phase: 3.1, freqMul: 1.07, leanMul: 1.06 },
      { x: 755,  y: 904, scale: 0.94, kind: 1, phase: 4.4, freqMul: 0.91, leanMul: 1.08 },
      { x: 1035, y: 898, scale: 0.94, kind: 0, phase: 5.6, freqMul: 1.03, leanMul: 1.08 },
      { x: 1265, y: 912, scale: 0.96, kind: 2, phase: 1.3, freqMul: 0.97, leanMul: 1.10 },
      { x: 1505, y: 918, scale: 0.98, kind: 3, phase: 2.6, freqMul: 1.09, leanMul: 1.10 },
      // Foreground bottom edge (y >= 955, drawn after sheep for lush 2.5D foreground depth)
      { x: 112,  y: 1032, scale: 1.24, kind: 1, phase: 0.2, freqMul: 1.02, leanMul: 1.16 },
      { x: 248,  y: 1054, scale: 1.28, kind: 2, phase: 1.4, freqMul: 0.93, leanMul: 1.18 },
      { x: 392,  y: 1044, scale: 1.18, kind: 0, phase: 2.8, freqMul: 1.08, leanMul: 1.15 },
      { x: 545,  y: 1062, scale: 1.26, kind: 3, phase: 4.0, freqMul: 0.96, leanMul: 1.18 },
      { x: 695,  y: 1048, scale: 1.16, kind: 1, phase: 5.2, freqMul: 1.05, leanMul: 1.14 },
      { x: 865,  y: 1066, scale: 1.24, kind: 0, phase: 0.9, freqMul: 0.92, leanMul: 1.18 },
      { x: 1018, y: 1052, scale: 1.20, kind: 2, phase: 2.1, freqMul: 1.09, leanMul: 1.16 },
      { x: 1185, y: 1064, scale: 1.26, kind: 1, phase: 3.4, freqMul: 0.95, leanMul: 1.18 },
      { x: 1348, y: 1056, scale: 1.22, kind: 3, phase: 4.7, freqMul: 1.04, leanMul: 1.16 },
      { x: 1510, y: 1062, scale: 1.28, kind: 1, phase: 5.9, freqMul: 0.97, leanMul: 1.20 },
      { x: 1665, y: 1048, scale: 1.22, kind: 2, phase: 1.6, freqMul: 1.06, leanMul: 1.16 },
      { x: 1815, y: 1058, scale: 1.26, kind: 0, phase: 2.9, freqMul: 0.94, leanMul: 1.18 },
    ];

    // Pre-baked root-anchored feathered tree canopy patches (extracted once from backdrop-day/night)
    const TREE_CANOPIES = [
      { id: "left-top-bough",  x: 18,   y: 0,   w: 460, h: 210, pivotX: 110,  pivotY: 205,  phase: 0.4, freqMul: 0.92, ampMul: 1.05 },
      { id: "left-bush",       x: 0,    y: 245, w: 215, h: 355, pivotX: 78,   pivotY: 590,  phase: 1.7, freqMul: 1.12, ampMul: 1.10 },
      { id: "left-pine",       x: 155,  y: 120, w: 145, h: 290, pivotX: 228,  pivotY: 405,  phase: 2.9, freqMul: 0.85, ampMul: 0.78 },
      { id: "mid-oak",         x: 615,  y: 240, w: 170, h: 215, pivotX: 695,  pivotY: 450,  phase: 4.1, freqMul: 0.96, ampMul: 0.84 },
      { id: "right-oak",       x: 1455, y: 125, w: 295, h: 320, pivotX: 1605, pivotY: 440,  phase: 0.9, freqMul: 0.88, ampMul: 1.00 },
      { id: "right-top-bough", x: 1510, y: 0,   w: 410, h: 240, pivotX: 1855, pivotY: 235,  phase: 2.3, freqMul: 0.95, ampMul: 1.05 },
      { id: "right-fg-shrub",  x: 1680, y: 825, w: 240, h: 255, pivotX: 1815, pivotY: 1075, phase: 3.5, freqMul: 1.18, ampMul: 1.15 },
    ];
    let treeCanopySpritesDay = null;
    let treeCanopySpritesNight = null;
    let treeCanopyDayRev = -1;
    let treeCanopyNightRev = -1;

    function buildTreeCanopySprites(bgImg) {
      if (typeof document === "undefined" || !bgImg || !bgImg.naturalWidth) return null;
      const sxScale = bgImg.naturalWidth / 1920;
      const syScale = bgImg.naturalHeight / 1080;
      const list = [];
      for (let i = 0; i < TREE_CANOPIES.length; i++) {
        const c = TREE_CANOPIES[i];
        const off = document.createElement("canvas");
        off.width = c.w;
        off.height = c.h;
        const octx = off.getContext("2d");
        octx.drawImage(
          bgImg,
          c.x * sxScale,
          c.y * syScale,
          c.w * sxScale,
          c.h * syScale,
          0,
          0,
          c.w,
          c.h
        );
        // Soft elliptical radial feather mask so moving canopy blends seamlessly into painted backdrop
        octx.globalCompositeOperation = "destination-in";
        octx.save();
        octx.translate(c.w * 0.5, c.h * 0.5);
        octx.scale(1, c.h / c.w);
        const rad = c.w * 0.5;
        const mask = octx.createRadialGradient(0, 0, rad * 0.38, 0, 0, rad);
        mask.addColorStop(0, "rgba(0,0,0,0.92)");
        mask.addColorStop(0.66, "rgba(0,0,0,0.62)");
        mask.addColorStop(1, "rgba(0,0,0,0)");
        octx.fillStyle = mask;
        octx.fillRect(-rad, -rad, rad * 2, rad * 2);
        octx.restore();
        octx.globalCompositeOperation = "source-over";
        list.push(off);
      }
      return list;
    }

    function ensureTreeCanopySprites(isNight) {
      const bgImg = assets.getImage(isNight ? "backdrop-night" : "backdrop-day");
      if (!bgImg) return null;
      if (isNight) {
        if (!treeCanopySpritesNight || treeCanopyNightRev !== backdropImgRev) {
          treeCanopySpritesNight = buildTreeCanopySprites(bgImg);
          treeCanopyNightRev = backdropImgRev;
        }
        return treeCanopySpritesNight;
      }
      if (!treeCanopySpritesDay || treeCanopyDayRev !== backdropImgRev) {
        treeCanopySpritesDay = buildTreeCanopySprites(bgImg);
        treeCanopyDayRev = backdropImgRev;
      }
      return treeCanopySpritesDay;
    }

    // Pre-baked multi-variant painterly watercolor cloud sprites (4 organic shapes x 6 weather/time palettes)
    // Lazy-cached once per palette mode: zero hard outlines, zero overlapping dark rings, zero per-frame gradients!
    const CLOUD_PALETTES = {
      day:      { rim: [255, 253, 245], body: [244, 247, 244], shade: [194, 212, 224] },
      dawn:     { rim: [255, 238, 224], body: [248, 212, 198], shade: [180, 178, 206] },
      dusk:     { rim: [255, 226, 178], body: [246, 188, 148], shade: [164, 140, 168] },
      overcast: { rim: [232, 238, 244], body: [198, 208, 218], shade: [152, 166, 182] },
      storm:    { rim: [192, 204, 216], body: [138, 152, 168], shade: [94, 108, 126] },
      night:    { rim: [188, 214, 244], body: [112, 146, 188], shade: [58, 86, 126] },
    };
    const CLOUD_SHAPES = [
      // Variant 0: Asymmetric sunlit meadow cumulus (taller left-center crown, soft trailing right tail)
      {
        base: [
          [92, 82, 68, 22], [164, 80, 96, 26], [238, 84, 72, 20], [134, 74, 76, 24], [202, 76, 70, 22],
        ],
        body: [
          [78, 76, 52, 24], [122, 58, 62, 34], [156, 46, 54, 34], [198, 58, 56, 30],
          [242, 70, 50, 22], [282, 80, 38, 16], [104, 72, 46, 22], [178, 68, 66, 24],
        ],
        rim: [
          [116, 48, 42, 22], [150, 36, 44, 24], [188, 48, 38, 20], [82, 64, 32, 16], [228, 60, 32, 15],
        ],
      },
      // Variant 1: Broad horizon cumulus bank (sits naturally behind distant mountain ridges)
      {
        base: [
          [82, 86, 68, 20], [154, 84, 92, 24], [228, 84, 92, 24], [292, 88, 58, 18], [188, 78, 118, 22],
        ],
        body: [
          [74, 78, 48, 22], [116, 66, 54, 28], [164, 58, 62, 30], [216, 62, 58, 28],
          [264, 68, 52, 24], [304, 80, 36, 16], [142, 74, 64, 22], [238, 74, 60, 22],
        ],
        rim: [
          [110, 58, 36, 18], [158, 48, 44, 21], [210, 52, 40, 19], [256, 58, 34, 16],
        ],
      },
      // Variant 2: High-altitude stretched watercolor cirrus/altostratus veil
      {
        base: [
          [96, 74, 76, 14], [180, 72, 108, 16], [264, 76, 72, 13],
        ],
        body: [
          [70, 72, 56, 13], [126, 64, 68, 17], [184, 60, 74, 18], [240, 66, 66, 16], [294, 74, 48, 12],
        ],
        rim: [
          [120, 58, 48, 12], [176, 52, 54, 14], [230, 58, 46, 12],
        ],
      },
      // Variant 3: Soft compact billowing puff cluster (asymmetric right-rising peak)
      {
        base: [
          [104, 84, 62, 20], [176, 82, 84, 24], [244, 84, 64, 20], [192, 74, 72, 22],
        ],
        body: [
          [92, 76, 46, 20], [138, 66, 52, 28], [184, 54, 58, 32], [224, 46, 52, 32],
          [262, 66, 46, 24], [160, 72, 58, 22], [214, 68, 54, 24],
        ],
        rim: [
          [134, 56, 34, 18], [178, 44, 40, 22], [218, 36, 38, 22], [252, 56, 30, 16],
        ],
      },
    ];
    const cloudSpriteBank = new Map();

    const INK_CLOUD_PALETTES = {
      day:      { rim: [255, 254, 249], body: [249, 247, 239], shade: [132, 158, 162] },
      dawn:     { rim: [255, 242, 228], body: [244, 218, 202], shade: [148, 154, 172] },
      dusk:     { rim: [254, 230, 192], body: [236, 194, 158], shade: [136, 126, 144] },
      overcast: { rim: [236, 236, 230], body: [186, 194, 196], shade: [118, 134, 142] },
      storm:    { rim: [184, 192, 198], body: [118, 134, 146], shade: [70, 86, 102] },
      night:    { rim: [194, 216, 236], body: [110, 140, 172], shade: [52, 74, 104] },
    };
    // Elongated poetic horizontal scroll-painting mist ribbons for shanshui skin
    const INK_CLOUD_SHAPES = [
      {
        base: [[82, 74, 80, 16], [176, 76, 118, 18], [268, 78, 78, 15]],
        body: [[66, 68, 62, 14], [132, 60, 82, 20], [202, 56, 86, 20], [274, 66, 68, 15], [312, 74, 44, 11]],
        rim:  [[124, 54, 54, 12], [192, 50, 62, 13], [254, 58, 48, 11]],
      },
      {
        base: [[96, 80, 92, 15], [196, 80, 126, 17], [286, 82, 68, 13]],
        body: [[84, 74, 68, 14], [156, 66, 88, 18], [234, 68, 86, 17], [294, 74, 54, 12]],
        rim:  [[148, 60, 62, 11], [224, 62, 58, 11]],
      },
      {
        base: [[90, 68, 86, 11], [186, 66, 122, 12], [278, 70, 76, 10]],
        body: [[68, 64, 64, 10], [142, 58, 88, 13], [220, 60, 90, 13], [292, 66, 56, 9]],
        rim:  [[136, 54, 58, 9], [212, 54, 60, 9]],
      },
      {
        base: [[102, 78, 76, 16], [190, 74, 102, 19], [264, 78, 72, 15]],
        body: [[88, 72, 58, 15], [152, 62, 74, 19], [218, 54, 76, 21], [278, 68, 56, 14]],
        rim:  [[146, 56, 48, 12], [212, 48, 54, 13], [264, 60, 42, 10]],
      },
    ];

    function makePainterlyCloudSprite(mode, variantIdx, style) {
      if (typeof document === "undefined") return null;
      const isInk = style === "ink";
      const shapes = isInk ? INK_CLOUD_SHAPES : CLOUD_SHAPES;
      const palettes = isInk ? INK_CLOUD_PALETTES : CLOUD_PALETTES;
      const vIdx = ((variantIdx || 0) % shapes.length + shapes.length) % shapes.length;
      const pal = palettes[mode] || palettes.day;
      const shape = shapes[vIdx];
      const c = document.createElement("canvas");
      c.width = 360;
      c.height = 124;
      const g = c.getContext("2d");

      const drawWashPuff = (px, py, rx, ry, rgb, peakA) => {
        g.save();
        g.translate(px, py);
        g.scale(1, ry / rx);
        const grad = g.createRadialGradient(0, 0, rx * 0.05, 0, 0, rx);
        grad.addColorStop(0, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${peakA.toFixed(3)})`);
        grad.addColorStop(0.42, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${(peakA * 0.72).toFixed(3)})`);
        grad.addColorStop(0.75, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${(peakA * 0.24).toFixed(3)})`);
        grad.addColorStop(1, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},0)`);
        g.fillStyle = grad;
        g.beginPath();
        g.arc(0, 0, rx, 0, Math.PI * 2);
        g.fill();
        g.restore();
      };

      // Pass 1: Soft cool underside wash (gentle volume, zero dark outline)
      for (let i = 0; i < shape.base.length; i++) {
        const [px, py, rx, ry] = shape.base[i];
        drawWashPuff(px + 2, py + 5, rx * 1.12, ry * 1.08, pal.shade, isInk ? 0.36 : 0.26);
      }
      // Pass 2: Luminous midtone body lobes
      for (let i = 0; i < shape.body.length; i++) {
        const [px, py, rx, ry] = shape.body[i];
        drawWashPuff(px, py, rx, ry, pal.body, isInk ? 0.44 : 0.42);
      }
      // Pass 3: Directional upper-left sunlit / moonlit crown highlights
      for (let i = 0; i < shape.rim.length; i++) {
        const [px, py, rx, ry] = shape.rim[i];
        drawWashPuff(px - 3, py - 2, rx, ry, pal.rim, isInk ? 0.56 : 0.46);
      }
      // Pass 4: Atmospheric horizon base melt (softly dissolves bottom edge into sky haze)
      g.save();
      g.globalCompositeOperation = "destination-out";
      const fadeG = g.createLinearGradient(0, 86, 0, 122);
      fadeG.addColorStop(0, "rgba(0,0,0,0)");
      fadeG.addColorStop(0.65, "rgba(0,0,0,0.45)");
      fadeG.addColorStop(1, "rgba(0,0,0,0.96)");
      g.fillStyle = fadeG;
      g.fillRect(0, 86, c.width, 38);
      g.restore();

      return c;
    }

    const CARTOON_CLOUD_PALETTES = {
      day:      { body: "#ffffff", shade: "#d8f0ff", stroke: "rgba(92, 166, 218, 0.56)" },
      dawn:     { body: "#fff4eb", shade: "#ffd5c4", stroke: "rgba(182, 128, 134, 0.48)" },
      dusk:     { body: "#ffedd6", shade: "#f4bd96", stroke: "rgba(176, 114, 96, 0.48)" },
      overcast: { body: "#eef3f8", shade: "#c5d4e2", stroke: "rgba(116, 138, 162, 0.50)" },
      storm:    { body: "#c4d0dc", shade: "#8b9db0", stroke: "rgba(74, 90, 110, 0.52)" },
      night:    { body: "rgba(164, 198, 236, 0.88)", shade: "rgba(102, 136, 184, 0.85)", stroke: "rgba(74, 108, 158, 0.45)" },
    };
    const CARTOON_CLOUD_SHAPES = [
      // Plump fluffy 2D cel-shaded anime cumulus cloud variants
      [
        [98, 76, 42, 26], [148, 60, 50, 34], [208, 58, 52, 36], [262, 74, 42, 26],
        [178, 78, 86, 22],
      ],
      [
        [106, 78, 38, 24], [156, 56, 54, 38], [218, 64, 46, 30], [266, 78, 36, 22],
        [182, 80, 82, 20],
      ],
      [
        [114, 76, 34, 22], [164, 62, 46, 30], [214, 58, 44, 30], [254, 74, 34, 22],
        [184, 78, 72, 18],
      ],
      [
        [92, 78, 38, 22], [142, 66, 46, 28], [198, 56, 52, 34], [252, 68, 44, 26], [286, 78, 30, 18],
        [188, 80, 96, 19],
      ],
    ];

    function makeCartoonCloudSprite(mode, variantIdx) {
      if (typeof document === "undefined") return null;
      const pal = CARTOON_CLOUD_PALETTES[mode] || CARTOON_CLOUD_PALETTES.day;
      const vIdx = ((variantIdx || 0) % CARTOON_CLOUD_SHAPES.length + CARTOON_CLOUD_SHAPES.length) % CARTOON_CLOUD_SHAPES.length;
      const puffs = CARTOON_CLOUD_SHAPES[vIdx];
      const c = document.createElement("canvas");
      c.width = 360;
      c.height = 124;
      const g = c.getContext("2d");

      // Pass 1: Crisp soft cartoon outer outline silhouette (stroke expanded around union of puffs)
      g.fillStyle = pal.stroke;
      for (let i = 0; i < puffs.length; i++) {
        const [px, py, rx, ry] = puffs[i];
        g.beginPath();
        g.ellipse(px, py, rx + 2.4, ry + 2.4, 0, 0, Math.PI * 2);
        g.fill();
      }
      // Pass 2: Cel-shaded cool sky-blue underside shadow fill
      g.fillStyle = pal.shade;
      for (let i = 0; i < puffs.length; i++) {
        const [px, py, rx, ry] = puffs[i];
        g.beginPath();
        g.ellipse(px, py, rx, ry, 0, 0, Math.PI * 2);
        g.fill();
      }
      // Pass 3: Bright crisp sunlit cloud body offset slightly up-left for clean 2-tone cel shading
      g.fillStyle = pal.body;
      for (let i = 0; i < puffs.length; i++) {
        const [px, py, rx, ry] = puffs[i];
        g.beginPath();
        g.ellipse(px - 2, py - 5, rx * 0.94, ry * 0.86, 0, 0, Math.PI * 2);
        g.fill();
      }
      // Flatten cartoon cloud bottom softly along horizon base
      g.save();
      g.globalCompositeOperation = "destination-out";
      const cutG = g.createLinearGradient(0, 92, 0, 108);
      cutG.addColorStop(0, "rgba(0,0,0,0)");
      cutG.addColorStop(0.55, "rgba(0,0,0,0.65)");
      cutG.addColorStop(1, "rgba(0,0,0,1)");
      g.fillStyle = cutG;
      g.fillRect(0, 92, c.width, 32);
      g.restore();

      return c;
    }

    function getCloudSpriteSet(mode, style) {
      const m = CLOUD_PALETTES[mode] ? mode : "day";
      const st = style === "ink" ? "ink" : (style === "cartoon" ? "cartoon" : "watercolor");
      const key = `${st}|${m}`;
      let set = cloudSpriteBank.get(key);
      if (!set) {
        if (st === "cartoon") {
          set = CARTOON_CLOUD_SHAPES.map((_, idx) => makeCartoonCloudSprite(m, idx));
        } else {
          const shapes = st === "ink" ? INK_CLOUD_SHAPES : CLOUD_SHAPES;
          set = shapes.map((_, idx) => makePainterlyCloudSprite(m, idx, st));
        }
        cloudSpriteBank.set(key, set);
      }
      return set;
    }

    function resolveCloudPaletteMode(wState) {
      if (wState.condition === "rain" || wState.condition === "thunderstorm") return "storm";
      if (wState.nightAlpha > 0.5) return "night";
      if (wState.condition === "overcast") return "overcast";
      if (wState.period === "dawn") return "dawn";
      if (wState.period === "dusk") return "dusk";
      return "day";
    }

    // Pre-baked fine-brushstroke watercolor leafy bough sprigs (zero cartoon blobs; matches hand-painted backdrop!)
    function makeTreeBoughSprite(variant, isNight) {
      if (typeof document === "undefined") return null;
      const c = document.createElement("canvas");
      c.width = 164;
      c.height = 114;
      const g = c.getContext("2d");
      const cols = isNight
        ? ["#182f28", "#224136", "#2f5647", "#3f6c5a", "#52826f"]
        : ["#395426", "#4c6d31", "#65893d", "#80a24a", "#9cb959"];
      const twigCol = isNight ? "rgba(38, 34, 28, 0.72)" : "rgba(86, 64, 42, 0.72)";

      // Deterministic pseudo-random helper so foliage brushwork is natural & repeatable
      let seed = (variant + 1) * 9301 + (isNight ? 49297 : 233);
      const rand = () => {
        seed = (seed * 16807) % 2147483647;
        return (seed - 1) / 2147483646;
      };

      // Delicate tapering branch twig
      g.strokeStyle = twigCol;
      g.lineWidth = 2.4;
      g.lineCap = "round";
      g.beginPath();
      if (variant === 0) {
        g.moveTo(22, 16);
        g.quadraticCurveTo(72, 26, 134, 62);
        g.moveTo(64, 30);
        g.quadraticCurveTo(92, 54, 118, 76);
      } else if (variant === 1) {
        g.moveTo(142, 16);
        g.quadraticCurveTo(92, 26, 30, 62);
        g.moveTo(100, 30);
        g.quadraticCurveTo(72, 54, 46, 76);
      } else {
        g.moveTo(82, 102);
        g.quadraticCurveTo(79, 68, 82, 30);
        g.moveTo(81, 74);
        g.quadraticCurveTo(58, 56, 42, 48);
        g.moveTo(81, 68);
        g.quadraticCurveTo(106, 52, 122, 44);
      }
      g.stroke();

      // Anchor sub-clusters along twigs, filled with fine individual leaf brushstrokes
      const hubs = variant === 0
        ? [[48, 28, 22], [78, 40, 26], [112, 54, 24], [134, 66, 18], [86, 60, 20], [112, 74, 18]]
        : variant === 1
          ? [[116, 28, 22], [86, 40, 26], [52, 54, 24], [30, 66, 18], [78, 60, 20], [52, 74, 18]]
          : [[82, 34, 24], [56, 48, 22], [108, 46, 22], [82, 56, 24], [44, 62, 18], [120, 60, 18]];

      // Pass 1: soft shadowed depth leaves
      for (let h = 0; h < hubs.length; h++) {
        const [hx, hy, hr] = hubs[h];
        for (let k = 0; k < 14; k++) {
          const ang = rand() * Math.PI * 2;
          const dist = Math.pow(rand(), 0.65) * hr;
          const lx = hx + Math.cos(ang) * dist;
          const ly = hy + Math.sin(ang) * dist * 0.78;
          const rx = 5.0 + rand() * 5.2;
          const ry = 2.6 + rand() * 2.5;
          const rot = (rand() - 0.5) * 1.4;
          const colIdx = ly < hy - 4 ? (2 + Math.floor(rand() * 3)) : Math.floor(rand() * 3);
          g.fillStyle = cols[colIdx];
          g.globalAlpha = 0.68 + rand() * 0.28;
          g.beginPath();
          g.ellipse(lx, ly, rx, ry, rot, 0, Math.PI * 2);
          g.fill();
        }
      }
      g.globalAlpha = 1;
      return c;
    }
    const treeBoughsDay = [0, 1, 2].map((v) => makeTreeBoughSprite(v, false));
    const treeBoughsNight = [0, 1, 2].map((v) => makeTreeBoughSprite(v, true));

    // Pre-baked Chinese calligraphic pine-needle fans & bamboo leaf sprays for shanshui skin
    function makeShanshuiBoughSprite(variant, isNight) {
      if (typeof document === "undefined") return null;
      const c = document.createElement("canvas");
      c.width = 164;
      c.height = 114;
      const g = c.getContext("2d");
      const cols = isNight
        ? ["#162b27", "#203d36", "#2c5147", "#3d6659", "#4f7a6c"]
        : ["#2e4535", "#3f5b43", "#527051", "#68855f", "#7d996d"];
      const branchCol = isNight ? "rgba(32, 34, 32, 0.78)" : "rgba(62, 54, 44, 0.78)";

      let seed = (variant + 7) * 7919 + (isNight ? 31337 : 101);
      const rand = () => {
        seed = (seed * 16807) % 2147483647;
        return (seed - 1) / 2147483646;
      };

      g.strokeStyle = branchCol;
      g.lineCap = "round";

      if (variant === 2) {
        // Slender upright Chinese bamboo culms + calligraphic pointed bamboo leaf sprays (墨竹)
        g.lineWidth = 2.0;
        g.beginPath();
        g.moveTo(82, 106); g.quadraticCurveTo(79, 68, 84, 24);
        g.moveTo(74, 104); g.quadraticCurveTo(64, 70, 56, 36);
        g.moveTo(90, 102); g.quadraticCurveTo(102, 72, 114, 42);
        g.stroke();

        const clusters = [[82, 30], [60, 44], [108, 46], [76, 56], [96, 62], [50, 62]];
        for (let ci = 0; ci < clusters.length; ci++) {
          const [cx, cy] = clusters[ci];
          for (let k = 0; k < 5; k++) {
            const ang = -2.4 + k * 0.52 + (rand() - 0.5) * 0.25;
            const len = 14 + rand() * 11;
            const wid = 2.3 + rand() * 1.1;
            g.save();
            g.translate(cx, cy);
            g.rotate(ang);
            g.fillStyle = cols[Math.floor(rand() * cols.length)];
            g.globalAlpha = 0.72 + rand() * 0.24;
            g.beginPath();
            g.moveTo(0, 0);
            g.quadraticCurveTo(len * 0.45, -wid, len, 0);
            g.quadraticCurveTo(len * 0.45, wid, 0, 0);
            g.closePath();
            g.fill();
            g.restore();
          }
        }
      } else {
        // Gnarled Chinese pine bough + radiating pine needle fan clusters (苍松)
        g.lineWidth = 2.6;
        g.beginPath();
        if (variant === 0) {
          g.moveTo(18, 18); g.quadraticCurveTo(68, 30, 132, 54);
          g.moveTo(64, 32); g.quadraticCurveTo(96, 52, 122, 72);
        } else {
          g.moveTo(146, 18); g.quadraticCurveTo(96, 30, 32, 54);
          g.moveTo(100, 32); g.quadraticCurveTo(68, 52, 42, 72);
        }
        g.stroke();

        const fans = variant === 0
          ? [[52, 28, 22], [84, 38, 25], [116, 48, 22], [92, 56, 20], [122, 68, 18]]
          : [[112, 28, 22], [80, 38, 25], [48, 48, 22], [72, 56, 20], [42, 68, 18]];
        for (let fi = 0; fi < fans.length; fi++) {
          const [fx, fy, fr] = fans[fi];
          for (let n = 0; n < 13; n++) {
            const ang = -Math.PI * 0.92 + (n / 12) * Math.PI * 0.84 + (rand() - 0.5) * 0.08;
            const len = fr * (0.72 + rand() * 0.42);
            g.strokeStyle = cols[Math.floor(rand() * cols.length)];
            g.globalAlpha = 0.72 + rand() * 0.25;
            g.lineWidth = 1.5;
            g.beginPath();
            g.moveTo(fx, fy);
            g.lineTo(fx + Math.cos(ang) * len, fy + Math.sin(ang) * len * 0.72);
            g.stroke();
          }
        }
      }
      g.globalAlpha = 1;
      return c;
    }
    const shanshuiBoughsDay = [0, 1, 2].map((v) => makeShanshuiBoughSprite(v, false));
    const shanshuiBoughsNight = [0, 1, 2].map((v) => makeShanshuiBoughSprite(v, true));

    // Silhouette-aligned Chinese pine & bamboo boughs matching shanshui backdrop framing
    const SHANSHUI_TREE_BOUGHS = [
      // Top-left gnarled pine overhanging boughs
      { x: 108, y: 12,  scale: 1.18, variant: 0, pivotOx: 18,  pivotOy: 18,  phase: 0.3, freqMul: 0.90, ampMul: 1.10 },
      { x: 256, y: 14,  scale: 1.08, variant: 0, pivotOx: 18,  pivotOy: 18,  phase: 1.5, freqMul: 1.02, ampMul: 1.18 },
      { x: 382, y: 24,  scale: 0.92, variant: 0, pivotOx: 18,  pivotOy: 18,  phase: 2.7, freqMul: 1.12, ampMul: 1.22 },
      // Bamboo grove swaying right behind scholar's pavilion (x~670..755, y~240..390)
      { x: 678, y: 365, scale: 0.92, variant: 2, pivotOx: 82,  pivotOy: 106, phase: 0.9, freqMul: 1.18, ampMul: 1.24 },
      { x: 740, y: 382, scale: 0.86, variant: 2, pivotOx: 82,  pivotOy: 106, phase: 2.3, freqMul: 1.24, ampMul: 1.28 },
      // Left edge bamboo/shrub
      { x: 96,  y: 386, scale: 0.88, variant: 2, pivotOx: 82,  pivotOy: 106, phase: 1.6, freqMul: 1.10, ampMul: 1.06 },
      // Top-right overhanging pine boughs
      { x: 1682, y: 16, scale: 1.14, variant: 1, pivotOx: 146, pivotOy: 18,  phase: 1.8, freqMul: 1.00, ampMul: 1.16 },
      { x: 1812, y: 44, scale: 1.18, variant: 1, pivotOx: 146, pivotOy: 18,  phase: 3.1, freqMul: 0.92, ampMul: 1.12 },
      // Bottom-right ink bamboo/shrub fronds
      { x: 1806, y: 956, scale: 1.00, variant: 2, pivotOx: 82, pivotOy: 106, phase: 4.5, freqMul: 1.18, ampMul: 1.18 },
    ];

    // Silhouette-aligned leafy tree boughs (root/branch-anchored so tips visibly sway against sky & edges!)
    const TREE_BOUGHS = [
      // Top-left oak overhanging boughs (variant 0: pivot at top-left (22, 16))
      { x: 112, y: 12,  scale: 1.22, variant: 0, pivotOx: 22,  pivotOy: 16,  phase: 0.3, freqMul: 0.92, ampMul: 1.15 },
      { x: 256, y: 4,   scale: 1.14, variant: 0, pivotOx: 22,  pivotOy: 16,  phase: 1.5, freqMul: 1.06, ampMul: 1.22 },
      { x: 382, y: -4,  scale: 0.96, variant: 0, pivotOx: 22,  pivotOy: 16,  phase: 2.7, freqMul: 1.14, ampMul: 1.28 },
      // Left sapling / bush crown sprigs (variant 2: pivot at bottom-center (82, 102))
      { x: 92,  y: 355, scale: 0.95, variant: 2, pivotOx: 82,  pivotOy: 102, phase: 0.9, freqMul: 1.08, ampMul: 1.05 },
      { x: 152, y: 448, scale: 0.84, variant: 2, pivotOx: 82,  pivotOy: 102, phase: 2.2, freqMul: 1.18, ampMul: 1.12 },
      // Mid-left oak behind barn
      { x: 696, y: 318, scale: 0.82, variant: 2, pivotOx: 82,  pivotOy: 102, phase: 3.9, freqMul: 0.95, ampMul: 0.92 },
      // Right large oak crown outer silhouette boughs (high contrast against sky!)
      { x: 1538, y: 235, scale: 0.96, variant: 2, pivotOx: 82,  pivotOy: 102, phase: 1.1, freqMul: 0.90, ampMul: 1.08 },
      { x: 1618, y: 196, scale: 1.08, variant: 2, pivotOx: 82,  pivotOy: 102, phase: 2.4, freqMul: 0.98, ampMul: 1.16 },
      { x: 1694, y: 256, scale: 0.94, variant: 2, pivotOx: 82,  pivotOy: 102, phase: 3.7, freqMul: 1.05, ampMul: 1.12 },
      // Top-right overhanging boughs (variant 1: pivot at top-right (142, 16))
      { x: 1678, y: 10,  scale: 1.16, variant: 1, pivotOx: 142, pivotOy: 16,  phase: 1.8, freqMul: 1.04, ampMul: 1.22 },
      { x: 1812, y: 42,  scale: 1.22, variant: 1, pivotOx: 142, pivotOy: 16,  phase: 3.1, freqMul: 0.94, ampMul: 1.15 },
      // Bottom-right foreground shrub fronds
      { x: 1806, y: 952, scale: 1.05, variant: 2, pivotOx: 82,  pivotOy: 102, phase: 4.5, freqMul: 1.16, ampMul: 1.18 },
    ];

    // Atmospheric sky & weather layer state (deterministic, zero per-frame allocations)
    let cloudDriftClock = 0;
    let lastCloudDir = 1;
    let lastFirstCloudX = 0;
    let lastVisibleCloudCount = 0;
    let lastTreeSampleAngleDeg = 0;
    let lastVisibleTreeBoughCount = 0;
    let lightningFlash = 0;
    let lightningNextAt = 4.5;
    // Multi-depth parallax sky clouds: far horizon banks tuck naturally BEHIND distant mountain ridges,
    // while upper cumulus & wispy veils glide calmly across the open sky and behind oak/pine silhouettes.
    const SKY_CLOUDS = [
      // Far horizon ridge banks (low altitude, slow atmospheric parallax, bottom tucked behind mountains)
      { x: 540,  y: 256, w: 460, h: 146, speed: 7.4,  minCover: 0.08, alpha: 0.76, variant: 1 },
      { x: 1220, y: 244, w: 440, h: 138, speed: 6.8,  minCover: 0.12, alpha: 0.72, variant: 3 },
      { x: 1860, y: 264, w: 480, h: 148, speed: 7.9,  minCover: 0.34, alpha: 0.78, variant: 1 },
      // Mid-sky billowing cumulus
      { x: 340,  y: 158, w: 360, h: 126, speed: 11.4, minCover: 0.10, alpha: 0.80, variant: 0 },
      { x: 1080, y: 128, w: 390, h: 134, speed: 10.2, minCover: 0.14, alpha: 0.82, variant: 3 },
      { x: 1680, y: 166, w: 370, h: 124, speed: 12.1, minCover: 0.38, alpha: 0.80, variant: 0 },
      // High-altitude airy watercolor wisps & overcast fill
      { x: 760,  y: 78,  w: 360, h: 92,  speed: 14.8, minCover: 0.18, alpha: 0.62, variant: 2 },
      { x: 1480, y: 88,  w: 380, h: 96,  speed: 13.6, minCover: 0.48, alpha: 0.66, variant: 2 },
      { x: 140,  y: 104, w: 410, h: 132, speed: 12.8, minCover: 0.62, alpha: 0.78, variant: 1 },
    ];
    const NIGHT_STARS = [
      [118, 46, 1.3, 0.4], [244, 82, 1.1, 1.6], [342, 34, 1.5, 2.8], [478, 66, 1.0, 0.9],
      [592, 42, 1.4, 3.7], [688, 94, 1.1, 2.1], [774, 36, 1.6, 4.9], [866, 76, 1.2, 1.2],
      [958, 48, 1.3, 5.3], [1048, 96, 1.0, 0.6], [1142, 38, 1.5, 3.1], [1228, 84, 1.1, 4.2],
      [1318, 44, 1.3, 2.4], [1412, 74, 1.2, 5.7], [1484, 38, 1.0, 1.8], [1632, 52, 1.4, 3.9],
      [1724, 92, 1.2, 0.7], [1816, 46, 1.5, 2.9], [188, 136, 1.0, 4.5], [412, 124, 1.1, 1.4],
      [732, 138, 1.0, 3.4], [1012, 132, 1.2, 5.0], [1268, 128, 1.0, 2.2], [1668, 134, 1.1, 4.1],
      [1786, 124, 1.3, 0.3], [536, 114, 1.0, 2.7],
    ];
    const FOG_BANDS = [
      { x: 260,  y: 365, rx: 460, ry: 72, speed: 6.2, alpha: 0.72 },
      { x: 1080, y: 392, rx: 520, ry: 78, speed: 4.8, alpha: 0.68 },
      { x: 1680, y: 374, rx: 440, ry: 70, speed: 5.5, alpha: 0.66 },
      { x: 480,  y: 515, rx: 540, ry: 86, speed: 8.0, alpha: 0.54 },
      { x: 1380, y: 540, rx: 560, ry: 90, speed: 6.8, alpha: 0.50 },
    ];

    // LRU offscreen bitmap caches for plaques, topic/Collie pills, and speech bubbles (0 per-frame shadowBlur / measureText!)
    const UI_CACHE_SCALE = 2;
    const plaqueCache = new Map();
    const pillCache = new Map();
    const bubbleCache = new Map();
    let plaqueCacheHits = 0;
    let plaqueCacheBuilds = 0;
    let pillCacheHits = 0;
    let pillCacheBuilds = 0;

    function lruSet(map, key, val, maxEntries) {
      if (map.size >= maxEntries) {
        const oldest = map.keys().next().value;
        map.delete(oldest);
      }
      map.set(key, val);
    }

    // Real per-frame JS timing ring buffer (120 frames, 0 allocation)
    const TIMING_CAP = 120;
    const timingUpdate = new Float32Array(TIMING_CAP);
    const timingRender = new Float32Array(TIMING_CAP);
    const timingTotal = new Float32Array(TIMING_CAP);
    let timingHead = 0;
    let timingCount = 0;
    let lastUpdateMs = 0;
    let lastRenderMs = 0;

    function recordFrameTiming(uMs, rMs) {
      lastUpdateMs = uMs;
      lastRenderMs = rMs;
      timingUpdate[timingHead] = uMs;
      timingRender[timingHead] = rMs;
      timingTotal[timingHead] = uMs + rMs;
      timingHead = (timingHead + 1) % TIMING_CAP;
      if (timingCount < TIMING_CAP) timingCount++;
    }

    function summarizeTiming(buf) {
      if (timingCount === 0) return { avg: 0, p95: 0, p99: 0 };
      const tmp = Array.from(buf.subarray(0, timingCount)).sort((a, b) => a - b);
      let sum = 0;
      for (let i = 0; i < tmp.length; i++) sum += tmp[i];
      return {
        avg: Number((sum / tmp.length).toFixed(3)),
        p95: Number(tmp[Math.min(tmp.length - 1, Math.floor((tmp.length - 1) * 0.95))].toFixed(3)),
        p99: Number(tmp[Math.min(tmp.length - 1, Math.floor((tmp.length - 1) * 0.99))].toFixed(3)),
      };
    }

    // Cached weather context & entity lists (avoids per-frame Date/Math.max/Array.filter!)
    let cachedHour = new Date().getHours();
    let cachedHourAt = performance.now();
    let cachedFirepower = 0;
    const weatherCtx = { theme: "light", firepowerRatio: 0, hour: cachedHour };
    let attnSheepNodes = [];
    let workingSheepNodes = [];

    // Living pasture interactive states: Whistle Rally + Petting + Completion Stars + Pulse Focus + Live Collie Choreography
    let whistleRally = null; // { active, originX, originY, duration, elapsed, remaining }
    let collieRouterTopicKey = null; // user just sent message to this topic -> Collie sprints there!
    let collieRouterUntil = 0;
    let collieBriefEvent = null;     // { kind: "start"|"complete", topicKey, x, y, until, hopped } (~2.5s brief interaction)
    let collieMode = "home";
    const entityBubbles = new Map(); // "collie" | topicKey -> { text, until, accent }
    const entityHops = new Map();    // "collie" | topicKey -> { elapsed, duration, height }
    const prevTopicStates = new Map(); // topicKey -> { state, latestAt } for completion golden stars
    let notifyOnlyOnTaskFinish = false;
    let pulseHighlight = null;       // { kind, id, until, color }
    const placedBubbles = [];        // pooled per frame
    const pendingPills = [];         // pooled per frame
    const renderEntities = [];       // pooled Y-sort structs { kind, y, ref }
    const machineCampPlaques = [];   // pooled per frame
    let lastRenderedPillRects = [];
    let lastEcoWeatherId = "";

    // Pointer state
    let dragging = false;
    let dragStart = { x: 0, y: 0, tx: 0, ty: 0, moved: false };
    let lastClickAt = 0;
    let lastClickId = "";

    function reportStats(scale, tier) {
      if (!onStats) return;
      const zoomPct = Math.round(scale * 100);
      if (zoomPct !== lastReportedZoom || tier !== lastReportedTier) {
        lastReportedZoom = zoomPct;
        lastReportedTier = tier;
        onStats({ scale, tier });
      }
    }

    function invalidateBackdropCache() {
      worldBackdropCacheKey = "";
      backdropCacheKey = "";
      minimapBgKey = "";
      skyFgCacheReady = false;
      backdropCacheInvalidations++;
    }

    function isInputPaused(now) {
      const t = now ?? performance.now();
      if (typeof document !== "undefined" && isTextInputElement(document.activeElement)) return true;
      return t < typingCooldownUntil;
    }

    function pauseForInput() {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      // If theme/weather was mid-crossfade when user focused input, snap immediately so backdrop never freezes halfway!
      if (weather.getState().transitioning) {
        weather.snap(getWeatherContext());
        invalidateBackdropCache();
        drawFrame();
      }
      currentTier = "0fps (输入静默)";
      reportStats(camera.state.scale, currentTier);
    }

    function scheduleInputResume() {
      if (inputResumeTimer) {
        clearTimeout(inputResumeTimer);
        inputResumeTimer = 0;
      }
      const remaining = typingCooldownUntil - performance.now();
      const wait = remaining > 0 ? Math.ceil(remaining) + 20 : 20;
      inputResumeTimer = setTimeout(() => {
        inputResumeTimer = 0;
        if (document.hidden) return;
        if (isTextInputElement(document.activeElement)) return;
        if (performance.now() < typingCooldownUntil) {
          scheduleInputResume();
          return;
        }
        if (needsContinuousAnim() || !camera.isSettled() || performance.now() < highFpsUntil) {
          lastFrameAt = 0;
          schedule();
        } else {
          renderOnce();
        }
      }, wait);
    }

    const assets = SpritesMod.createAssetBank((key) => {
      if (
        key === "__skin__" ||
        key === "backdrop-day" ||
        key === "backdrop-night" ||
        key === "backdrop-fg-mask-day" ||
        key === "backdrop-fg-mask-night"
      ) {
        backdropImgRev++;
        invalidateBackdropCache();
      }
      renderOnce();
    }, skinId);

    function getSkinScene() {
      const cfg = (assets && typeof assets.getSkinConfig === "function")
        ? assets.getSkinConfig()
        : (SpritesMod && typeof SpritesMod.getSkinConfig === "function" ? SpritesMod.getSkinConfig(skinId) : null);
      return (cfg && cfg.scene) || null;
    }

    function getActiveLandmarks() {
      const lmOverride = getSkinScene()?.landmarks;
      if (lmOverride && typeof LayoutMod.resolveLandmarks === "function") {
        const resolved = LayoutMod.resolveLandmarks(lmOverride);
        return {
          silo: resolved.silo,
          trough: resolved.trough,
          windmill: resolved.windmill,
          barn: resolved.barn,
          mailbox: layout?.mailbox
            ? { ...layout.mailbox, ...resolved.mailbox }
            : resolved.mailbox,
        };
      }
      return {
        silo: layout?.silo || LayoutMod.LANDMARKS.silo,
        trough: layout?.trough || LayoutMod.LANDMARKS.trough,
        windmill: layout?.windmill || LayoutMod.LANDMARKS.windmill,
        barn: layout?.barn || LayoutMod.LANDMARKS.barn,
        mailbox: layout?.mailbox || LayoutMod.LANDMARKS.mailbox,
      };
    }

    function collectSkinSyncTopicKeys(extraKeys) {
      const keySet = new Set();
      const addList = (arr) => {
        if (!Array.isArray(arr)) return;
        for (let i = 0; i < arr.length; i++) {
          const item = arr[i];
          const k = item && typeof item === "object" ? item.key : item;
          if (k) keySet.add(String(k));
        }
      };
      if (model) {
        addList(model.allPens);
        addList(model.meadowTopics);
        addList(model.topics);
      }
      if (layout && Array.isArray(layout.sheepNodes)) {
        addList(layout.sheepNodes);
      }
      if (extraKeys) {
        for (const k of extraKeys) {
          if (k) keySet.add(String(k));
        }
      }
      return Array.from(keySet);
    }

    function setSkin(nextSkinId, opts) {
      const resolved = SpritesMod && typeof SpritesMod.resolveSkinId === "function"
        ? SpritesMod.resolveSkinId(nextSkinId)
        : (nextSkinId || "pasture");
      const force = Boolean(opts && opts.force);
      if (!force && resolved === skinId) return skinId;
      skinId = resolved;
      plaqueCache.clear();
      pillCache.clear();
      bubbleCache.clear();
      treeCanopySpritesDay = null;
      treeCanopySpritesNight = null;
      treeCanopyDayRev = -1;
      treeCanopyNightRev = -1;
      if (SpritesMod && typeof SpritesMod.syncSkinSheepCharacters === "function") {
        const allKeys = collectSkinSyncTopicKeys();
        if (allKeys.length) SpritesMod.syncSkinSheepCharacters(skinId, allKeys);
      }
      if (assets && typeof assets.setSkin === "function") {
        assets.setSkin(skinId, { force });
      }
      backdropImgRev++;
      invalidateBackdropCache();
      // Force an immediate synchronous paint (even during 0fps input pause or eco mode) for zero-lag hot-swap!
      drawFrame();
      if (!isInputPaused()) renderOnce();
      return skinId;
    }

    function bumpHighFps(ms) {
      highFpsUntil = Math.max(highFpsUntil, performance.now() + (ms || 1100));
      schedule();
    }

    function refreshFirepowerRatio() {
      const hours = model?.tokens?.hourlyTurns;
      if (!Array.isArray(hours) || !hours.length) {
        cachedFirepower = 0;
        return;
      }
      let maxH = 1;
      for (let i = 0; i < hours.length; i++) {
        const v = Number(hours[i] || 0);
        if (v > maxH) maxH = v;
      }
      const cur = Number(hours[cachedHour] || 0);
      cachedFirepower = clamp(cur / maxH, 0, 1);
    }

    function getWeatherContext() {
      const now = performance.now();
      if (now - cachedHourAt > 15000) {
        cachedHour = new Date().getHours();
        cachedHourAt = now;
        refreshFirepowerRatio();
      }
      weatherCtx.theme = theme;
      weatherCtx.firepowerRatio = cachedFirepower;
      weatherCtx.hour = cachedHour;
      return weatherCtx;
    }

    function spawnParticle(kind, x, y, vx, vy, maxLife, color, r) {
      if (!effectsEnabled) return;
      for (let i = 0; i < MAX_PARTICLES; i++) {
        const p = particles[i];
        if (!p.active) {
          p.active = true;
          p.kind = kind;
          p.x = x;
          p.y = y;
          p.vx = vx;
          p.vy = vy;
          p.life = 0;
          p.maxLife = maxLife;
          p.color = color;
          p.r = r || 2;
          p.phase = Math.random() * Math.PI * 2;
          return;
        }
      }
    }

    function resolvePeerVariantId(pn) {
      if (!pn || typeof SpritesMod.getPetVariants !== "function") return undefined;
      const variants = SpritesMod.getPetVariants(skinId);
      if (!variants || variants.length <= 1) return undefined;
      const activeId = typeof SpritesMod.getSelectedPetVariantId === "function"
        ? SpritesMod.getSelectedPetVariantId(skinId)
        : null;
      const others = variants.filter((v) => v.id !== activeId);
      const pool = others.length ? others : variants;
      const pHash = Math.abs(Math.round((pn.phase || 0) * 100)) + String(pn.id || "").length;
      return pool[pHash % pool.length].id;
    }

    function stepWalkBlend(prev, isMoving, dt) {
      const cur = Number.isFinite(prev) ? prev : 0;
      if (isMoving) return Math.min(1, cur + dt * 10.5);
      return Math.max(0, cur - dt * 8.5);
    }

    function spawnFootDust(x, y, vx, vy, sc, isSingleLayout, isRunning) {
      if (!effectsEnabled || !isWindAnimActive()) return;
      const spd = Math.hypot(vx || 0, vy || 0);
      const backX = spd > 1 ? -(vx / spd) : -1;
      const backY = spd > 1 ? -(vy / spd) : 0;
      const scale = clamp(sc || 1, 0.55, 1.25);
      const isNight = weather.getState().nightAlpha > 0.5;
      const color = isNight ? "rgba(182, 198, 214, 0.36)" : "rgba(222, 212, 184, 0.50)";
      const puffCount = isSingleLayout ? (isRunning ? 2 : 1) : (isRunning ? 1 : (Math.random() < 0.55 ? 1 : 0));
      for (let k = 0; k < puffCount; k++) {
        const jitterX = (Math.random() - 0.5) * 6 * scale;
        const jitterY = (Math.random() - 0.5) * 3 * scale;
        const drift = (14 + Math.random() * 14 + (isRunning ? 10 : 0)) * scale;
        spawnParticle(
          "dust",
          x + backX * (6 + k * 4) * scale + jitterX,
          y + 1 * scale + jitterY,
          backX * drift + (Math.random() - 0.5) * 10,
          backY * drift * 0.35 - (9 + Math.random() * 7) * scale,
          0.42 + Math.random() * 0.16,
          color,
          (2.1 + k * 0.55 + (isRunning ? 0.45 : 0)) * scale
        );
      }
    }

    function triggerWhistle(worldX, worldY) {
      const x = worldX ?? collie.x;
      const y = worldY ?? (collie.y - 26);
      // 2 warm golden sonic ripple rings expanding outward from Collie
      spawnParticle("ring", x, y, 0, 0, 1.05, "#e8a838", 12);
      spawnParticle("ring", x, y, 0, 0, 1.48, "#f5d378", 4);

      // Start 3.5s Whistle Rally on a non-overlapping semicircular fan arc around Collie (clear of mailbox/landmark plaques!)
      whistleRally = CreaturesMod.createWhistleRally(collie.x, collie.y, 3.5);
      const rallyText = (SpritesMod && typeof SpritesMod.getSkinBubble === "function")
        ? SpritesMod.getSkinBubble(skinId, "rally")
        : "吹哨集合！";
      entityBubbles.set("collie", { text: rallyText, until: animClock + 3.5, accent: "#e3952a" });
      const activeLm = getActiveLandmarks();
      const rallyObstacles = layout ? [
        { x: activeLm.mailbox.footX, y: activeLm.mailbox.footY + 12, rx: 126, ry: 84 },
        { x: activeLm.trough.badgeX, y: activeLm.trough.badgeY, rx: 125, ry: 58 },
        { x: activeLm.barn.roofSignX, y: activeLm.barn.roofSignY, rx: 125, ry: 62 },
      ] : [];
      if (layout && Array.isArray(layout.sheepNodes)) {
        // Only non-sleeping (working/idle/attention) sheep rally; scheduled sleeping sheep stay curled up peacefully!
        const mobileNodes = layout.sheepNodes.filter((sn) => sn.state !== "scheduled");
        const rallyInput = mobileNodes.map((sn) => {
          const m = sheepMotion.get(sn.key) || sn;
          return { key: sn.key, x: m.x, y: m.y };
        });
        const fanTargets = CreaturesMod.computeRallyFanTargets(rallyInput, collie.x, collie.y, rallyObstacles);
        layout.sheepNodes.forEach((sn, idx) => {
          entityBubbles.set(sn.key, {
            text: CreaturesMod.getWhistleBubbleText(sn.state, skinId, idx),
            until: animClock + 3.5,
            accent: sn.state === "attention" ? "#e37e22" : sn.state === "working" ? "#2a8c57" : "#4b7b9e",
          });
          if (sn.state === "scheduled") return;
          const m = sheepMotion.get(sn.key);
          const pt = fanTargets.get(sn.key);
          if (m && pt) {
            const safe = LayoutMod.resolveCollision(pt.x, pt.y, 36);
            m.tx = safe.x;
            m.ty = safe.y;
            m.behavior = "trot";
          }
        });
      }
      bumpHighFps(2200);
      drawFrame();
    }

    function petEntity(kind, id) {
      const reaction = CreaturesMod.getPettingReaction(kind === "peer" ? "collie" : kind, coat, skinId);
      let x = collie.x;
      let y = collie.y;
      const key = kind === "collie" ? "collie" : (kind === "peer" ? `peer:${id || ""}` : String(id || ""));
      if (kind === "peer") {
        const m = peerMotion.get(String(id || "")) || (layout?.peerNodes || []).find((p) => p.id === id);
        if (!m) return null;
        x = m.x;
        y = m.y;
      } else if (kind !== "collie") {
        const m = sheepMotion.get(key) || (layout?.sheepNodes || []).find((s) => s.key === key);
        if (!m) return null;
        x = m.x;
        y = m.y;
      }
      const sc = LayoutMod.depthScale(y);
      entityHops.set(key, { elapsed: 0, duration: 0.46, height: reaction.hopHeight * sc });
      entityBubbles.set(key, { text: reaction.bubble, until: animClock + 2.3, accent: "#e87872" });
      CreaturesMod.spawnHeartParticles(particles, x, y - 58 * sc, reaction.hearts);
      bumpHighFps(1800);
      drawFrame();
      return reaction;
    }

    function focusCollieOnTopic(topicKey, mode) {
      if (!topicKey) return;
      const now = performance.now();
      if (mode === "start" || mode === "complete" || mode === "attention") {
        const m = sheepMotion.get(topicKey) || (layout?.sheepNodes || []).find((s) => s.key === topicKey);
        const durMs = mode === "attention" ? 7000 : 2600;
        collieBriefEvent = {
          kind: mode,
          topicKey,
          x: m ? m.x : collie.x,
          y: m ? m.y : collie.y,
          until: now + durMs,
          hopped: false,
        };
        if (mode === "attention") {
          const attnText = (SpritesMod && typeof SpritesMod.getSkinBubble === "function")
            ? SpritesMod.getSkinBubble(skinId, "attention")
            : "汪！等你拍板";
          entityBubbles.set("collie", { text: attnText, until: animClock + 2.8, accent: "#e37e22" });
        }
      } else {
        collieRouterTopicKey = topicKey;
        collieRouterUntil = now + 4500;
      }
      bumpHighFps(1800);
    }

    function celebrateTopicCompletion(topicKey) {
      const m = sheepMotion.get(topicKey) || (layout?.sheepNodes || []).find((s) => s.key === topicKey);
      const sc = m ? LayoutMod.depthScale(m.y) : 0.9;
      if (m) {
        entityHops.set(topicKey, { elapsed: 0, duration: 0.52, height: 15 * sc });
        const doneText = (SpritesMod && typeof SpritesMod.getSkinBubble === "function")
          ? SpritesMod.getSkinBubble(skinId, "done")
          : "咩~ 搞定啦!";
        entityBubbles.set(topicKey, { text: doneText, until: animClock + 2.5, accent: "#e8a838" });
      }
      // Collie nods / celebratory hop toward completed sheep!
      collieBriefEvent = {
        kind: "complete",
        topicKey,
        x: m ? m.x : collie.x,
        y: m ? m.y : collie.y,
        until: performance.now() + 2500,
        hopped: true,
      };
      entityHops.set("collie", { elapsed: 0, duration: 0.44, height: 14 * LayoutMod.depthScale(collie.y) });
      entityBubbles.set("collie", { text: "干得漂亮!", until: animClock + 2.4, accent: "#2a8c57" });
      const n = (m && effectsEnabled) ? CreaturesMod.spawnStarParticles(particles, m.x, m.y - 54 * sc, 5) : 0;
      if (typeof onCelebrate === "function") onCelebrate(topicKey);
      bumpHighFps(2600);
      return n;
    }

    function setNotifyOnlyOnTaskFinish(enabled) {
      notifyOnlyOnTaskFinish = Boolean(enabled);
      return notifyOnlyOnTaskFinish;
    }

    function notifyTopicMessage(topicKey, text) {
      const k = String(topicKey || "").trim();
      if (!k) return false;
      const label = String(text || "").trim() || "有新回复";
      entityBubbles.set(k, { text: label, until: animClock + 2.6, accent: "#3f7196" });
      bumpHighFps(1800);
      return true;
    }

    const DEFAULT_LOCATE_HIGHLIGHT_MS = 1800;

    function highlightEntity(kind, id, durationMs, color) {
      const dur = clamp(Number(durationMs || DEFAULT_LOCATE_HIGHLIGHT_MS), 400, 5000);
      const now = performance.now();
      pulseHighlight = {
        kind,
        id,
        startedAt: now,
        duration: dur,
        until: now + dur,
        color: color || "#e3952a",
      };
      bumpHighFps(dur + 180);
      return getHighlightState();
    }

    function getHighlightState() {
      if (!pulseHighlight) return null;
      const now = performance.now();
      const rem = pulseHighlight.until - now;
      if (rem <= 0) {
        pulseHighlight = null;
        return null;
      }
      return {
        kind: pulseHighlight.kind,
        id: pulseHighlight.id,
        color: pulseHighlight.color,
        duration: pulseHighlight.duration,
        remainingMs: Math.round(rem),
      };
    }

    function focusZenCenter(animate) {
      const zc = (layout && layout.zenCenter)
        || (LayoutMod && LayoutMod.ZEN_COMFORT_ZONE
          ? { x: LayoutMod.ZEN_COMFORT_ZONE.cameraFocusX, y: LayoutMod.ZEN_COMFORT_ZONE.cameraFocusY }
          : { x: 1392, y: 1185 });
      const comfortScale = typeof camera.computeDefaultScale === "function"
        ? camera.computeDefaultScale()
        : 1.0;
      camera.focusWorldPoint(zc.x, zc.y, comfortScale);
      if (!animate) {
        camera.state.scale = camera.state.targetScale;
        camera.state.tx = camera.state.targetTx;
        camera.state.ty = camera.state.targetTy;
      }
      bumpHighFps(900);
      renderOnce();
    }

    function flyToTopic(topicKey, stateColor, opts) {
      const sn = (layout?.sheepNodes || []).find((s) => s.key === topicKey);
      const m = sheepMotion.get(topicKey) || sn;
      if (!m) return null;
      const cfg = (opts && typeof opts === "object") ? opts : {};
      const baseComfort = typeof camera.computeDefaultScale === "function" ? camera.computeDefaultScale() : 1.0;
      const minScale = typeof camera.computeMinZoomScale === "function" ? camera.computeMinZoomScale() : 0.78;
      const desiredScale = clamp(Math.max(camera.state.scale, baseComfort, 1.05), minScale, 1.28);
      camera.focusWorldPoint(m.x, m.y - 18, desiredScale);
      selectedTarget = { kind: "topic", id: topicKey };
      const accent = stateColor || (sn?.state === "attention" ? "#e37e22" : sn?.state === "working" ? "#2a8c57" : "#3f7196");
      const dur = clamp(Number(cfg.durationMs || DEFAULT_LOCATE_HIGHLIGHT_MS), 1500, 2000);
      highlightEntity("topic", topicKey, dur, accent);
      entityHops.set(topicKey, { elapsed: 0, duration: 0.36, height: 10 });
      bumpHighFps(dur + 200);
      // Compute target landing anchor & bounding box so popover opens beside the sheep's FINAL landing spot (0 overlap!)
      const sc = LayoutMod.depthScale(m.y);
      const targetAnchor = camera.worldToScreenTarget(m.x, m.y - 34 * sc);
      const tl = camera.worldToScreenTarget(m.x - 62 * sc, m.y - 108 * sc);
      const br = camera.worldToScreenTarget(m.x + 62 * sc, m.y + 14 * sc);
      return {
        anchor: targetAnchor,
        anchorBox: {
          left: Math.min(tl.x, br.x),
          top: Math.min(tl.y, br.y),
          right: Math.max(tl.x, br.x),
          bottom: Math.max(tl.y, br.y),
        },
        target: { x: m.x, y: m.y, scale: desiredScale },
        highlightDurationMs: dur,
      };
    }

    function applyAtmosphereChange(forceSnap) {
      invalidateBackdropCache();
      // Even during 0fps input pause, snap weather immediately and force 1 synchronous frame so day/night never goes stale!
      if (forceSnap || isInputPaused()) {
        const wState = weather.snap(getWeatherContext());
        if (onWeatherChange) onWeatherChange(wState);
        drawFrame();
        reportStats(camera.state.scale, isInputPaused() ? "0fps (输入静默)" : currentTier);
        return;
      }
      const wState = weather.step(0.016, getWeatherContext());
      if (onWeatherChange) onWeatherChange(wState);
      bumpHighFps(1100);
      renderOnce();
    }

    function setAppearance(nextTheme, nextCoat) {
      const prevTheme = theme;
      theme = nextTheme === "dark" ? "dark" : "light";
      coat = nextCoat || "border-collie";
      if (prevTheme !== theme) {
        // Snap immediately when switching day/night theme so starry night / sunlit meadow updates on the very next paint!
        applyAtmosphereChange(true);
      } else {
        if (onWeatherChange) onWeatherChange(weather.step(0.016, getWeatherContext()));
        drawFrame();
      }
    }

    function setEffectsEnabled(next) {
      const val = Boolean(next);
      if (effectsEnabled === val) return effectsEnabled;
      effectsEnabled = val;
      if (!isWindAnimActive()) {
        for (let i = 0; i < MAX_PARTICLES; i++) particles[i].active = false;
      }
      invalidateBackdropCache();
      renderOnce();
      return effectsEnabled;
    }

    function setReducedMotion(next) {
      const val = Boolean(next);
      if (reducedMotion === val) return reducedMotion;
      reducedMotion = val;
      if (!isWindAnimActive()) {
        for (let i = 0; i < MAX_PARTICLES; i++) particles[i].active = false;
      }
      invalidateBackdropCache();
      renderOnce();
      return reducedMotion;
    }

    function setWindOverride(kmh, opts) {
      weather.setWindOverride(kmh);
      applyAtmosphereChange(Boolean(opts && opts.snap));
      return weather.getWindOverride();
    }

    function setLabelsHidden(next) {
      const val = Boolean(next);
      if (labelsHidden === val) return labelsHidden;
      labelsHidden = val;
      renderOnce();
      return labelsHidden;
    }

    function pinnedBehaviorForState(state) {
      if (state === "scheduled") return "nap";
      if (state === "attention") return "attention";
      if (state === "idle") return "lie";
      return "idle";
    }

    function isTopicCharPinned(topicKey) {
      const k = String(topicKey || "").trim();
      return Boolean(k && Object.prototype.hasOwnProperty.call(pinnedCharacterCoords, k));
    }

    function getSheepWorldPosition(topicKey) {
      const k = String(topicKey || "").trim();
      if (!k) return null;
      const m = sheepMotion.get(k);
      if (m && Number.isFinite(m.x) && Number.isFinite(m.y)) return { x: Math.round(m.x), y: Math.round(m.y) };
      const sn = layout && Array.isArray(layout.sheepNodes) ? layout.sheepNodes.find((x) => x.key === k) : null;
      if (sn && Number.isFinite(sn.homeX) && Number.isFinite(sn.homeY)) return { x: Math.round(sn.homeX), y: Math.round(sn.homeY) };
      return null;
    }

    function setPinnedCharacters(rawPinned) {
      const prevKeys = new Set(Object.keys(pinnedCharacterCoords));
      const next = Object.create(null);
      if (rawPinned instanceof Set || Array.isArray(rawPinned)) {
        for (const rawKey of rawPinned) {
          const k = String(rawKey || "").trim();
          if (!k || k === "__proto__" || k === "constructor" || k === "prototype") continue;
          const pos = getSheepWorldPosition(k) || { x: 1380, y: 1020 };
          next[k] = pos;
        }
      } else if (rawPinned && typeof rawPinned === "object") {
        for (const [rawKey, val] of Object.entries(rawPinned)) {
          const k = String(rawKey || "").trim();
          if (!k || k === "__proto__" || k === "constructor" || k === "prototype") continue;
          if (val && typeof val === "object" && Number.isFinite(Number(val.x)) && Number.isFinite(Number(val.y))) {
            next[k] = { x: Number(val.x), y: Number(val.y) };
          } else {
            const pos = getSheepWorldPosition(k) || { x: 1380, y: 1020 };
            next[k] = pos;
          }
        }
      }
      pinnedCharacterCoords = next;

      const byKey = new Map();
      if (layout && Array.isArray(layout.sheepNodes)) {
        for (const sn of layout.sheepNodes) byKey.set(sn.key, sn);
      }
      // Freeze newly pinned topics in place
      for (const [k, pos] of Object.entries(pinnedCharacterCoords)) {
        const m = sheepMotion.get(k);
        if (!m) continue;
        const sn = byKey.get(k);
        if (Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
          m.x = pos.x;
          m.y = pos.y;
        }
        m.tx = m.x;
        m.ty = m.y;
        m.vx = 0;
        m.vy = 0;
        m.walkBlend = 0;
        m.behavior = pinnedBehaviorForState(sn ? sn.state : "idle");
        if (m.behavior === "nap" || m.behavior === "lie") {
          if (m.dir === "NE") m.dir = "SE";
          else if (m.dir === "NW") m.dir = "SW";
        }
      }
      // Resume newly unpinned topics naturally
      for (const k of prevKeys) {
        if (Object.prototype.hasOwnProperty.call(pinnedCharacterCoords, k)) continue;
        const sn = byKey.get(k);
        const m = sheepMotion.get(k);
        if (!sn || !m) continue;
        if (sn.state === "working") {
          const nextPt = pickRoamTarget(sn, m);
          m.tx = nextPt.x;
          m.ty = nextPt.y;
          m.behavior = "trot";
          m.pauseTimer = 0.25;
        } else if (sn.state === "attention" || sn.state === "idle") {
          m.tx = sn.homeX;
          m.ty = sn.homeY;
        }
      }
      renderOnce();
      return Object.keys(pinnedCharacterCoords);
    }

    function setWeatherPreset(presetName) {
      weather.setPreset(presetName);
      applyAtmosphereChange(false);
    }

    function cycleWeatherPreset() {
      weather.cyclePreset();
      applyAtmosphereChange(false);
    }

    function setEnvironmentData(envData, opts) {
      weather.setEnvironment(envData);
      applyAtmosphereChange(Boolean(opts && opts.snap));
    }

    function setAutoEnvironment(enabled, opts) {
      weather.setAutoEnvironment(enabled);
      applyAtmosphereChange(Boolean(opts && opts.snap));
    }

    function setWeatherPreview(previewId, opts) {
      weather.setPreview(previewId);
      applyAtmosphereChange(Boolean(opts && opts.snap));
    }

    function getWeatherState() {
      return weather.getState();
    }

    function setData(nextModel, nextLayout, nextMode) {
      const prevZenMode = Boolean(layout && layout.zenMode);
      const nextZenMode = Boolean(nextLayout && nextLayout.zenMode);
      const zenModeChanged = prevZenMode !== nextZenMode;
      model = nextModel;
      layout = nextLayout;
      const modeChanged = viewMode !== nextMode;
      viewMode = nextMode;
      refreshFirepowerRatio();

      // Cache attention/working sheep lists & prune sheepMotion for topics archived into 羊圈
      attnSheepNodes = [];
      workingSheepNodes = [];
      const liveKeys = new Set();
      if (layout && Array.isArray(layout.sheepNodes)) {
        for (let i = 0; i < layout.sheepNodes.length; i++) {
          const sn = layout.sheepNodes[i];
          liveKeys.add(sn.key);
          if (sn.state === "attention") attnSheepNodes.push(sn);
          else if (sn.state === "working") workingSheepNodes.push(sn);
        }
        for (const k of sheepMotion.keys()) {
          if (!liveKeys.has(k)) sheepMotion.delete(k);
        }
        if (SpritesMod && typeof SpritesMod.syncSkinSheepCharacters === "function") {
          const allKeys = collectSkinSyncTopicKeys(liveKeys);
          if (allKeys.length) SpritesMod.syncSkinSheepCharacters(skinId, allKeys);
        }
        // Never retain a stale drag reference if the dragged topic left the meadow (e.g. archived via SSE)
        if (sheepDrag && !liveKeys.has(sheepDrag.key)) {
          sheepDrag = null;
          canvas.classList.remove("dragging");
        }
      } else if (sheepDrag) {
        sheepDrag = null;
        canvas.classList.remove("dragging");
      }

      if (layout && Array.isArray(layout.peerNodes)) {
        const livePeerIds = new Set(layout.peerNodes.map((p) => p.id));
        for (const k of peerMotion.keys()) {
          if (!livePeerIds.has(k)) peerMotion.delete(k);
        }
      } else {
        peerMotion.clear();
      }

      // Detect newly arriving active topics, newly started working topics (Collie nudge!), & newly completed topics (golden stars + sheep baa!)
      if (model && Array.isArray(model.allPens)) {
        const hadKnown = knownTopicKeys.size > 0;
        const completedKeys = CreaturesMod.detectCompletedTopics(prevTopicStates, model.allPens);
        const startedKeys = CreaturesMod.detectStartedWorkingTopics(prevTopicStates, model.meadowTopics || []);
        for (const tp of (model.meadowTopics || [])) {
          if (!knownTopicKeys.has(tp.key)) {
            knownTopicKeys.add(tp.key);
            if (hadKnown && (!nextZenMode || liveKeys.has(tp.key))) {
              newestTopicKey = tp.key;
              newestTopicUntil = performance.now() + 10000;
              if (tp.state === "working") startedKeys.push(tp.key);
              bumpHighFps(1200);
            }
          }
        }
        for (const tp of model.allPens) {
          prevTopicStates.set(tp.key, { state: tp.state, latestAt: tp.latestAt || "" });
        }
        for (const ck of completedKeys) {
          if (!nextZenMode || liveKeys.has(ck)) {
            celebrateTopicCompletion(ck);
          }
        }
        const visibleStarted = nextZenMode ? startedKeys.filter((k) => liveKeys.has(k)) : startedKeys;
        if (visibleStarted.length && !completedKeys.length && !notifyOnlyOnTaskFinish) {
          focusCollieOnTopic(visibleStarted[0], "start");
        }
      }

      if (model && model.pinnedCharacters && typeof model.pinnedCharacters === "object") {
        const nextPinMap = Object.create(null);
        for (const [pk, pv] of Object.entries(model.pinnedCharacters)) {
          if (pk && pv && Number.isFinite(Number(pv.x)) && Number.isFinite(Number(pv.y))) {
            nextPinMap[pk] = { x: Number(pv.x), y: Number(pv.y) };
          }
        }
        pinnedCharacterCoords = nextPinMap;
      }

      if (layout && Array.isArray(layout.sheepNodes)) {
        for (const sn of layout.sheepNodes) {
          const m = sheepMotion.get(sn.key);
          if (!m) continue;
          const pinPos = isTopicCharPinned(sn.key) ? pinnedCharacterCoords[sn.key] : null;
          if (pinPos) {
            m.x = pinPos.x;
            m.y = pinPos.y;
            m.tx = pinPos.x;
            m.ty = pinPos.y;
            m.vx = 0;
            m.vy = 0;
            m.walkBlend = 0;
            m.behavior = pinnedBehaviorForState(sn.state);
            continue;
          }
          const prevCustom = Boolean(m._customPlaced);
          const nextCustom = Boolean(sn.customPlaced);
          const customMoved = nextCustom && (
            Math.abs((m._customX ?? sn.homeX) - sn.homeX) > 0.5 ||
            Math.abs((m._customY ?? sn.homeY) - sn.homeY) > 0.5
          );
          const homeMoved = Math.hypot((m._homeX ?? sn.homeX) - sn.homeX, (m._homeY ?? sn.homeY) - sn.homeY) > 8;
          if (modeChanged || zenModeChanged || (prevCustom !== nextCustom) || customMoved || homeMoved) {
            if (modeChanged || zenModeChanged || sn.zenPlaced || nextCustom || sn.state === "scheduled") {
              m.x = sn.homeX;
              m.y = sn.homeY;
              m.vx = 0;
              m.vy = 0;
            }
            m.tx = sn.homeX;
            m.ty = sn.homeY;
            bumpHighFps(1100);
          }
          m._customPlaced = nextCustom;
          m._customX = nextCustom ? sn.homeX : null;
          m._customY = nextCustom ? sn.homeY : null;
          m._homeX = sn.homeX;
          m._homeY = sn.homeY;
        }
        if (modeChanged || zenModeChanged) bumpHighFps(1100);
      }
      if (onWeatherChange) onWeatherChange(weather.step(0.016, getWeatherContext()));
      if (isInputPaused()) {
        if (!document.hidden) drawFrame();
      } else {
        schedule();
      }
    }

    function setFilter(nextFilter, nextQuery) {
      filterState = normalizeFilterState(nextFilter);
      searchQuery = normalizeSearchQuery(nextQuery);
      renderOnce();
    }

    function setSelected(target) {
      selectedTarget = target;
      renderOnce();
    }

    function setMinimapEnabled(next) {
      const val = Boolean(next);
      minimapEnabled = val;
      if (!minimapEnabled && minimapWrap) {
        minimapWrap.classList.remove("visible");
      }
      renderOnce();
      return minimapEnabled;
    }

    function setDefaultZoomMode(mode, opts) {
      const next = typeof camera.setDefaultZoomMode === "function" ? camera.setDefaultZoomMode(mode) : "comfort";
      if (opts && opts.applyNow) {
        fitWorld(opts.animate !== false);
      }
      return next;
    }

    function fitWorld(animate) {
      camera.fitWorld(Boolean(animate));
      if (animate) bumpHighFps(900);
      renderOnce();
    }

    function fitPanorama(animate) {
      if (typeof camera.fitPanorama === "function") {
        camera.fitPanorama(Boolean(animate));
      } else {
        camera.fitWorld(Boolean(animate));
      }
      if (animate) bumpHighFps(900);
      renderOnce();
    }

    function focusWorldRect(rx, ry, rw, rh) {
      camera.focusWorldRect(rx, ry, rw, rh, 90);
      bumpHighFps(1000);
    }

    function zoomBy(factor, cx, cy) {
      camera.zoomBy(factor, cx, cy);
      bumpHighFps(800);
    }

    function resize() {
      const rect = canvas.parentElement.getBoundingClientRect();
      viewW = Math.max(300, Math.floor(rect.width));
      viewH = Math.max(220, Math.floor(rect.height));
      dpr = Math.min(global.devicePixelRatio || 1, MAX_DPR);
      canvas.width = Math.round(viewW * dpr);
      canvas.height = Math.round(viewH * dpr);
      if (backdropCache) {
        backdropCache.width = canvas.width;
        backdropCache.height = canvas.height;
      }
      invalidateBackdropCache();
      if (minimapCanvas && minimapWrap) {
        minimapCanvas.width = Math.round(168 * dpr);
        minimapCanvas.height = Math.round(96 * dpr);
      }
      camera.setViewport(viewW, viewH);
      renderOnce();
    }

    function matchesTopicFilter(topic) {
      return matchesTopicFilterSpec(topic, filterState, searchQuery);
    }

    function needsContinuousAnim() {
      if (isGamePlaying()) return true;
      const ws = weather.getState();
      if (ws.transitioning) return true;
      if (!isWindAnimActive()) {
        // Eco mode / prefers-reduced-motion: 0fps when no entity is actively moving (preserves core Collie <-> Sheep choreography!)
        if (workingSheepNodes.length > 0 || collie.moving || (collie.walkBlend || 0) > 0.001 || collieRouterTopicKey || collieBriefEvent) return true;
        if (layout && layout.sheepNodes.some((sn) => sn.topic && sn.topic.routerBusy)) return true;
        for (const m of sheepMotion.values()) {
          if ((m.walkBlend || 0) > 0.001) return true;
        }
        for (const pm of peerMotion.values()) {
          if ((pm.walkBlend || 0) > 0.001) return true;
        }
        if (whistleRally && whistleRally.active) return true;
        if (entityHops.size > 0 || (pulseHighlight && performance.now() < pulseHighlight.until)) return true;
        if (performance.now() < newestTopicUntil) return true;
        return false;
      }
      if (ws.ambientAnimated) return true;
      if (Number(ws.windmillSpeedMul || 0) > 0.04 || Number(ws.grassAmp || 0) > 0.08) return true;
      if (!model) return false;
      if (layout && layout.sheepNodes && layout.sheepNodes.length > 0) return true;
      if (layout && layout.peerNodes && layout.peerNodes.some((p) => p.online)) return true;
      if (model.counts.working > 0 || model.counts.attention > 0 || model.counts.timers > 0) return true;
      if (model.router.status === "working" || model.router.dreaming || model.router.handover) return true;
      if (collie.moving || performance.now() < newestTopicUntil) return true;
      for (let i = 0; i < MAX_PARTICLES; i++) if (particles[i].active) return true;
      return false;
    }

    function pickRoamTarget(sn, m) {
      const rx = sn.roamRx || 90;
      const ry = sn.roamRy || 42;
      const ws = weather.getState();
      const isRain = ws.resolved === "rain" || ws.resolved === "thunderstorm" || ws.condition === "rain" || ws.condition === "thunderstorm";
      const baseX = (isRain && !sn.customPlaced) ? (sn.homeX + (1520 - sn.homeX) * 0.14) : sn.homeX;
      const baseY = sn.homeY;
      // Pick a genuinely distinct 2D point while staying inside the sheep's depth band (or around its custom-placed home spot)
      for (let attempt = 0; attempt < 5; attempt++) {
        const ang = Math.random() * Math.PI * 2;
        const rad = 0.45 + Math.random() * 0.55;
        let tx = baseX + Math.cos(ang) * rx * rad;
        let ty = baseY + Math.sin(ang) * ry * rad;
        if (sn.depthBand && !sn.customPlaced) ty = clamp(ty, sn.depthBand[0], sn.depthBand[1]);
        const cand = sn.customPlaced && typeof LayoutMod.clampTopicDropPosition === "function"
          ? LayoutMod.clampTopicDropPosition(tx, ty)
          : LayoutMod.resolveCollision(tx, ty, 36);
        if (Math.hypot(cand.x - m.x, cand.y - m.y) > 22) return cand;
      }
      return sn.customPlaced && typeof LayoutMod.clampTopicDropPosition === "function"
        ? LayoutMod.clampTopicDropPosition(baseX, baseY)
        : LayoutMod.resolveCollision(baseX, baseY, 36);
    }

    function updateSimulation(dt) {
      const wasTransitioning = weather.getState().transitioning;
      const wState = weather.step(dt, getWeatherContext());
      if (wasTransitioning && !wState.transitioning && onWeatherChange) {
        onWeatherChange(wState);
      }
      camera.step(dt);

      // Advance Whistle Rally timer & petting hop arcs
      if (whistleRally && whistleRally.active) {
        CreaturesMod.stepWhistleRally(whistleRally, dt);
        if (!whistleRally.active) {
          // Naturally disperse sheep back toward their home zones
          if (layout && Array.isArray(layout.sheepNodes)) {
            for (const sn of layout.sheepNodes) {
              const m = sheepMotion.get(sn.key);
              if (!m) continue;
              if (sn.state === "scheduled") {
                m.x = sn.homeX; m.y = sn.homeY; m.tx = sn.homeX; m.ty = sn.homeY;
                m.vx = 0; m.vy = 0; m.behavior = "nap";
              } else if (sn.state === "working") {
                const pt = pickRoamTarget(sn, m);
                m.tx = pt.x; m.ty = pt.y; m.behavior = "trot";
              } else {
                // Attention & idle sheep walk smoothly back to their exact home spot, then settle stationary
                m.tx = sn.homeX; m.ty = sn.homeY; m.behavior = "walk";
              }
            }
          }
        }
      }
      for (const [hk, hv] of entityHops.entries()) {
        hv.elapsed += dt;
        if (hv.elapsed >= hv.duration) entityHops.delete(hk);
      }
      for (const [bk, bv] of entityBubbles.entries()) {
        if (animClock >= bv.until) entityBubbles.delete(bk);
      }

      // Unified Wind Coupling: phase-continuous windmill, grass/flowers, trees & cloud drift (cleanly paused in Eco Mode / reduced motion)
      if (isWindAnimActive()) {
        const baseSpeed = (model?.counts?.timers > 0) ? 0.56 : 0.42;
        const wmVel = baseSpeed * Math.max(0, Number(wState.windmillSpeedMul || 0));
        lastWindVelocity = wmVel;
        windmillAngle = (windmillAngle + dt * wmVel) % (Math.PI * 2);
        grassSwayPhase = (grassSwayPhase + dt * Math.max(0.35, Number(wState.grassFreq || 0.85)) * 1.45) % (Math.PI * 200);
        treeSwayPhase = (treeSwayPhase + dt * Math.max(0.45, Number(wState.treeFreq || 0.75)) * 1.55) % (Math.PI * 200);
        const isStormDir = wState.condition === "rain" || wState.condition === "thunderstorm" || wState.condition === "snow";
        lastCloudDir = isStormDir ? -1 : 1;
        cloudDriftClock += dt * lastCloudDir * Math.max(0.30, Number(wState.cloudDriftMul || wState.windSpeed || 1));

        // Restrained occasional distant sky flash during thunderstorm
        if (wState.lightningEnabled) {
          if (lightningFlash > 0) {
            lightningFlash = Math.max(0, lightningFlash - dt * 2.8);
          }
          if (animClock >= lightningNextAt) {
            lightningFlash = 0.85 + Math.random() * 0.15;
            lightningNextAt = animClock + 5.5 + Math.random() * 5.5;
          }
        } else if (lightningFlash > 0) {
          lightningFlash = Math.max(0, lightningFlash - dt * 4.0);
        }
      } else {
        lastWindVelocity = 0;
        lightningFlash = 0;
      }

      // Game Mode pure-frontend isolation: step game simulation without mutating real collie/sheep/peer states
      if (isGameActive()) {
        const liveSheep = (isGameOverlay() && layout && Array.isArray(layout.sheepNodes))
          ? layout.sheepNodes.map((sn) => {
              const m = sheepMotion.get(sn.key) || sn;
              return {
                key: sn.key,
                title: sn.title,
                x: m.x,
                y: m.y,
                dir: m.dir || sn.dir || "SE",
                behavior: m.behavior || "graze",
                phase: Number.isFinite(m.phase) ? m.phase : sn.phase,
                scale: LayoutMod.depthScale(m.y),
                state: sn.state,
              };
            })
          : null;
        if (typeof gameBridge.step === "function") {
          gameBridge.step(dt, { weather: wState, animClock, effectsEnabled, liveSheep });
        }
        return;
      }

      // Update Collie ↔ Sheep live business choreography (priority: routerBusy > start/complete > attention > idle patrol/home)
      const r = model?.router;
      const isSleeping = !r?.alive || r?.dreaming || r?.paused;
      const nowPerf = performance.now();
      if (collieRouterTopicKey && nowPerf >= collieRouterUntil) collieRouterTopicKey = null;
      if (collieBriefEvent && nowPerf >= collieBriefEvent.until) collieBriefEvent = null;

      if (layout) {
        const attnSheepList = attnSheepNodes;
        collie.visitTimer -= dt;
        if (collie.visitTimer <= 0) {
          collie.visitIdx++;
          collie.visitTimer = attnSheepList.length > 1 ? 6.5 : 8.5;
        }

        const pick = CreaturesMod.pickCollieBehaviorTarget({
          sheepNodes: layout.sheepNodes,
          routerBusyTopicKey: collieRouterTopicKey,
          briefEvent: collieBriefEvent,
          mailboxAttentionCount: layout.mailbox.attentionCount,
          routerStatus: r?.status,
          isSleeping,
          visitIdx: collie.visitIdx,
          nowMs: nowPerf,
        });
        collieMode = pick.mode;

        const pickStandBeside = (tx, ty, scVal, extraGap) => {
          const gapX = (extraGap || 124) * clamp(scVal || 0.9, 0.75, 1.05);
          // Sticky side preference: keep Collie on its current left/right side of the sheep unless blocked!
          const prefSide = collie.followSide || (collie.x <= tx ? -1 : 1);
          const wb = LayoutMod.WALKABLE_BOUNDS;
          const p1x = clamp(tx + prefSide * gapX, wb.minX + 28, wb.maxX - 28);
          const p1y = clamp(ty + 18, wb.minY + 20, wb.maxY - 18);
          if (LayoutMod.isWalkable(p1x, p1y, 26)) {
            collie.followSide = prefSide;
            return { x: p1x, y: p1y };
          }
          const altSide = -prefSide;
          const p2 = LayoutMod.resolveCollision(
            clamp(tx + altSide * gapX, wb.minX + 28, wb.maxX - 28),
            clamp(ty + 18, wb.minY + 20, wb.maxY - 18),
            26
          );
          collie.followSide = altSide;
          return { x: p2.x, y: p2.y };
        };

        let lookTargetPos = null;
        let targetVx = 0;
        let targetVy = 0;
        if (pick.mode === "sleep" || pick.mode === "home") {
          collie.tx = layout.collieHome.x;
          collie.ty = layout.collieHome.y;
          collie.followSide = 0;
        } else if (pick.mode === "router" || pick.mode === "start" || pick.mode === "complete" || pick.mode === "attention") {
          const targetSn = pick.topicKey ? layout.sheepNodes.find((sn) => sn.key === pick.topicKey) : null;
          const tm = (pick.topicKey && sheepMotion.get(pick.topicKey)) || targetSn || (Number.isFinite(pick.x) ? { x: pick.x, y: pick.y } : null);
          if (tm) {
            if (collie.followTopicKey !== pick.topicKey) {
              collie.followTopicKey = pick.topicKey;
              collie.followSide = collie.x <= tm.x ? -1 : 1;
            }
            // Stand beside sheep with comfortable clearance so the overhead pill and `!` badge stay unobstructed
            const beside = pickStandBeside(tm.x, tm.y, targetSn?.scale || 0.9, pick.mode === "attention" ? 108 : 100);
            collie.tx = beside.x;
            collie.ty = beside.y;
            targetVx = Number(tm.vx || 0);
            targetVy = Number(tm.vy || 0);
            lookTargetPos = tm;
            // When Router is actively serving a stationary sheep, the sheep faces Collie attentively
            if (pick.mode === "router" && pick.topicKey) {
              const sm = sheepMotion.get(pick.topicKey);
              if (sm && Math.hypot(sm.vx || 0, sm.vy || 0) < 10) sm.dir = collie.x >= sm.x ? "SE" : "SW";
            }
          } else {
            collie.tx = layout.collieHome.x;
            collie.ty = layout.collieHome.y;
          }
        } else if (pick.mode === "mailbox") {
          const activeMb = getActiveLandmarks().mailbox;
          collie.tx = activeMb.footX + 76;
          collie.ty = activeMb.footY + 26;
        } else {
          // Leisurely central patrol (in Eco Mode with no router/attention/brief event, rest peacefully at home!)
          if (!effectsEnabled) {
            collie.tx = layout.collieHome.x;
            collie.ty = layout.collieHome.y;
          } else {
            const wp = layout.patrolWaypoints[collie.patrolIdx % layout.patrolWaypoints.length];
            collie.tx = wp.x;
            collie.ty = wp.y;
            if (Math.hypot(collie.tx - collie.x, collie.ty - collie.y) < 18) {
              collie.patrolPause -= dt;
              if (collie.patrolPause <= 0) {
                collie.patrolIdx = (collie.patrolIdx + 1) % layout.patrolWaypoints.length;
                collie.patrolPause = 3.2 + (collie.patrolIdx % 3) * 1.4;
              }
            }
          }
        }

        const prevCollieGait = collie.gaitPhase;
        const followRes = CreaturesMod.stepCollieFollow(collie, {
          targetX: collie.tx,
          targetY: collie.ty,
          targetVx,
          targetVy,
          maxSpeed: pick.speed || 88,
          dt,
          lookTargetPos,
          resolveCollision: LayoutMod.resolveCollision,
        });
        collie.walkBlend = stepWalkBlend(collie.walkBlend, followRes.moving, dt);
        collie.speed = followRes.actualSpeed || 0;
        if (followRes.moving) {
          if (CreaturesMod.didCrossFootstepLanding(prevCollieGait, collie.gaitPhase)) {
            const petSpecNow = typeof SpritesMod.resolvePetRenderSpec === "function"
              ? SpritesMod.resolvePetRenderSpec(skinId, "run")
              : null;
            const isSinglePetNow = Boolean(petSpecNow && petSpecNow.sheetLayout === "single");
            spawnFootDust(
              collie.x,
              collie.y,
              collie.vx,
              collie.vy,
              LayoutMod.depthScale(collie.y),
              isSinglePetNow,
              followRes.actualSpeed > 115
            );
          }
        } else {
          // Playful nudge hop when arriving beside a newly-started working sheep!
          if (pick.mode === "start" && collieBriefEvent && !collieBriefEvent.hopped) {
            collieBriefEvent.hopped = true;
            if (!notifyOnlyOnTaskFinish) {
              entityHops.set("collie", { elapsed: 0, duration: 0.44, height: 15 * LayoutMod.depthScale(collie.y) });
              entityBubbles.set("collie", { text: "开工啦！", until: animClock + 2.2, accent: "#2a8c57" });
            }
          }
        }

        // Update 4-state sheep behavior (distinct visual role + minimal CPU):
        //  - scheduled: STRICTLY curled-up sleeping in place (nap, 0 movement, 0 gait, never sleepwalks!)
        //  - attention: stationary alert at home spot facing Collie with `!` corner badge
        //  - idle: stationary peaceful grazing in place (gentle head-nod chew, no wandering!)
        //  - working: lively 4-direction roaming across sunlit meadow!
        const isRallying = Boolean(whistleRally && whistleRally.active);
        const skinCfgNow = assets && typeof assets.getSkinConfig === "function" ? assets.getSkinConfig() : null;
        const isSingleSheepLayout = Boolean(skinCfgNow && skinCfgNow.sheep && skinCfgNow.sheep.sheetLayout === "single");
        const liveNodes = layout.sheepNodes;
        for (let i = 0; i < liveNodes.length; i++) {
          const sn = liveNodes[i];
          let m = sheepMotion.get(sn.key);
          const isThisPinned = isTopicCharPinned(sn.key);
          const pinCoord = isThisPinned ? pinnedCharacterCoords[sn.key] : null;
          if (!m) {
            const startX = pinCoord ? pinCoord.x : sn.x;
            const startY = pinCoord ? pinCoord.y : sn.y;
            const initTarget = (!isThisPinned && sn.state === "working")
              ? pickRoamTarget(sn, { x: startX, y: startY })
              : { x: startX, y: startY };
            m = {
              x: startX,
              y: startY,
              tx: initTarget.x,
              ty: initTarget.y,
              vx: 0,
              vy: 0,
              dir: sn.dir || (sn.facing >= 0 ? "SE" : "SW"),
              gaitPhase: sn.phase,
              walkBlend: 0,
              pauseTimer: sn.state === "working" ? 0.4 + (sn.phase % 1.4) : 2.5 + (sn.phase % 2.4),
              behavior: isThisPinned
                ? pinnedBehaviorForState(sn.state)
                : (sn.state === "scheduled" ? "nap" : sn.state === "idle" ? "lie" : sn.state === "attention" ? "attention" : "trot"),
              phase: sn.phase,
            };
            sheepMotion.set(sn.key, m);
          }
          const prevSheepGait = m.gaitPhase;

          if (isThisPinned) {
            if (pinCoord) {
              m.x = pinCoord.x;
              m.y = pinCoord.y;
            }
            m.tx = m.x;
            m.ty = m.y;
            m.vx = 0;
            m.vy = 0;
            m.walkBlend = 0;
            m.behavior = pinnedBehaviorForState(sn.state);
            if (m.behavior === "nap" || m.behavior === "lie") {
              if (m.dir === "NE") m.dir = "SE";
              else if (m.dir === "NW") m.dir = "SW";
            }
            continue;
          }

          if (sn.state === "scheduled") {
            // STRICTLY stationary curled-up sleep near hillside windmill (never sleepwalks!)
            m.x = sn.homeX;
            m.y = sn.homeY;
            m.tx = sn.homeX;
            m.ty = sn.homeY;
            m.vx = 0;
            m.vy = 0;
            m.behavior = "nap";
            if (m.dir === "NE") m.dir = "SE";
            else if (m.dir === "NW") m.dir = "SW";
          } else if (isRallying) {
            // Whistle rally: non-sleeping sheep trot partway toward Collie!
            const dxR = m.tx - m.x;
            const dyR = m.ty - m.y;
            const dR = Math.hypot(dxR, dyR);
            if (dR > 8) {
              const spd = 68;
              const stepD = Math.min(dR, spd * dt);
              const vx = (dxR / dR) * spd;
              const vy = (dyR / dR) * spd;
              const resolved = LayoutMod.resolveCollision(m.x + (dxR / dR) * stepD, m.y + (dyR / dR) * stepD, 34);
              m.x = resolved.x;
              m.y = resolved.y;
              m.vx = vx;
              m.vy = vy;
              m.dir = CreaturesMod.resolveDirection(vx, vy, m.dir);
              m.gaitPhase = (m.gaitPhase + dt * 7.6) % 4;
              m.behavior = "trot";
            } else {
              m.vx = 0; m.vy = 0;
              m.dir = collie.x >= m.x ? "SE" : "SW";
              m.behavior = sn.state === "attention" ? "attention" : "idle";
            }
          } else if (sn.state === "attention") {
            // Stand alertly at home spot, turning front-3/4 toward Collie (pending `!` badge sits on pill corner)
            const dxH = sn.homeX - m.x;
            const dyH = sn.homeY - m.y;
            if (Math.hypot(dxH, dyH) > 8) {
              const k = 1 - Math.exp(-4.0 * dt);
              const stepX = dxH * k;
              const stepY = dyH * k;
              const safeDt = Math.max(dt, 1e-3);
              m.x += stepX;
              m.y += stepY;
              m.vx = stepX / safeDt;
              m.vy = stepY / safeDt;
              m.dir = CreaturesMod.resolveDirection(m.vx, m.vy, m.dir);
              m.gaitPhase = (m.gaitPhase + dt * 6.6) % 4;
              m.behavior = "walk";
            } else {
              m.x = sn.homeX;
              m.y = sn.homeY;
              m.vx = 0; m.vy = 0;
              m.dir = collie.x >= m.x ? "SE" : "SW";
              m.behavior = "attention";
            }
          } else if (sn.state === "idle") {
            // Idle (finished working): stroll calmly back to mid-ground home spot, then curl up resting (no zZ!)
            const dxH = sn.homeX - m.x;
            const dyH = sn.homeY - m.y;
            const distH = Math.hypot(dxH, dyH);
            if (distH > 8) {
              const spd = 76;
              const stepD = Math.min(distH, spd * dt);
              const vx = (dxH / distH) * spd;
              const vy = (dyH / distH) * spd;
              m.x += (dxH / distH) * stepD;
              m.y += (dyH / distH) * stepD;
              m.vx = vx;
              m.vy = vy;
              m.dir = CreaturesMod.resolveDirection(vx, vy, m.dir);
              m.gaitPhase = (m.gaitPhase + dt * 5.8) % 4;
              m.behavior = "walk";
            } else {
              m.x = sn.homeX;
              m.y = sn.homeY;
              m.vx = 0;
              m.vy = 0;
              m.behavior = "lie";
              if (m.dir === "NE") m.dir = "SE";
              else if (m.dir === "NW") m.dir = "SW";
            }
          } else {
            // Working: lively 4-direction roaming across open meadow + quick tuft pauses
            const dtx = m.tx - m.x;
            const dty = m.ty - m.y;
            const dTarget = Math.hypot(dtx, dty);
            if (dTarget > 6 && (m.behavior === "trot" || m.behavior === "walk")) {
              const spd = 46;
              const stepD = Math.min(dTarget, spd * dt);
              const vx = (dtx / dTarget) * spd;
              const vy = (dty / dTarget) * spd;
              const resolved = LayoutMod.resolveCollision(m.x + (dtx / dTarget) * stepD, m.y + (dty / dTarget) * stepD, 34);
              m.x = resolved.x;
              m.y = resolved.y;
              m.vx = vx;
              m.vy = vy;
              m.dir = CreaturesMod.resolveDirection(vx, vy, m.dir);
              m.gaitPhase = (m.gaitPhase + dt * 7.4) % 4;
              m.behavior = "trot";
            } else {
              m.vx = 0;
              m.vy = 0;
              m.pauseTimer -= dt;
              if (m.behavior === "trot" || m.behavior === "walk") {
                m.behavior = Math.random() < 0.78 ? "graze" : "idle";
                m.pauseTimer = m.behavior === "graze" ? (2.2 + Math.random() * 2.0) : (0.9 + Math.random() * 0.8);
              }
              if (m.behavior === "graze" && Math.random() < dt * 1.4) {
                const isR = m.dir === "SE" || m.dir === "NE";
                spawnParticle(
                  "crumb",
                  m.x + (isR ? 24 : -24) * sn.scale + (Math.random() - 0.5) * 8,
                  m.y - 5 * sn.scale,
                  (Math.random() - 0.5) * 18,
                  -14 - Math.random() * 12,
                  0.68,
                  theme === "dark" ? "#6ec88a" : "#5aa854",
                  2.4 * sn.scale
                );
              }
              if (m.pauseTimer <= 0) {
                const nextPt = pickRoamTarget(sn, m);
                m.tx = nextPt.x;
                m.ty = nextPt.y;
                m.behavior = "trot";
                m.pauseTimer = 2.2;
              }
            }
          }

          const sheepSpd = Math.hypot(m.vx || 0, m.vy || 0);
          const isSheepMoving = (m.behavior === "trot" || m.behavior === "walk") && sheepSpd > 4;
          m.walkBlend = stepWalkBlend(m.walkBlend, isSheepMoving, dt);
          if (isSheepMoving && CreaturesMod.didCrossFootstepLanding(prevSheepGait, m.gaitPhase)) {
            spawnFootDust(
              m.x,
              m.y,
              m.vx,
              m.vy,
              sn.scale || LayoutMod.depthScale(m.y),
              isSingleSheepLayout,
              isRallying || sheepSpd > 62
            );
          }
        }

        // Runtime soft pairwise sheep repulsion: ONLY moves actively roaming/rallying unpinned sheep; NEVER pushes sleeping/stationary/pinned sheep!
        for (let i = 0; i < liveNodes.length; i++) {
          const sna = liveNodes[i];
          const ma = sheepMotion.get(sna.key);
          if (!ma) continue;
          const aMov = !isTopicCharPinned(sna.key) && ((sna.state === "working") || (isRallying && sna.state !== "scheduled"));
          for (let j = i + 1; j < liveNodes.length; j++) {
            const snb = liveNodes[j];
            const mb = sheepMotion.get(snb.key);
            if (!mb) continue;
            const bMov = !isTopicCharPinned(snb.key) && ((snb.state === "working") || (isRallying && snb.state !== "scheduled"));
            if (!aMov && !bMov) continue;
            const dxP = mb.x - ma.x;
            const dyP = mb.y - ma.y;
            const minDx = 185;
            const minDy = 84;
            const nd = Math.hypot(dxP / minDx, dyP / minDy);
            if (nd < 1.0) {
              const ang = nd > 0.001 ? Math.atan2(dyP / minDy, dxP / minDx) : (i * 1.7 + j);
              const push = (1.0 - nd) * 0.42;
              const px = Math.cos(ang) * push * minDx;
              const py = Math.sin(ang) * push * minDy;
              if (aMov && bMov) {
                const sa = LayoutMod.resolveCollision(ma.x - px * 0.5, ma.y - py * 0.5, 34);
                const sb = LayoutMod.resolveCollision(mb.x + px * 0.5, mb.y + py * 0.5, 34);
                ma.x = sa.x; ma.y = sa.y;
                mb.x = sb.x; mb.y = sb.y;
              } else if (aMov) {
                const sa = LayoutMod.resolveCollision(ma.x - px, ma.y - py, 34);
                ma.x = sa.x; ma.y = sa.y;
              } else {
                const sb = LayoutMod.resolveCollision(mb.x + px, mb.y + py, 34);
                mb.x = sb.x; mb.y = sb.y;
              }
            }
          }
        }
      }

      // Gentle visitor peer dog strolling in the foreground-left visitor meadow
      if (layout && Array.isArray(layout.peerNodes) && layout.peerNodes.length > 0) {
        for (let i = 0; i < layout.peerNodes.length; i++) {
          const pn = layout.peerNodes[i];
          let pm = peerMotion.get(pn.id);
          if (!pm) {
            pm = {
              x: pn.homeX,
              y: pn.homeY,
              tx: pn.homeX,
              ty: pn.homeY,
              vx: 0,
              vy: 0,
              dir: pn.dir || "SE",
              gaitPhase: pn.phase || 0,
              walkBlend: 0,
              pauseTimer: 2.2 + ((i * 1.37) % 3.5),
              moving: false,
              phase: pn.phase || 0,
            };
            peerMotion.set(pn.id, pm);
          }
          if (!pn.online) {
            pm.x += (pn.homeX - pm.x) * Math.min(1, dt * 3);
            pm.y += (pn.homeY - pm.y) * Math.min(1, dt * 3);
            pm.vx = 0;
            pm.vy = 0;
            pm.moving = false;
            pm.walkBlend = stepWalkBlend(pm.walkBlend, false, dt);
            continue;
          }
          const prevPeerGait = pm.gaitPhase;
          const dx = pm.tx - pm.x;
          const dy = pm.ty - pm.y;
          const dist = Math.hypot(dx, dy);
          if (dist < 6) {
            pm.vx = 0;
            pm.vy = 0;
            pm.moving = false;
            pm.pauseTimer -= dt;
            if (pm.pauseTimer <= 0) {
              const ang = Math.random() * Math.PI * 2;
              const rad = 0.4 + Math.random() * 0.6;
              const cand = LayoutMod.resolveCollision(
                pn.homeX + Math.cos(ang) * (pn.roamRx || 26) * rad,
                pn.homeY + Math.sin(ang) * (pn.roamRy || 12) * rad,
                24
              );
              pm.tx = cand.x;
              pm.ty = cand.y;
              pm.pauseTimer = 3.0 + Math.random() * 4.2;
            }
          } else {
            const speed = 28;
            const step = Math.min(dist, speed * dt);
            pm.vx = (dx / dist) * speed;
            pm.vy = (dy / dist) * speed;
            pm.x += (dx / dist) * step;
            pm.y += (dy / dist) * step;
            pm.moving = true;
            pm.dir = CreaturesMod.resolveDirection(pm.vx, pm.vy, pm.dir);
            pm.gaitPhase = (pm.gaitPhase + dt * 6.5) % 4;
          }
          pm.walkBlend = stepWalkBlend(pm.walkBlend, pm.moving, dt);
          if (pm.moving && CreaturesMod.didCrossFootstepLanding(prevPeerGait, pm.gaitPhase)) {
            const peerVariantId = resolvePeerVariantId(pn);
            const peerPetSpec = typeof SpritesMod.resolvePetRenderSpec === "function"
              ? SpritesMod.resolvePetRenderSpec(skinId, "run", peerVariantId)
              : null;
            if (peerPetSpec && peerPetSpec.sheetLayout === "single") {
              spawnFootDust(pm.x, pm.y, pm.vx, pm.vy, LayoutMod.depthScale(pm.y) * 0.88, true, false);
            }
          }
        }
      }

      // Living Weather Ecosystem Particles (disabled in Eco Mode / reduced motion; strictly capped <= 40 active eco particles, zero GC)
      if (!isWindAnimActive()) {
        for (let i = 0; i < MAX_PARTICLES; i++) particles[i].active = false;
        return;
      }
      const pMode = wState.particleMode || "dandelion";
      const ecoKey = (pMode === "rain" || pMode === "thunderstorm" || pMode === "snow" || pMode === "fog")
        ? pMode
        : (wState.resolved || "clear");
      if (ecoKey !== lastEcoWeatherId) {
        lastEcoWeatherId = ecoKey;
        // Clear stale ecosystem particles from previous weather so transitions feel crisp & immediate
        for (let i = 0; i < MAX_PARTICLES; i++) {
          if (particles[i].active && CreaturesMod.ECO_KINDS.has(particles[i].kind)) {
            particles[i].active = false;
          }
        }
        // Pre-seed initial snow / rain particles across the viewport height so preview & live transitions look lush immediately
        if (ecoKey === "snow") {
          for (let i = 0; i < 28; i++) {
            const isNear = i % 5 < 2;
            const r = isNear ? (3.3 + Math.random() * 1.8) : (1.8 + Math.random() * 1.1);
            const vy = isNear ? (68 + Math.random() * 28) : (38 + Math.random() * 18);
            const vx = (-18 - Math.random() * 20) * wState.windSpeed;
            spawnParticle(
              "snow",
              Math.random() * LayoutMod.WORLD_W,
              Math.random() * (LayoutMod.WORLD_H * 0.92),
              vx,
              vy,
              8.0 + Math.random() * 6.0,
              isNear ? "rgba(255, 255, 255, 0.92)" : "rgba(232, 244, 255, 0.68)",
              r
            );
          }
        } else if (ecoKey === "rain" || ecoKey === "thunderstorm") {
          const isStorm = ecoKey === "thunderstorm";
          const seedN = isStorm ? 22 : 18;
          for (let i = 0; i < seedN; i++) {
            spawnParticle(
              "rain",
              Math.random() * (LayoutMod.WORLD_W + 260) - 80,
              Math.random() * (LayoutMod.WORLD_H * 0.88),
              -(isStorm ? 145 : 112) * wState.windSpeed,
              (isStorm ? 780 : 660) + Math.random() * 190,
              0.7 + Math.random() * 0.75,
              isStorm ? "rgba(196, 222, 248, 0.64)" : "rgba(206, 228, 245, 0.58)",
              isStorm ? 1.7 : 1.5
            );
          }
        }
      }

      const ecoSpec = CreaturesMod.getWeatherEcoSpec(ecoKey);
      const maxEco = Math.min(ecoSpec.maxEco, CreaturesMod.MAX_ECO_PARTICLES);
      let ecoCount = CreaturesMod.countEcoParticles(particles);
      const countKind = (k) => {
        let n = 0;
        for (let i = 0; i < MAX_PARTICLES; i++) if (particles[i].active && particles[i].kind === k) n++;
        return n;
      };

      if (ecoCount < maxEco) {
        if (ecoKey === "clear") {
          // 2-3 hand-painted butterflies (warm yellow & creamy white wings) fluttering low over sunlit grass
          if (countKind("butterfly") < ecoSpec.butterflies && Math.random() < dt * 1.4) {
            const isYellow = Math.random() < 0.62;
            spawnParticle(
              "butterfly",
              LayoutMod.WALKABLE_BOUNDS.minX + Math.random() * (LayoutMod.WALKABLE_BOUNDS.maxX - LayoutMod.WALKABLE_BOUNDS.minX),
              LayoutMod.WALKABLE_BOUNDS.minY + Math.random() * (LayoutMod.WALKABLE_BOUNDS.maxY - LayoutMod.WALKABLE_BOUNDS.minY),
              (Math.random() < 0.5 ? -1 : 1) * (20 + Math.random() * 16),
              (Math.random() - 0.5) * 10,
              9.0 + Math.random() * 5.0,
              isYellow ? "#f9d668" : "#fff8e6",
              6.2 + Math.random() * 1.8
            );
            ecoCount++;
          }
          // Gentle drifting dandelion fluff
          if (ecoCount < maxEco && countKind("dandelion") < ecoSpec.dandelions && Math.random() < dt * 1.8) {
            spawnParticle(
              "dandelion",
              Math.random() * LayoutMod.WORLD_W,
              LayoutMod.WORLD_H * (0.26 + Math.random() * 0.58),
              (16 + Math.random() * 18) * wState.windSpeed,
              -3 + Math.random() * 8,
              6.0 + Math.random() * 3.5,
              "#fffcf0",
              2.3
            );
          }
        } else if (ecoKey === "rain" || ecoKey === "thunderstorm") {
          const isStorm = ecoKey === "thunderstorm";
          const rainBudget = Math.min(isStorm ? 4 : 3, Math.max(0, ecoSpec.rain - countKind("rain")), maxEco - ecoCount);
          for (let i = 0; i < rainBudget; i++) {
            spawnParticle(
              "rain",
              Math.random() * (LayoutMod.WORLD_W + 320) - 100,
              -20 - Math.random() * 180,
              -(isStorm ? 145 : 112) * wState.windSpeed,
              (isStorm ? 780 : 660) + Math.random() * 190,
              1.45 * WORLD_SCALE,
              isStorm ? "rgba(196, 222, 248, 0.62)" : "rgba(206, 228, 245, 0.55)",
              isStorm ? 1.7 : 1.5
            );
            ecoCount++;
          }
          // Tiny puddle ripple rings on grass / dirt road
          if (ecoCount < maxEco && countKind("ripple") < ecoSpec.ripples && Math.random() < dt * (isStorm ? 6.8 : 5.5)) {
            spawnParticle(
              "ripple",
              LayoutMod.WALKABLE_BOUNDS.minX + Math.random() * (LayoutMod.WALKABLE_BOUNDS.maxX - LayoutMod.WALKABLE_BOUNDS.minX),
              LayoutMod.WALKABLE_BOUNDS.minY + Math.random() * (LayoutMod.WALKABLE_BOUNDS.maxY - LayoutMod.WALKABLE_BOUNDS.minY),
              0,
              0,
              0.82 + Math.random() * 0.35,
              "rgba(220, 238, 248, 0.58)",
              3.0
            );
          }
        } else if (ecoKey === "snow") {
          // Layered drifting snowflakes: background fine flakes + foreground soft flakes
          const snowBudget = Math.min(3, Math.max(0, (ecoSpec.snow || 34) - countKind("snow")), maxEco - ecoCount);
          for (let i = 0; i < snowBudget; i++) {
            const isNear = Math.random() < 0.42;
            const r = isNear ? (3.2 + Math.random() * 1.6) : (1.7 + Math.random() * 1.0);
            const vy = isNear ? (68 + Math.random() * 28) : (38 + Math.random() * 18);
            const vx = (-18 - Math.random() * 20) * wState.windSpeed;
            spawnParticle(
              "snow",
              Math.random() * (LayoutMod.WORLD_W + 240) - 80,
              -16 - Math.random() * 120,
              vx,
              vy,
              13.0 * WORLD_SCALE + Math.random() * 5.0,
              isNear ? "rgba(255, 255, 255, 0.90)" : "rgba(232, 244, 255, 0.62)",
              r
            );
            ecoCount++;
          }
        } else if (ecoKey === "night" || pMode === "firefly") {
          // 8-12 softly breathing warm-gold fireflies wandering over the grass
          if (countKind("firefly") < (ecoSpec.fireflies || 11) && Math.random() < dt * 3.4) {
            spawnParticle(
              "firefly",
              LayoutMod.WORLD_W * (0.12 + Math.random() * 0.76),
              LayoutMod.WORLD_H * (0.50 + Math.random() * 0.40),
              (Math.random() - 0.5) * 16,
              (Math.random() - 0.5) * 10,
              4.8 + Math.random() * 3.2,
              "#ffe78a",
              3.4 + Math.random() * 1.6
            );
          }
        } else if (ecoKey === "golden" || ecoKey === "dawn") {
          const dustCol = ecoKey === "dawn" ? "#ffdbc4" : "#ffd584";
          if (countKind("gold-dust") < (ecoSpec.goldDust || 12) && Math.random() < dt * 2.8) {
            spawnParticle(
              "gold-dust",
              Math.random() * LayoutMod.WORLD_W,
              LayoutMod.WORLD_H * (0.20 + Math.random() * 0.64),
              (16 + Math.random() * 18) * wState.windSpeed,
              -3 + Math.random() * 8,
              5.5 + Math.random() * 3.2,
              dustCol,
              2.6
            );
          }
        } else if (ecoKey === "overcast" || ecoKey === "fog" || ecoKey === "cloudy") {
          const mistTarget = ecoSpec.mist || 8;
          if (countKind("mist") < mistTarget && Math.random() < dt * (ecoKey === "fog" ? 2.4 : 1.6)) {
            spawnParticle(
              "mist",
              Math.random() * LayoutMod.WORLD_W,
              LayoutMod.WORLD_H * (0.26 + Math.random() * 0.58),
              (15 + Math.random() * 16) * wState.windSpeed,
              -2 + Math.random() * 5,
              6.5 + Math.random() * 3.8,
              ecoKey === "fog" ? "#eaf2f4" : "#d6e2e8",
              ecoKey === "fog" ? 3.2 : 2.4
            );
          }
          if (ecoKey === "cloudy" && ecoCount < maxEco && countKind("dandelion") < (ecoSpec.dandelions || 5) && Math.random() < dt * 1.4) {
            spawnParticle(
              "dandelion",
              Math.random() * LayoutMod.WORLD_W,
              LayoutMod.WORLD_H * (0.28 + Math.random() * 0.54),
              (16 + Math.random() * 16) * wState.windSpeed,
              -2 + Math.random() * 6,
              6.0 + Math.random() * 3.0,
              "#fffcf0",
              2.2
            );
          }
        }
      }

      // Sparse wind-blown leaves / grass wisps ONLY during strong wind (windKmh >= 20, strictly capped <= 6!)
      const leafRate = Number(wState.leafRate || 0);
      if (leafRate > 0.05 && ecoCount < CreaturesMod.MAX_ECO_PARTICLES) {
        const maxLeaves = Math.min(6, Math.max(1, Math.round(leafRate * 6)));
        if (countKind("leaf") < maxLeaves && Math.random() < dt * (0.65 + leafRate * 1.4)) {
          const isStormDir = wState.condition === "rain" || wState.condition === "thunderstorm" || wState.condition === "snow";
          const dir = isStormDir ? -1 : 1;
          const isNightLeaf = wState.nightAlpha > 0.5;
          const isBambooLeaf = getSkinScene()?.leafStyle === "bamboo";
          const leafColors = isBambooLeaf
            ? (isNightLeaf
              ? ["rgba(62, 102, 88, 0.78)", "rgba(84, 124, 108, 0.72)"]
              : ["rgba(62, 96, 68, 0.84)", "rgba(92, 122, 82, 0.78)", "rgba(138, 126, 78, 0.74)"])
            : (isNightLeaf
              ? ["rgba(84, 128, 96, 0.72)", "rgba(104, 146, 110, 0.66)"]
              : ["rgba(116, 156, 68, 0.80)", "rgba(154, 178, 76, 0.74)", "rgba(182, 152, 74, 0.72)"]);
          spawnParticle(
            "leaf",
            dir > 0 ? (-20 + Math.random() * 240) : (LayoutMod.WORLD_W - 240 + Math.random() * 260),
            110 + Math.random() * 520,
            dir * (88 + Math.random() * 72) * Math.max(1, wState.windSpeed * 0.72),
            18 + Math.random() * 24,
            5.2 + Math.random() * 3.2,
            leafColors[Math.floor(Math.random() * leafColors.length)],
            (isBambooLeaf ? 5.2 : 3.6) + Math.random() * 1.6
          );
        }
      }

      // Advance fixed particle pool
      for (let i = 0; i < MAX_PARTICLES; i++) {
        const p = particles[i];
        if (!p.active) continue;
        p.life += dt;
        if (p.life >= p.maxLife) {
          p.active = false;
          continue;
        }
        if (p.kind === "dust") {
          p.vx *= Math.exp(-3.2 * dt);
          p.vy *= Math.exp(-2.4 * dt);
          p.x += p.vx * dt;
          p.y += p.vy * dt;
          p.r += 3.2 * dt;
        } else if (p.kind === "crumb") {
          p.x += p.vx * dt;
          p.y += p.vy * dt;
          p.vy += 42 * dt;
        } else if (p.kind === "ring") {
          p.r += 78 * dt;
        } else if (p.kind === "ripple") {
          p.r += 24 * dt;
        } else if (p.kind === "rain") {
          p.x += p.vx * dt;
          p.y += p.vy * dt;
          if (p.y > LayoutMod.WORLD_H - 30) p.active = false;
        } else if (p.kind === "snow") {
          p.x += (p.vx + Math.sin(animClock * 1.5 + p.phase) * 22) * dt;
          p.y += p.vy * dt;
          if (p.y > LayoutMod.WORLD_H - 20 || p.x < -120 || p.x > LayoutMod.WORLD_W + 120) p.active = false;
        } else if (p.kind === "butterfly") {
          p.x += (p.vx + Math.sin(animClock * 1.6 + p.phase) * 18) * dt;
          p.y += (p.vy + Math.cos(animClock * 2.4 + p.phase) * 16) * dt;
          if (p.x < LayoutMod.WALKABLE_BOUNDS.minX || p.x > LayoutMod.WALKABLE_BOUNDS.maxX) p.vx = -p.vx;
          if (p.y < LayoutMod.WALKABLE_BOUNDS.minY || p.y > LayoutMod.WALKABLE_BOUNDS.maxY) p.vy = -p.vy;
        } else if (p.kind === "firefly") {
          p.x += (p.vx + Math.sin(animClock * 1.4 + p.phase) * 14) * dt;
          p.y += (p.vy + Math.cos(animClock * 1.8 + p.phase) * 9) * dt;
        } else if (p.kind === "heart") {
          p.x += (p.vx + Math.sin(animClock * 5.0 + p.phase) * 14) * dt;
          p.y += p.vy * dt;
          p.vy *= Math.pow(0.86, dt * 6);
        } else if (p.kind === "star") {
          p.x += p.vx * dt;
          p.y += p.vy * dt;
          p.vx *= Math.pow(0.90, dt * 6);
          p.vy += 12 * dt; // gentle float up then slow hover
        } else if (p.kind === "leaf") {
          p.x += (p.vx + Math.sin(animClock * 2.6 + p.phase) * 28) * dt;
          p.y += (p.vy + Math.cos(animClock * 3.2 + p.phase) * 18) * dt;
          if (p.x < -140 || p.x > LayoutMod.WORLD_W + 140 || p.y > LayoutMod.WORLD_H - 10) p.active = false;
        } else {
          p.x += p.vx * dt;
          p.y += (p.vy + Math.sin(animClock * 1.2 + p.phase) * 8) * dt;
        }
      }
    }

    /* ---------------- Layer 1: Backdrop ---------------- */
    function drawBackdropLayer(targetCtx, wState) {
      const dayImg = assets.getImage("backdrop-day");
      const nightImg = assets.getImage("backdrop-night");
      const W = LayoutMod.WORLD_W;
      const H = LayoutMod.WORLD_H;

      if (!dayImg && !nightImg) {
        targetCtx.fillStyle = wState.nightAlpha > 0.5 ? "#1b2c3a" : "#8fb877";
        targetCtx.fillRect(0, 0, W, H);
        return;
      }

      const na = clamp(wState.nightAlpha, 0, 1);
      if (na <= 0.005) {
        if (dayImg) targetCtx.drawImage(dayImg, 0, 0, W, H);
      } else if (na >= 0.995) {
        if (nightImg) targetCtx.drawImage(nightImg, 0, 0, W, H);
        else if (dayImg) targetCtx.drawImage(dayImg, 0, 0, W, H);
      } else {
        if (dayImg) targetCtx.drawImage(dayImg, 0, 0, W, H);
        if (nightImg) {
          targetCtx.save();
          targetCtx.globalAlpha = na;
          targetCtx.drawImage(nightImg, 0, 0, W, H);
          targetCtx.restore();
        }
      }
    }

    /* ---------------- Layer 2: WeatherEngine Atmosphere ---------------- */
    function drawWeatherLayer(targetCtx, wState) {
      const W = LayoutMod.WORLD_W;
      const H = LayoutMod.WORLD_H;

      // Vertical sky-to-meadow color grade
      const grad = targetCtx.createLinearGradient(0, 0, 0, H);
      grad.addColorStop(0, wState.gradTopRgba);
      grad.addColorStop(0.55, wState.tintRgba);
      grad.addColorStop(1, wState.gradBottomRgba);
      targetCtx.fillStyle = grad;
      targetCtx.fillRect(0, 0, W, H);

      // Gentle diagonal sunbeams on Clear / Dawn / Dusk (disabled in Eco Mode)
      if (effectsEnabled && wState.sunRaysAlpha > 0.015) {
        const sr = wState.sunRayColor || [255, 232, 168];
        const rgb = `${Math.round(sr[0])}, ${Math.round(sr[1])}, ${Math.round(sr[2])}`;
        targetCtx.save();
        targetCtx.globalCompositeOperation = "screen";
        const rayGrad = targetCtx.createLinearGradient(120 * WORLD_SCALE, 0, 1080 * WORLD_SCALE, 760 * WORLD_SCALE);
        rayGrad.addColorStop(0, `rgba(${rgb}, ${(wState.sunRaysAlpha * 0.76).toFixed(3)})`);
        rayGrad.addColorStop(0.55, `rgba(${rgb}, ${(wState.sunRaysAlpha * 0.28).toFixed(3)})`);
        rayGrad.addColorStop(1, `rgba(${rgb}, 0)`);
        targetCtx.fillStyle = rayGrad;
        targetCtx.beginPath();
        targetCtx.moveTo(0, 0);
        targetCtx.lineTo(860 * WORLD_SCALE, 0);
        targetCtx.lineTo(1320 * WORLD_SCALE, 960 * WORLD_SCALE);
        targetCtx.lineTo(280 * WORLD_SCALE, 960 * WORLD_SCALE);
        targetCtx.closePath();
        targetCtx.fill();
        targetCtx.restore();
      }

      // Soft frost sheen over meadow during snowy weather
      if (wState.frostAlpha > 0.015) {
        const frost = targetCtx.createLinearGradient(0, H * 0.42, 0, H);
        frost.addColorStop(0, "rgba(232, 244, 255, 0)");
        frost.addColorStop(0.55, `rgba(236, 246, 255, ${(wState.frostAlpha * 0.55).toFixed(3)})`);
        frost.addColorStop(1, `rgba(244, 250, 255, ${(wState.frostAlpha * 0.92).toFixed(3)})`);
        targetCtx.fillStyle = frost;
        targetCtx.fillRect(0, H * 0.42, W, H * 0.58);
      }

      // Subtle cinematic radial vignette (disabled in Eco Mode)
      if (effectsEnabled && wState.vignetteAlpha > 0.01) {
        const vig = targetCtx.createRadialGradient(W * 0.5, H * 0.48, W * 0.28, W * 0.5, H * 0.5, W * 0.72);
        vig.addColorStop(0, "rgba(0,0,0,0)");
        vig.addColorStop(1, `rgba(14, 18, 22, ${wState.vignetteAlpha.toFixed(3)})`);
        targetCtx.fillStyle = vig;
        targetCtx.fillRect(0, 0, W, H);
      }
    }

    function atmosphereCacheSig(wState) {
      const naBucket = Math.round(clamp(wState.nightAlpha, 0, 1) * 100);
      const fgBucket = Math.round(clamp(wState.fogAlpha || 0, 0, 1) * 50);
      const frBucket = Math.round(clamp(wState.frostAlpha || 0, 0, 1) * 50);
      return `${skinId}|${naBucket}|${wState.resolved}|${wState.period || "day"}|${wState.condition || "clear"}|${fgBucket}|${frBucket}|${backdropImgRev}|${effectsEnabled ? 1 : 0}`;
    }

    function rebuildSkyForegroundCache(wState) {
      if (!skyFgCache || !skyFgCacheCtx || !worldBackdropCache) {
        skyFgCacheReady = false;
        return false;
      }
      const isNight = wState.nightAlpha > 0.5;
      const maskImg = assets.getImage(isNight ? "backdrop-fg-mask-night" : "backdrop-fg-mask-day")
        || assets.getImage(isNight ? "backdrop-fg-mask-day" : "backdrop-fg-mask-night");
      if (!maskImg) {
        skyFgCacheReady = false;
        return false;
      }
      skyFgCacheCtx.setTransform(1, 0, 0, 1, 0, 0);
      skyFgCacheCtx.globalCompositeOperation = "source-over";
      skyFgCacheCtx.clearRect(0, 0, WORLD_CACHE_W, SKY_OCCLUSION_MASK_H);
      skyFgCacheCtx.drawImage(
        worldBackdropCache,
        0, 0, WORLD_CACHE_W, SKY_OCCLUSION_MASK_H,
        0, 0, WORLD_CACHE_W, SKY_OCCLUSION_MASK_H
      );
      skyFgCacheCtx.globalCompositeOperation = "destination-in";
      skyFgCacheCtx.drawImage(maskImg, 0, 0, WORLD_CACHE_W, SKY_OCCLUSION_MASK_H);
      skyFgCacheCtx.globalCompositeOperation = "source-over";
      skyFgCacheReady = true;
      return true;
    }

    function ensureWorldBackdropCache(wState) {
      if (!worldBackdropCache || !worldBackdropCacheCtx) return false;
      const nextKey = atmosphereCacheSig(wState);
      if (worldBackdropCacheKey === nextKey) return true;
      const sx = WORLD_CACHE_W / LayoutMod.WORLD_W;
      const sy = WORLD_CACHE_H / LayoutMod.WORLD_H;
      worldBackdropCacheCtx.setTransform(sx, 0, 0, sy, 0, 0);
      worldBackdropCacheCtx.imageSmoothingEnabled = true;
      worldBackdropCacheCtx.imageSmoothingQuality = "high";
      drawBackdropLayer(worldBackdropCacheCtx, wState);
      drawWeatherLayer(worldBackdropCacheCtx, wState);
      worldBackdropCacheKey = nextKey;
      rebuildSkyForegroundCache(wState);
      return true;
    }

    function ensureBackdropCache(wState) {
      if (!backdropCache || !backdropCacheCtx || canvas.width <= 0 || canvas.height <= 0) return false;
      const nextKey = `${canvas.width}x${canvas.height}|${camera.state.tx.toFixed(1)},${camera.state.ty.toFixed(1)},${camera.state.scale.toFixed(4)}|${atmosphereCacheSig(wState)}`;
      if (backdropCacheKey === nextKey) {
        backdropCacheHits++;
        return true;
      }
      if (backdropCache.width !== canvas.width || backdropCache.height !== canvas.height) {
        backdropCache.width = canvas.width;
        backdropCache.height = canvas.height;
      }
      backdropCacheCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const scBg = getSkinScene();
      backdropCacheCtx.fillStyle = wState.nightAlpha > 0.5
        ? ((scBg && scBg.nightBgFallback) || "#0d1620")
        : ((scBg && scBg.dayBgFallback) || "#5c7d4d");
      backdropCacheCtx.fillRect(0, 0, viewW, viewH);
      backdropCacheCtx.save();
      camera.applyTransform(backdropCacheCtx);
      backdropCacheCtx.imageSmoothingEnabled = true;
      backdropCacheCtx.imageSmoothingQuality = "high";
      if (ensureWorldBackdropCache(wState)) {
        backdropCacheCtx.drawImage(worldBackdropCache, 0, 0, LayoutMod.WORLD_W, LayoutMod.WORLD_H);
      } else {
        drawBackdropLayer(backdropCacheCtx, wState);
        drawWeatherLayer(backdropCacheCtx, wState);
      }
      backdropCacheCtx.restore();
      backdropCacheKey = nextKey;
      backdropCacheBuilds++;
      return true;
    }

    /* ---------------- Helper: Cached Crisp Wooden/Glass Micro Plaque (0 per-frame shadowBlur / measureText!) ---------------- */
    function getPlaqueSprite(text, subText, accentColor, pal, opts) {
      const o = opts || {};
      const fSize = o.fontSize || 14;
      const sSize = o.subSize || 12;
      const hl = o.highlight ? 1 : 0;
      const key = `${text}|${subText || ""}|${accentColor || ""}|${hl}|${fSize}|${sSize}|${pal.plaqueBg}`;
      const hit = plaqueCache.get(key);
      if (hit) {
        plaqueCacheHits++;
        return hit;
      }
      if (typeof document === "undefined") return null;

      // Measure & bake ONCE into an offscreen 2x retina canvas (shadowBlur runs ONCE on cache build, NEVER per frame!)
      const sc = UI_CACHE_SCALE;
      const pad = 12; // shadow margin around plaque
      const tmp = document.createElement("canvas");
      const tctx = tmp.getContext("2d");
      tctx.font = `600 ${fSize}px ${FONT_SANS}`;
      const w1 = tctx.measureText(text).width;
      tctx.font = `500 ${sSize}px ${FONT_MONO}`;
      const w2 = subText ? tctx.measureText(subText).width : 0;
      const padX = 12;
      const pw = Math.ceil(Math.max(w1, w2) + padX * 2 + (accentColor ? 10 : 0));
      const ph = subText ? 40 : 26;

      tmp.width = Math.ceil((pw + pad * 2) * sc);
      tmp.height = Math.ceil((ph + pad * 2) * sc);
      tctx.setTransform(sc, 0, 0, sc, 0, 0);

      // Soft drop shadow baked cleanly ONCE inside offscreen cache
      tctx.save();
      tctx.shadowColor = "rgba(0, 0, 0, 0.22)";
      tctx.shadowBlur = 8;
      tctx.shadowOffsetY = 2;
      tctx.fillStyle = pal.plaqueBg;
      roundRect(tctx, pad, pad, pw, ph, 8);
      tctx.fill();
      tctx.restore();

      tctx.strokeStyle = hl ? pal.amber : pal.plaqueBorder;
      tctx.lineWidth = hl ? 2 : 1.25;
      roundRect(tctx, pad, pad, pw, ph, 8);
      tctx.stroke();

      let textX = pad + padX;
      if (accentColor) {
        tctx.fillStyle = accentColor;
        tctx.beginPath();
        tctx.arc(pad + padX + 3, pad + (subText ? 13 : ph / 2), 4, 0, Math.PI * 2);
        tctx.fill();
        textX += 11;
      }

      tctx.fillStyle = pal.plaqueText;
      tctx.font = `600 ${fSize}px ${FONT_SANS}`;
      tctx.textBaseline = "middle";
      tctx.fillText(text, textX, pad + (subText ? 13 : ph / 2 + 0.5));

      if (subText) {
        tctx.fillStyle = pal.plaqueSub;
        tctx.font = `600 ${sSize}px ${FONT_MONO}`;
        tctx.fillText(subText, pad + padX, pad + 29);
      }

      const entry = { canvas: tmp, w: pw, h: ph, pad };
      lruSet(plaqueCache, key, entry, 64);
      plaqueCacheBuilds++;
      return entry;
    }

    function drawWorldPlaque(x, y, text, subText, accentColor, pal, opts) {
      const sprite = getPlaqueSprite(text, subText, accentColor, pal, opts);
      if (sprite) {
        const bx = x - sprite.w / 2;
        const by = y - sprite.h / 2;
        ctx.drawImage(sprite.canvas, bx - sprite.pad, by - sprite.pad, sprite.w + sprite.pad * 2, sprite.h + sprite.pad * 2);
        return { x: bx, y: by, w: sprite.w, h: sprite.h };
      }
      return { x: x - 50, y: y - 13, w: 100, h: 26 };
    }

    function drawPinButton(cx, cy, pinned, hovered, pal) {
      const r = 11;
      ctx.save();
      ctx.fillStyle = pinned
        ? "#e38c28"
        : hovered
          ? "rgba(227, 140, 40, 0.22)"
          : "rgba(128, 128, 128, 0.14)";
      ctx.strokeStyle = pinned ? "#ffffff" : (hovered ? "#e38c28" : pal.plaqueBorder);
      ctx.lineWidth = pinned ? 1.4 : 1.0;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Crisp vector pushpin glyph (zero emoji tofu!)
      ctx.translate(cx, cy);
      ctx.rotate(pinned ? 0 : 0.42);
      ctx.strokeStyle = pinned ? "#ffffff" : pal.plaqueSub;
      ctx.fillStyle = pinned ? "#ffffff" : pal.plaqueSub;
      ctx.lineWidth = 1.4;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      // Pin head + body
      ctx.beginPath();
      ctx.moveTo(-3.2, -4.4);
      ctx.lineTo(3.2, -4.4);
      ctx.lineTo(2.4, -0.4);
      ctx.lineTo(4.2, 1.4);
      ctx.lineTo(-4.2, 1.4);
      ctx.lineTo(-2.4, -0.4);
      ctx.closePath();
      ctx.fill();
      // Pin needle
      ctx.beginPath();
      ctx.moveTo(0, 1.4);
      ctx.lineTo(0, 5.4);
      ctx.stroke();
      ctx.restore();
      return { x: cx - r - 2, y: cy - r - 2, w: (r + 2) * 2, h: (r + 2) * 2 };
    }

    /* ---------------- Layer 3: Aligned Landmarks ---------------- */
    function drawWindmillBlades(wState) {
      const wm = layout.windmill;
      const wmOverride = getSkinScene()?.windmillHub;
      const hubX = wmOverride ? wmOverride.hubX * WORLD_SCALE : wm.hubX;
      const hubY = wmOverride ? wmOverride.hubY * WORLD_SCALE : wm.hubY;
      const bSize = wmOverride ? wmOverride.bladeSize * WORLD_SCALE : wm.bladeSize;
      const isNightWm = wState.nightAlpha > 0.5;
      const bladesImg = isNightWm && typeof assets.getBakedImage === "function"
        ? assets.getBakedImage("windmill-blades", "brightness(0.72) saturate(0.84)", false)
        : assets.getImage("windmill-blades");
      if (bladesImg) {
        ctx.save();
        ctx.translate(hubX, hubY);
        ctx.rotate(windmillAngle);
        ctx.globalAlpha = isNightWm ? 0.92 : 1.0;
        ctx.drawImage(bladesImg, -bSize / 2, -bSize / 2, bSize, bSize);
        ctx.restore();
      }
    }

    function drawLandmarksLayer(pal, wState) {
      if (isGameSandbox()) {
        drawWindmillBlades(wState);
        return;
      }
      const store = global.ColliePastureStore;
      const nowPerf = performance.now();

      // 1. Barn + Grain Silo (Default hidden overhead card -> hover popup + pinnable + tall 54px 24h bar chart!)
      const activeLm = getActiveLandmarks();
      const silo = activeLm.silo;
      hitItems.push({ kind: "silo", id: "silo", data: model?.tokens, x: silo.x, y: silo.y, w: silo.w, h: silo.h });
      const tok = model?.tokens;
      const isSiloPinHover = hoveredTarget && hoveredTarget.kind === "overlay-pin" && hoveredTarget.id === "silo";
      const siloHover = (hoveredTarget && hoveredTarget.kind === "silo") || isSiloPinHover;
      if (siloHover) {
        siloOverlayHoverUntil = nowPerf + 260;
      }
      const showSiloCard = Boolean(pinnedOverlays.silo || siloHover || nowPerf < siloOverlayHoverUntil);
      if (siloHover && CreaturesMod) {
        CreaturesMod.drawHoverFocusRing(ctx, silo.x + silo.w * 0.5, silo.y + silo.h - 14, silo.w * 0.44, 28, pal.ok, animClock);
      }

      if (showSiloCard) {
        const hours = tok?.hourlyTurns || [];
        const hasBars = hours.some((v) => v > 0);
        const cardW = 246;
        const chartH = 54;
        const cardH = hasBars ? (54 + chartH + 18) : 54;
        const cx0 = clamp(silo.badgeX - cardW / 2, 18, LayoutMod.WORLD_W - cardW - 18);
        const cy0 = Math.max(76, silo.badgeY - (hasBars ? 38 : 16));

        ctx.save();
        ctx.fillStyle = pal.plaqueBg;
        ctx.strokeStyle = (siloHover || pinnedOverlays.silo) ? pal.ok : pal.plaqueBorder;
        ctx.lineWidth = (siloHover || pinnedOverlays.silo) ? 1.7 : 1.1;
        roundRect(ctx, cx0, cy0, cardW, cardH, 12);
        ctx.fill();
        ctx.stroke();

        // Header dot + main title + subtitle
        ctx.fillStyle = pal.ok;
        ctx.beginPath();
        ctx.arc(cx0 + 13, cy0 + 17, 4, 0, Math.PI * 2);
        ctx.fill();

        const lbls = getSkinScene()?.labels;
        const siloTag = (lbls && lbls.siloCard) || "粮仓";
        const siloMain = tok && tok.todayTokens ? `${siloTag} · 今日 ${store.formatTokenShort(tok.todayTokens)}` : `${siloTag} · Token 产量`;
        const siloSub = tok && tok.weekTokens ? `7d ${store.formatTokenShort(tok.weekTokens)}${tok.peakWindow ? " · 峰 " + tok.peakWindow : ""}` : "点击查看 24h 火力与复盘";
        ctx.fillStyle = pal.plaqueText;
        ctx.font = `700 13px ${FONT_SANS}`;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(siloMain, cx0 + 23, cy0 + 17);

        ctx.fillStyle = pal.plaqueSub;
        ctx.font = `500 11px ${FONT_SANS}`;
        ctx.fillText(siloSub, cx0 + 13, cy0 + 35);

        // Tall 54px 24h firepower bar chart
        if (hasBars) {
          const maxH = Math.max(1, ...hours);
          const gx0 = cx0 + 12;
          const gyBottom = cy0 + 48 + chartH;
          const gw = cardW - 24;
          // Subtle 50% horizontal guide & baseline
          ctx.strokeStyle = wState.nightAlpha > 0.5 ? "rgba(255,255,255,0.08)" : "rgba(42,34,24,0.09)";
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(gx0, gyBottom - chartH * 0.5);
          ctx.lineTo(gx0 + gw, gyBottom - chartH * 0.5);
          ctx.moveTo(gx0, gyBottom + 0.5);
          ctx.lineTo(gx0 + gw, gyBottom + 0.5);
          ctx.stroke();

          const step = gw / 24;
          const barW = Math.max(3.5, step - 2.2);
          for (let h = 0; h < 24; h++) {
            const val = hours[h] || 0;
            const isPeak = val === maxH && val > 0;
            const bh = val > 0 ? Math.max(5, Math.round((val / maxH) * (chartH - 4))) : 2;
            const bx = gx0 + h * step + (step - barW) * 0.5;
            const by = gyBottom - bh;
            ctx.fillStyle = isPeak ? "#e89a2c" : val > 0 ? pal.ok : (wState.nightAlpha > 0.5 ? "rgba(255,255,255,0.14)" : "rgba(42,34,24,0.14)");
            roundRect(ctx, bx, by, barW, bh, Math.min(2.5, bh * 0.4));
            ctx.fill();
          }

          // Clean axis labels (0h / 12h / 23h) + peak count
          ctx.fillStyle = pal.plaqueSub;
          ctx.font = `600 9.5px ${FONT_MONO}`;
          ctx.textBaseline = "top";
          ctx.textAlign = "left";
          ctx.fillText("0h", gx0, gyBottom + 3);
          ctx.textAlign = "center";
          ctx.fillText("12h", gx0 + gw * 0.5, gyBottom + 3);
          ctx.textAlign = "right";
          ctx.fillText(`23h · 峰 ${maxH}`, gx0 + gw, gyBottom + 3);
        }
        ctx.restore();

        // Card hit area (keeps hover alive & opens silo drawer on click)
        hitItems.push({ kind: "silo", id: "silo", data: model?.tokens, x: cx0, y: cy0, w: cardW, h: cardH });
        // Pin button hit area (higher z-priority -> toggles pin without opening drawer!)
        const pinRect = drawPinButton(cx0 + cardW - 18, cy0 + 18, pinnedOverlays.silo, isSiloPinHover, pal);
        hitItems.push({ kind: "overlay-pin", id: "silo", data: { pinned: pinnedOverlays.silo }, ...pinRect });
      }

      // 2. Dog Feeding Station (Default hidden overhead card -> hover popup + pinnable; bowl=5h, sack=7d!)
      const tr = activeLm.trough;
      hitItems.push({ kind: "trough", id: "trough", data: model?.quota, x: tr.x, y: tr.y, w: tr.w, h: tr.h });
      const q = model?.quota;
      const isTrPinHover = hoveredTarget && hoveredTarget.kind === "overlay-pin" && hoveredTarget.id === "trough";
      const trHover = (hoveredTarget && hoveredTarget.kind === "trough") || isTrPinHover;
      if (trHover) {
        troughOverlayHoverUntil = nowPerf + 260;
      }
      const minPct = q?.available ? Number(q.minPct ?? 100) : 100;
      const isLowQuota = Boolean(q?.available && (q.over || minPct < 20));
      const showTroughCard = Boolean(pinnedOverlays.trough || trHover || nowPerf < troughOverlayHoverUntil);
      const qColor = !q?.available
        ? pal.plaqueSub
        : (q.over || minPct < 20)
          ? pal.danger
          : minPct < 50
            ? pal.warn
            : pal.ok;
      if (trHover && CreaturesMod) {
        CreaturesMod.drawHoverFocusRing(ctx, tr.x + tr.w * 0.5, tr.y + tr.h - 10, tr.w * 0.46, 20, qColor, animClock);
      }

      if (showTroughCard) {
        const p5 = q?.available && q.w5h ? clamp(Number(q.w5h.remaining_pct || 0), 0, 100) : null;
        const p7 = q?.available && q.w7d ? clamp(Number(q.w7d.remaining_pct || 0), 0, 100) : null;
        const hasBars = Boolean(q?.available && (p5 !== null || p7 !== null));
        const costDisp = q?.costDisplay && q.costDisplay.visible ? q.costDisplay : null;
        const hasCostLine = Boolean(costDisp);
        const cardW = 256;
        const baseH = hasBars ? (isLowQuota ? 78 : 64) : 40;
        const cardH = baseH + (hasCostLine ? 19 : 0);
        const px0 = clamp(tr.badgeX - cardW / 2, 16, LayoutMod.WORLD_W - cardW - 16);
        const py0 = tr.y - cardH - 8;

        ctx.save();
        ctx.fillStyle = pal.plaqueBg;
        ctx.strokeStyle = isLowQuota ? pal.danger : ((trHover || pinnedOverlays.trough) ? qColor : pal.plaqueBorder);
        ctx.lineWidth = (trHover || pinnedOverlays.trough || isLowQuota) ? 1.6 : 1.1;
        roundRect(ctx, px0, py0, cardW, cardH, 11);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = qColor;
        ctx.beginPath();
        ctx.arc(px0 + 13, py0 + 18, 4, 0, Math.PI * 2);
        ctx.fill();

        const provTag = q?.available && q.primaryShortName ? q.primaryShortName : "";
        const troughTag = (getSkinScene()?.labels?.troughCard) || "狗粮";
        const qText = q?.available
          ? `${provTag ? provTag + " · " : troughTag + " · "}5h ${p5 !== null ? Math.round(p5) + "%" : "--"} · 7d ${p7 !== null ? Math.round(p7) + "%" : "--"}`
          : `${troughTag} · 额度未接`;
        ctx.fillStyle = pal.plaqueText;
        ctx.font = `700 12px ${FONT_SANS}`;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        const maxTitleW = cardW - 56;
        let drawnTitle = qText;
        if (ctx.measureText(drawnTitle).width > maxTitleW) {
          while (drawnTitle.length > 6 && ctx.measureText(drawnTitle + "…").width > maxTitleW) {
            drawnTitle = drawnTitle.slice(0, -1);
          }
          drawnTitle += "…";
        }
        ctx.fillText(drawnTitle, px0 + 23, py0 + 18);

        let nextRowY = py0 + 42;
        if (hasBars) {
          const barColorFor = (pct) => (pct < 20 ? "#de544c" : pct < 50 ? "#e39a2a" : "#3ea36a");
          const halfW = (cardW - 30) / 2;
          const barRowY = nextRowY;
          const drawMiniBar = (bx, label, pct) => {
            ctx.fillStyle = pal.plaqueSub;
            ctx.font = `700 10px ${FONT_MONO}`;
            ctx.textAlign = "left";
            ctx.textBaseline = "middle";
            ctx.fillText(label, bx, barRowY);
            const trackX = bx + 20;
            const trackW = Math.max(36, halfW - 22);
            const trackY = barRowY - 4;
            ctx.fillStyle = wState.nightAlpha > 0.5 ? "rgba(255,255,255,0.12)" : "rgba(42,34,24,0.12)";
            roundRect(ctx, trackX, trackY, trackW, 8, 4);
            ctx.fill();
            if (pct !== null) {
              const fillW = Math.max(4, (trackW * pct) / 100);
              ctx.fillStyle = barColorFor(pct);
              roundRect(ctx, trackX, trackY, fillW, 8, 4);
              ctx.fill();
            }
          };
          drawMiniBar(px0 + 12, "5h", p5);
          drawMiniBar(px0 + 18 + halfW, "7d", p7);
          nextRowY = py0 + 62;
          if (isLowQuota) {
            ctx.fillStyle = pal.danger;
            ctx.font = `600 10.5px ${FONT_SANS}`;
            ctx.textAlign = "left";
            ctx.fillText("余量偏低，请注意补充", px0 + 12, nextRowY);
            nextRowY += 16;
          }
        }
        if (hasCostLine) {
          const costLine = costDisp.hidden
            ? "费用 · 已隐藏"
            : `费用 · ${costDisp.text}`;
          ctx.fillStyle = pal.plaqueSub;
          ctx.font = `600 10.5px ${FONT_MONO}`;
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
          ctx.fillText(costLine, px0 + 12, hasBars ? nextRowY + 2 : py0 + 42);
        }
        ctx.restore();

        // Card hit area (bridges smoothly to bowl/sack below so hover never flickers!)
        hitItems.push({ kind: "trough", id: "trough", data: model?.quota, x: px0, y: py0, w: cardW, h: (tr.y - py0) + 6 });
        const pinRect = drawPinButton(px0 + cardW - 17, py0 + 18, pinnedOverlays.trough, isTrPinHover, pal);
        hitItems.push({ kind: "overlay-pin", id: "trough", data: { pinned: pinnedOverlays.trough }, ...pinRect });
      }

      // 3. Windmill Tower + Exact-Hub Rotating Blades (pure scenic decoration: no plaque, no hover ring, no click/tooltip!)
      const wm = layout.windmill;
      const wmOverride = getSkinScene()?.windmillHub;
      const hubX = wmOverride ? wmOverride.hubX * WORLD_SCALE : wm.hubX;
      const hubY = wmOverride ? wmOverride.hubY * WORLD_SCALE : wm.hubY;
      const bSize = wmOverride ? wmOverride.bladeSize * WORLD_SCALE : wm.bladeSize;
      const isNightWm = wState.nightAlpha > 0.5;
      const bladesImg = isNightWm && typeof assets.getBakedImage === "function"
        ? assets.getBakedImage("windmill-blades", "brightness(0.72) saturate(0.84)", false)
        : assets.getImage("windmill-blades");
      if (bladesImg) {
        ctx.save();
        ctx.translate(hubX, hubY);
        ctx.rotate(windmillAngle);
        ctx.globalAlpha = isNightWm ? 0.92 : 1.0;
        ctx.drawImage(bladesImg, -bSize / 2, -bSize / 2, bSize, bSize);
        ctx.restore();
      }

      // 4. Right Wooden Sheep Shed (Barn Archive: historical topics + 12h archived Agents + Drag-to-Pen drop target)
      const barn = activeLm.barn;
      hitItems.push({ kind: "barn", id: "barn", data: model?.barnAgents, x: barn.x, y: barn.y, w: barn.w, h: barn.h });
      const isDragActive = Boolean(sheepDrag && sheepDrag.active);
      const isDragOverBarn = Boolean(isDragActive && sheepDrag.overBarn);
      const barnHover = (hoveredTarget && hoveredTarget.kind === "barn") || isDragOverBarn;
      if (isDragActive) {
        const pad = 22;
        const pulse = 0.72 + 0.28 * Math.sin(animClock * 6.5);
        ctx.save();
        ctx.fillStyle = isDragOverBarn
          ? `rgba(245, 186, 66, ${(0.26 + 0.08 * pulse).toFixed(3)})`
          : `rgba(255, 226, 138, ${(0.12 + 0.06 * pulse).toFixed(3)})`;
        ctx.strokeStyle = isDragOverBarn ? "#f59e0b" : "rgba(245, 186, 66, 0.88)";
        ctx.lineWidth = isDragOverBarn ? 3.8 : 2.6;
        ctx.setLineDash([10, 7]);
        roundRect(ctx, barn.x - pad, barn.y - pad, barn.w + pad * 2, barn.h + pad * 2, 24);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      } else if (barnHover && CreaturesMod) {
        CreaturesMod.drawHoverFocusRing(ctx, barn.x + barn.w * 0.46, barn.y + barn.h - 12, barn.w * 0.46, 24, pal.ok, animClock);
      }
      const barnCount = model?.counts?.barn || 0;
      if (barnCount > 0 && CreaturesMod) {
        const previewCnt = Math.min(2, barnCount);
        for (let i = 0; i < previewCnt; i++) {
          const spot = barn.haySpots[i];
          CreaturesMod.drawTopicSheep(ctx, {
            x: spot.x,
            y: spot.y,
            scale: spot.scale * 0.92,
            dir: i === 0 ? "SE" : "SW",
            pose: "nap",
            gaitFrame: 0,
            clock: animClock,
            phase: i * 1.9,
            assets,
            nightAlpha: wState.nightAlpha,
            attentionCount: 0,
            showClock: false,
            isSelected: false,
            isHovered: false,
            topicKey: `barn-preview-${i}`,
          });
        }
      }
      const barnLbls = getSkinScene()?.labels;
      const barnCopy = (SpritesMod && typeof SpritesMod.getSkinCopy === "function")
        ? SpritesMod.getSkinCopy(skinId)
        : null;
      const barnName = (barnCopy && barnCopy.barn) || (barnLbls && barnLbls.barn) || "羊圈";
      const dropVerb = (barnCopy && barnCopy.sendToBarnVerb) || `收进${barnName}`;
      const hideBarnSignForHerding = isGameOverlay() && typeof gameBridge?.renderBackground === "function";
      if (!hideBarnSignForHerding) {
        drawWorldPlaque(
          barn.roofSignX,
          barn.roofSignY,
          isDragActive ? (isDragOverBarn ? ((barnLbls && barnLbls.barnDropHover) || `✓ 松手${dropVerb}`) : ((barnLbls && barnLbls.barnDropHint) || `拖到这里${dropVerb}`)) : `${barnName} · ${barnCount}`,
          isDragActive ? `当前已收纳 ${barnCount} 个话题` : null,
          isDragActive ? pal.amber : (barnCount > 0 ? pal.ok : pal.plaqueSub),
          pal,
          { fontSize: 13, subSize: 11, highlight: barnHover || isDragActive }
        );
      }
    }

    /* ---------------- Layer 4 Helpers: Grounded Entities ---------------- */
    function drawGroundShadow(x, y, rx, ry, pal) {
      if (CreaturesMod && typeof CreaturesMod.drawContactShadow === "function") {
        CreaturesMod.drawContactShadow(ctx, x, y, rx * 1.25, ry * 1.25, weather.getState().nightAlpha);
        return;
      }
      ctx.save();
      ctx.fillStyle = pal.shadow;
      ctx.beginPath();
      ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    /**
     * Draw a delicate hand-crafted engine-colored bandana right around the sheep's neck!
     */
    function drawSheepScarf(drawX, drawY, drawW, drawH, meta, engineKey) {
      const scarf = SpritesMod.ENGINE_SCARVES[engineKey] || SpritesMod.ENGINE_SCARVES.other;
      const nk = meta.neck;
      if (!nk) return;
      const cx = drawX + drawW * nk.x;
      const cy = drawY + drawH * nk.y;
      const sw = drawW * nk.w;
      const sh = drawH * nk.h;

      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(nk.rot);

      // Soft scarf collar band
      ctx.fillStyle = scarf.fill;
      ctx.strokeStyle = scarf.shade;
      ctx.lineWidth = Math.max(1.2, drawW * 0.012);
      ctx.beginPath();
      ctx.ellipse(0, 0, sw * 0.62, sh * 0.42, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Cute triangular bandana kerchief flap hanging on front chest
      ctx.beginPath();
      ctx.moveTo(-sw * 0.35, sh * 0.12);
      ctx.lineTo(sw * 0.48, sh * 0.05);
      ctx.lineTo(sw * 0.12, sh * 1.15);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      // Subtle light edge highlight
      ctx.strokeStyle = scarf.hi;
      ctx.lineWidth = Math.max(0.8, drawW * 0.007);
      ctx.beginPath();
      ctx.moveTo(-sw * 0.25, -sh * 0.12);
      ctx.lineTo(sw * 0.32, -sh * 0.12);
      ctx.stroke();
      ctx.restore();
    }

    /**
     * Draw a crisp colored collar + golden tag on Router pet (supports all 6 coats in COAT_SPRITES).
     */
    function drawPetCollar(drawX, drawY, drawW, drawH, meta, coatCfg) {
      const nk = meta.neck;
      if (!nk || !coatCfg) return;
      const cx = drawX + drawW * nk.x;
      const cy = drawY + drawH * nk.y;
      const sw = drawW * nk.w;
      const sh = drawH * nk.h;

      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(nk.rot);
      ctx.fillStyle = coatCfg.collar;
      ctx.strokeStyle = "rgba(28, 22, 16, 0.72)";
      ctx.lineWidth = Math.max(1.2, drawW * 0.01);
      roundRect(ctx, -sw * 0.55, -sh * 0.42, sw * 1.1, sh * 0.84, sh * 0.4);
      ctx.fill();
      ctx.stroke();
      // Tiny golden pet bell/tag
      ctx.fillStyle = coatCfg.collarAccent || "#f5d77f";
      ctx.beginPath();
      ctx.arc(sw * 0.12, sh * 0.58, Math.max(2.6, drawW * 0.024), 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    function drawMailboxEntity(mb, pal) {
      const isAttn = mb.attentionCount > 0;
      const isReview = !isAttn && mb.reviewCount > 0;
      const spriteKey = isAttn ? "mailbox-up" : "mailbox-down";
      const isNightMb = weather.getState().nightAlpha > 0.5;
      const img = isNightMb && typeof assets.getBakedImage === "function"
        ? assets.getBakedImage(spriteKey, "none", true)
        : assets.getImage(spriteKey);
      const meta = SpritesMod.SPRITE_META[spriteKey];
      const sc = LayoutMod.depthScale(mb.footY);
      const h = meta.baseHeight * sc;
      const iw = img ? (img.naturalWidth || img.width || 1) : 1;
      const ih = img ? (img.naturalHeight || img.height || 1) : 1;
      const w = img ? h * (iw / ih) : 72 * sc;
      const drawX = mb.footX - w * meta.anchorX;
      const drawY = mb.footY - h * meta.anchorY;

      drawGroundShadow(mb.footX, mb.footY + 2, w * 0.36, 9 * sc, pal);
      if (hoveredTarget && hoveredTarget.kind === "mailbox" && CreaturesMod) {
        CreaturesMod.drawHoverFocusRing(ctx, mb.footX, mb.footY + 1, w * 0.46, 12 * sc, pal.amber, animClock);
      }

      // Warm amber pulsing aura ONLY for real --opt / switch attention cards (pre-baked glow sprite, disabled in Eco Mode)
      if (effectsEnabled && isAttn && mailboxAuraSprite) {
        const pulse = 0.55 + 0.45 * Math.sin(animClock * 4.0);
        const rad = 54 * sc;
        const prevA = ctx.globalAlpha;
        ctx.globalAlpha = 0.44 + 0.28 * pulse;
        ctx.drawImage(mailboxAuraSprite, mb.footX + 6 - rad, drawY + h * 0.32 - rad, rad * 2, rad * 2);
        ctx.globalAlpha = prevA;
      }

      if (img) {
        ctx.drawImage(img, drawX, drawY, w, h);
      }

      if (isAttn) {
        const bx = mb.footX + w * 0.26;
        const by = drawY + 8;
        ctx.save();
        ctx.fillStyle = pal.amber;
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(bx, by, 13, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = "#ffffff";
        ctx.font = `700 12px ${FONT_MONO}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(mb.attentionCount), bx, by + 0.5);
        ctx.restore();
      } else if (isReview) {
        // Calm slate-blue dot for --check review cards (zero pulse, never alarms)
        const bx = mb.footX + w * 0.26;
        const by = drawY + 14;
        ctx.save();
        ctx.fillStyle = pal.sched;
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(bx, by, 10, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = "#ffffff";
        ctx.font = `700 10px ${FONT_MONO}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(mb.reviewCount), bx, by + 0.5);
        ctx.restore();
      }

      const mbHover = hoveredTarget && hoveredTarget.kind === "mailbox";
      if (mbHover || isAttn) {
        const mbLabel = (getSkinScene()?.labels?.mailbox) || "路边信箱";
        const mbPlaque = drawWorldPlaque(
          mb.footX,
          mb.footY + 18,
          isAttn ? `待拍板 · ${mb.attentionCount}` : isReview ? `待阅 · ${mb.reviewCount}` : mbLabel,
          null,
          isAttn ? pal.amber : isReview ? pal.sched : pal.plaqueSub,
          pal,
          { fontSize: 12, highlight: isAttn || mbHover }
        );
        placedBubbles.push({ x: mbPlaque.x - 4, y: mbPlaque.y - 4, w: mbPlaque.w + 8, h: mbPlaque.h + 8 });
      }

      hitItems.push({
        kind: "mailbox",
        id: "mailbox",
        data: mb,
        x: drawX - 8,
        y: drawY - 10,
        w: w + 16,
        h: h + 26,
      });
    }

    function getSpeechBubbleSprite(text, accentColor, pal) {
      const key = `${text}|${accentColor || pal.amber}|${pal.plaqueBg}`;
      const hit = bubbleCache.get(key);
      if (hit) return hit;
      if (typeof document === "undefined") return null;
      const sc = UI_CACHE_SCALE;
      const tmp = document.createElement("canvas");
      const tctx = tmp.getContext("2d");
      tctx.font = `650 11.5px ${FONT_SANS}`;
      const tw = tctx.measureText(text).width;
      const pw = Math.ceil(tw + 18);
      const ph = 22;
      const tailH = 6;
      const pad = 2;
      tmp.width = Math.ceil((pw + pad * 2) * sc);
      tmp.height = Math.ceil((ph + tailH + pad * 2) * sc);
      tctx.setTransform(sc, 0, 0, sc, 0, 0);

      tctx.fillStyle = pal.plaqueBg;
      tctx.strokeStyle = accentColor || pal.amber;
      tctx.lineWidth = 1.5;
      roundRect(tctx, pad, pad, pw, ph, 11);
      tctx.fill();
      tctx.stroke();

      const midX = pad + pw * 0.5;
      tctx.beginPath();
      tctx.moveTo(midX - 4, pad + ph);
      tctx.lineTo(midX + 4, pad + ph);
      tctx.lineTo(midX, pad + ph + 5);
      tctx.closePath();
      tctx.fill();

      tctx.fillStyle = pal.plaqueText;
      tctx.font = `650 11.5px ${FONT_SANS}`;
      tctx.textAlign = "center";
      tctx.textBaseline = "middle";
      tctx.fillText(text, midX, pad + ph / 2 + 0.5);

      const entry = { canvas: tmp, w: pw, h: ph, tailH, pad };
      lruSet(bubbleCache, key, entry, 80);
      return entry;
    }

    function drawSpeechBubble(x, y, text, accentColor, pal) {
      if (!text) return;
      const sprite = getSpeechBubbleSprite(text, accentColor, pal);
      if (!sprite) return;
      const pw = sprite.w;
      const ph = sprite.h;
      const visLeft = Math.max(0, camera.screenToWorld(0, 0).x);
      const visRight = Math.min(LayoutMod.WORLD_W, camera.screenToWorld(viewW, 0).x);
      const bx = clampBubbleX(x, pw, visLeft, visRight, 12);
      let by = y - ph;

      // Lightweight anti-overlap nudge against mailbox plaque & other speech bubbles
      for (let tries = 0; tries < 4; tries++) {
        let hit = false;
        for (let i = 0; i < placedBubbles.length; i++) {
          const b = placedBubbles[i];
          if (!(bx + pw <= b.x || bx >= b.x + b.w || by + ph <= b.y || by >= b.y + b.h)) {
            hit = true;
            break;
          }
        }
        if (!hit) break;
        by -= (ph + 6);
      }
      placedBubbles.push({ x: bx - 2, y: by - 2, w: pw + 4, h: ph + 8 });
      ctx.drawImage(
        sprite.canvas,
        bx - sprite.pad,
        by - sprite.pad,
        pw + sprite.pad * 2,
        ph + sprite.tailH + sprite.pad * 2
      );
    }

    function getHopOffset(key) {
      const h = entityHops.get(key);
      if (!h) return 0;
      const t = clamp(h.elapsed / h.duration, 0, 1);
      return -Math.sin(t * Math.PI) * h.height;
    }

    function getPillSprite(fullLabel, multiTxt, fontSize, stateDotColor, strokeColor, lineWidth, multiColor, isCollie, pal) {
      const key = `${fullLabel}|${multiTxt}|${fontSize}|${stateDotColor}|${strokeColor}|${lineWidth}|${multiColor}|${isCollie ? 1 : 0}|${pal.pillBg}`;
      const hit = pillCache.get(key);
      if (hit) {
        pillCacheHits++;
        return hit;
      }
      if (typeof document === "undefined") return null;

      const sc = UI_CACHE_SCALE;
      const pad = 2;
      const tmp = document.createElement("canvas");
      const tctx = tmp.getContext("2d");
      tctx.font = `650 ${fontSize}px ${FONT_SANS}`;
      const textW = tctx.measureText(fullLabel).width;
      let badgeW = 0;
      if (multiTxt) {
        tctx.font = `700 10.5px ${FONT_MONO}`;
        badgeW = Math.ceil(tctx.measureText(multiTxt).width + 10);
      }
      const padX = isCollie ? 7 : 10;
      const dotSpace = 14;
      const pillW = Math.ceil(padX * 2 + dotSpace + textW + (badgeW ? badgeW + 6 : 0));
      const pillH = Math.max(22, Math.round(fontSize + 11));

      tmp.width = Math.ceil((pillW + pad * 2) * sc);
      tmp.height = Math.ceil((pillH + pad * 2) * sc);
      tctx.setTransform(sc, 0, 0, sc, 0, 0);

      tctx.fillStyle = pal.pillBg;
      tctx.strokeStyle = strokeColor;
      tctx.lineWidth = lineWidth;
      roundRect(tctx, pad, pad, pillW, pillH, pillH / 2);
      tctx.fill();
      tctx.stroke();

      tctx.fillStyle = stateDotColor;
      tctx.beginPath();
      tctx.arc(pad + padX + 4, pad + pillH / 2, isCollie ? 4.4 : 4.0, 0, Math.PI * 2);
      tctx.fill();

      tctx.fillStyle = pal.pillText;
      tctx.font = `650 ${fontSize}px ${FONT_SANS}`;
      tctx.textAlign = "left";
      tctx.textBaseline = "middle";
      tctx.fillText(fullLabel, pad + padX + dotSpace, pad + pillH / 2 + 0.5);

      if (multiTxt) {
        const bx = pad + pillW - padX - badgeW + 2;
        const by = pad + Math.round((pillH - 18) / 2);
        tctx.fillStyle = multiColor;
        roundRect(tctx, bx, by, badgeW, 18, 9);
        tctx.fill();
        tctx.fillStyle = "#ffffff";
        tctx.font = `700 11px ${FONT_MONO}`;
        tctx.textAlign = "center";
        tctx.fillText(multiTxt, bx + badgeW / 2, by + 9.5);
      }

      const entry = { canvas: tmp, w: pillW, h: pillH, pad };
      lruSet(pillCache, key, entry, 160);
      pillCacheBuilds++;
      return entry;
    }

    /**
     * Draw a Topic Sheep (1 Sheep = 1 Active Topic, zero raw worker names on grass!):
     * - 4-direction articulated quadruped gait + grounded dual contact shadow + ankle grass
     * - Cached overhead concise Topic Title pill + compact ×N badge (parallel Agents or multiple timers)
     */
    function drawSheepEntity(sn, pal, gameOv) {
      const topic = sn.topic;
      const baseM = sheepMotion.get(sn.key) || {
        x: sn.x, y: sn.y, dir: sn.dir || "SE", gaitPhase: sn.phase, behavior: sn.state === "scheduled" ? "nap" : sn.state === "idle" ? "lie" : sn.state === "attention" ? "attention" : "trot", phase: sn.phase,
      };
      const m = gameOv
        ? {
            x: Number.isFinite(gameOv.x) ? gameOv.x : baseM.x,
            y: Number.isFinite(gameOv.y) ? gameOv.y : baseM.y,
            dir: gameOv.dir || baseM.dir,
            gaitPhase: Number.isFinite(gameOv.gaitPhase) ? gameOv.gaitPhase : baseM.gaitPhase,
            behavior: gameOv.pose || baseM.behavior,
            phase: baseM.phase,
          }
        : baseM;
      const matched = matchesTopicFilter(topic);
      const sc = LayoutMod.depthScale(m.y);
      const wState = weather.getState();

      const isBeingDragged = !gameOv && Boolean(sheepDrag && sheepDrag.active && sheepDrag.key === sn.key);
      const isSelected = selectedTarget && (selectedTarget.kind === "topic" || selectedTarget.kind === "pen") && selectedTarget.id === sn.key;
      const isHovered = !gameOv && !isBeingDragged && hoveredTarget && hoveredTarget.kind === "topic" && hoveredTarget.id === sn.key;
      const sheepAlpha = computeSheepRenderAlpha({ isBeingDragged, matched });
      lastRenderedSheepStates.set(sn.key, {
        key: sn.key,
        state: sn.state,
        opacity: sheepAlpha,
        opacityCss: String(sheepAlpha),
        matched,
        isBeingDragged,
      });

      const hopY = (gameOv && Number.isFinite(gameOv.hopY)) ? gameOv.hopY : getHopOffset(sn.key);
      let geom = { topY: m.y - 80 * sc, width: 88 * sc, height: 84 * sc };
      let showPill = false;
      let pillX = m.x - 54;
      let pillY = geom.topY - 30;
      let pillW = 108;

      ctx.save();
      try {
        ctx.globalAlpha = sheepAlpha;

        // Subtle game-mode ground aura for agile (golden) or sleeping nap (cool blue) real topic sheep
        if (gameOv) {
          if (gameOv.kind === "agile") {
            ctx.save();
            ctx.strokeStyle = "rgba(245, 168, 36, 0.76)";
            ctx.fillStyle = "rgba(255, 204, 72, 0.16)";
            ctx.lineWidth = 1.8;
            ctx.beginPath();
            ctx.ellipse(m.x, m.y, 34 * sc, 11 * sc, 0, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
            ctx.restore();
          } else if (gameOv.asleep) {
            ctx.save();
            ctx.strokeStyle = "rgba(96, 152, 204, 0.65)";
            ctx.fillStyle = "rgba(116, 174, 224, 0.14)";
            ctx.lineWidth = 1.5;
            ctx.setLineDash([4, 4]);
            ctx.beginPath();
            ctx.ellipse(m.x, m.y, 35 * sc, 11 * sc, 0, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
            ctx.restore();
          }
        }

        // Warm spotlight ring when matching an active HUD search query or 4-state filter pill!
        if (effectsEnabled && (searchQuery || filterState) && matched && CreaturesMod) {
          const ringColor = filterState === "working"
            ? pal.ok
            : filterState === "scheduled"
              ? pal.sched
              : filterState === "attention"
                ? pal.amber
                : filterState === "idle"
                  ? "#8ea498"
                  : "#e8a838";
          CreaturesMod.drawHoverFocusRing(ctx, m.x, m.y - 2 * sc, 48 * sc, 17 * sc, ringColor, animClock);
        }
        // Soft 1.5–2s locate halo pulse when targeted via Search / Zen outside attention / Tab fly-to!
        if (pulseHighlight && pulseHighlight.kind === "topic" && pulseHighlight.id === sn.key) {
          const nowMs = performance.now();
          const rem = pulseHighlight.until - nowMs;
          if (rem > 0) {
            const totalDur = Math.max(400, Number(pulseHighlight.duration || DEFAULT_LOCATE_HIGHLIGHT_MS));
            const elapsed = clamp((nowMs - (pulseHighlight.startedAt || (pulseHighlight.until - totalDur))) / totalDur, 0, 1);
            const fadeEnv = Math.min(1, elapsed / 0.12) * Math.min(1, rem / 520);
            const ringColor = pulseHighlight.color || pal.amber;
            ctx.save();
            // Soft luminous ground halo beneath target so it pops in <1s even across 2x full pasture
            ctx.fillStyle = ringColor;
            ctx.globalAlpha = clamp(sheepAlpha * 0.18 * fadeEnv, 0, 0.24);
            ctx.beginPath();
            ctx.ellipse(m.x, m.y - 2 * sc, 54 * sc, 20 * sc, 0, 0, Math.PI * 2);
            ctx.fill();

            if (reducedMotion || !effectsEnabled) {
              ctx.strokeStyle = ringColor;
              ctx.lineWidth = 2.8;
              ctx.globalAlpha = clamp(sheepAlpha * 0.82 * fadeEnv, 0, 0.88);
              ctx.beginPath();
              ctx.ellipse(m.x, m.y - 2 * sc, 52 * sc, 19 * sc, 0, 0, Math.PI * 2);
              ctx.stroke();
            } else {
              // Two softly staggered expanding concentric halo pulses
              for (let wave = 0; wave < 2; wave++) {
                const prog = (elapsed * 2.1 + wave * 0.5) % 1;
                const ease = 1 - Math.pow(1 - prog, 2);
                const alpha = clamp(sheepAlpha * (1 - prog) * 0.88 * fadeEnv, 0, 0.9);
                ctx.strokeStyle = ringColor;
                ctx.lineWidth = (2.8 - prog * 1.1);
                ctx.globalAlpha = alpha;
                ctx.beginPath();
                ctx.ellipse(m.x, m.y - 2 * sc, (38 + ease * 58) * sc, (14 + ease * 22) * sc, 0, 0, Math.PI * 2);
                ctx.stroke();
              }
            }
            ctx.restore();
          } else {
            pulseHighlight = null;
          }
        }

        geom = CreaturesMod.drawTopicSheep(ctx, {
          x: m.x,
          y: m.y + hopY,
          scale: sc,
          dir: m.dir,
          pose: gameOv ? m.behavior : (sn.state === "scheduled" ? "nap" : m.behavior),
          gaitFrame: m.gaitPhase,
          walkBlend: gameOv ? undefined : m.walkBlend,
          isRunning: Boolean(gameOv ? gameOv.running : (Math.hypot(m.vx || 0, m.vy || 0) > 60)),
          clock: animClock,
          phase: m.phase,
          assets,
          nightAlpha: wState.nightAlpha,
          attentionCount: topic.attentionTotal || 0,
          showClock: sn.state === "scheduled",
          isSelected,
          isHovered: effectsEnabled && isHovered,
          selectRingColor: pal.selectRing,
          topicKey: sn.key,
        });

        // Working activity micro-bubble (animated 3-dot pulse floating softly beside working sheep)
        if (sn.state === "working") {
          const bx = m.x + ((m.dir === "SE" || m.dir === "NE") ? 30 : -30) * sc;
          const by = geom.topY + 6 * sc + (effectsEnabled ? Math.sin(animClock * 3.5 + m.phase) * 2 * sc : 0);
          ctx.save();
          ctx.fillStyle = pal.plaqueBg;
          ctx.strokeStyle = pal.ok;
          ctx.lineWidth = 1.3;
          roundRect(ctx, bx - 14, by - 9, 28, 17, 8.5);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = pal.ok;
          for (let d = 0; d < 3; d++) {
            const dotA = effectsEnabled ? (0.35 + 0.65 * Math.max(0, Math.sin(animClock * 5.2 - d * 1.1 + m.phase))) : 0.85;
            ctx.globalAlpha = clamp(sheepAlpha * dotA, 0, 1);
            ctx.beginPath();
            ctx.arc(bx - 6 + d * 6, by - 0.5, 2.2, 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.restore();
        } else if (sn.state === "scheduled") {
          // Gentle floating zZ for sleeping windmill sheep
          const zOff = effectsEnabled ? Math.sin(animClock * 1.8 + m.phase) * 2.5 * sc : 0;
          ctx.save();
          ctx.fillStyle = pal.sched;
          ctx.font = `700 ${Math.round(10.5 * clamp(sc, 0.85, 1.05))}px ${FONT_MONO}`;
          ctx.textAlign = "center";
          ctx.fillText("zZ", m.x - 24 * sc, geom.topY + 8 * sc + zOff);
          ctx.restore();
        }

        // Cached Topic Name pill directly ABOVE the sheep's head (compact idle labels in dense flocks!)
        const isDenseMeadow = (layout?.sheepNodes?.length || 0) >= 9;
        const maxChars = (isDenseMeadow && sn.state === "idle" && !isHovered && !isSelected) ? 8.5 : 11.5;
        const titleText = (topic.pinned ? "★ " : "") + CreaturesMod.truncateTopicLabel(topic.title, maxChars);
        const suffix = sn.state === "scheduled" && topic.timerCountdown ? ` · ${topic.timerCountdown}` : "";
        const fullLabel = titleText + suffix;
        const timerMulti = sn.state === "scheduled" && (sn.timerCount || topic.timerCount || 0) >= 2 ? (sn.timerCount || topic.timerCount) : 0;
        const agentMulti = sn.activeAgentCount >= 2 ? sn.activeAgentCount : 0;
        const multiCount = timerMulti || agentMulti;
        const multiTxt = multiCount ? `×${multiCount}` : "";

        const fontSize = Math.round(15 * clamp(sc, 0.86, 1.05));
        const stateDotColor = sn.state === "attention"
          ? pal.amber
          : sn.state === "working"
            ? pal.ok
            : sn.state === "scheduled"
              ? pal.sched
              : "#8ea498";
        const strokeColor = (sn.state === "attention" || isSelected || isHovered)
          ? (sn.state === "attention" ? pal.amber : pal.selectRing)
          : pal.pillBorder;
        const lineWidth = (sn.state === "attention" || isSelected || isHovered) ? 1.7 : 1.1;
        const multiColor = timerMulti ? pal.sched : (sn.state === "attention" ? pal.amber : pal.ok);

        const sprite = getPillSprite(fullLabel, multiTxt, fontSize, stateDotColor, strokeColor, lineWidth, multiColor, false, pal);
        // Gentle perspective scaling on far pills (0.84x on far hill -> 1.0x in foreground) so labels harmonize with sheep depth!
        const pillScale = clamp(0.84 + (sc - 0.50) * 0.30, 0.84, 1.0);
        pillW = Math.round((sprite ? sprite.w : 108) * pillScale);
        const pillH = Math.round((sprite ? sprite.h : 22) * pillScale);
        pillX = m.x - pillW / 2;
        pillY = geom.topY - pillH - 8 * sc;

        const bubble = (gameOv && gameOv.callout)
          ? { text: gameOv.callout, accent: gameOv.calloutColor || pal.amber, until: animClock + 1 }
          : entityBubbles.get(sn.key);
        showPill = !labelsHidden || isHovered || isSelected || Boolean(searchQuery && matched);
        const unreadCnt = Number(topic.unreadCount || 0);
        const hasPending = sn.state === "attention" || Number(topic.attentionTotal || 0) > 0;
        const pillPriority = (isHovered || isSelected || Boolean(searchQuery && matched))
          ? 100
          : hasPending
            ? 90
            : (sn.state === "working" || unreadCnt > 0)
              ? 85
              : sn.state === "scheduled"
                ? 50
                : 20;
        const pillAlpha = !matched
          ? 0.24
          : (isDenseMeadow && sn.state === "idle" && !isHovered && !isSelected && unreadCnt === 0 && !hasPending)
            ? 0.88
            : 1;
        if (!isBeingDragged && showPill) {
          pendingPills.push({
            kind: "topic",
            id: sn.key,
            x: pillX,
            y: pillY,
            origX: pillX,
            origY: pillY,
            w: pillW,
            h: pillH,
            pillScale,
            priority: pillPriority,
            centerX: m.x,
            anchorX: m.x,
            anchorY: geom.topY - 2 * sc,
            stateDotColor,
            alpha: pillAlpha,
            unreadCount: unreadCnt,
            hasPending,
            isPinned: isTopicCharPinned(sn.key),
            sprite,
            bubble: (bubble && animClock < bubble.until) ? bubble : null,
          });
        } else if (!isBeingDragged && !showPill) {
          // Labels hidden: preserve compact pending `!`, unread & pin badges above the sheep's head so alerts are never missed!
          if (isTopicCharPinned(sn.key)) {
            drawCharacterPinBadge(ctx, m.x - 18 * sc, geom.topY + 2 * sc, pal);
          }
          if (hasPending || unreadCnt > 0) {
            drawTopicCornerBadges(ctx, {
              anchorX: m.x + 20 * sc,
              anchorY: geom.topY + 2 * sc,
              hasPending,
              unreadCount: unreadCnt,
              pal,
            });
          }
          if (bubble && animClock < bubble.until) {
            drawSpeechBubble(m.x, geom.topY - 8 * sc, bubble.text, bubble.accent, pal);
          }
        }
      } finally {
        ctx.restore();
      }

      hitItems.push({
        kind: "topic",
        id: sn.key,
        data: topic,
        x: showPill ? Math.min(m.x - geom.width * 0.55, pillX - 4) : (m.x - geom.width * 0.55),
        y: showPill ? (pillY - 4) : (geom.topY - 8),
        w: showPill ? Math.max(geom.width * 1.1, pillW + 8) : (geom.width * 1.1),
        h: (m.y + 12) - (showPill ? (pillY - 4) : (geom.topY - 8)),
      });
    }

    function drawCollieEntity(pal) {
      const r = model?.router;
      const isSleep = !r?.alive || r?.dreaming || r?.paused;
      const pose = isSleep ? "sleep" : collie.moving ? "run" : "stand";
      const sc = LayoutMod.depthScale(collie.y);
      const wState = weather.getState();
      const coatCfg = SpritesMod.getCoatConfig(coat);

      const isSelected = selectedTarget && selectedTarget.kind === "collie";
      const isHovered = hoveredTarget && hoveredTarget.kind === "collie";

      const collieHopY = getHopOffset("collie");
      const geom = CreaturesMod.drawRouterPet(ctx, {
        x: collie.x,
        y: collie.y + collieHopY,
        scale: sc,
        dir: collie.dir,
        pose,
        gaitFrame: collie.gaitPhase,
        walkBlend: collie.walkBlend,
        isRunning: Boolean(collie.moving && (collie.speed || 0) > 105),
        clock: animClock,
        coatId: coatCfg.id,
        assets,
        nightAlpha: wState.nightAlpha,
        isSelected,
        isHovered: effectsEnabled && isHovered,
        selectRingColor: pal.selectRing,
      });

      if (r?.dreaming || isSleep) {
        ctx.save();
        ctx.fillStyle = pal.sched;
        ctx.font = `700 12px ${FONT_MONO}`;
        ctx.fillText("Zzz", collie.x + 24 * sc, geom.topY + 6 - (effectsEnabled ? Math.sin(animClock * 2) * 3 : 0));
        ctx.restore();
      } else if (r?.fallbackActive) {
        ctx.save();
        ctx.fillStyle = pal.amber;
        roundRect(ctx, collie.x + 18 * sc, geom.topY - 6, 38, 17, 6);
        ctx.fill();
        ctx.fillStyle = "#ffffff";
        ctx.font = `700 10px ${FONT_SANS}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("备用", collie.x + 18 * sc + 19, geom.topY + 3);
        ctx.restore();
      }

      const ctxPct = clamp(Number(r?.contextPct || 0), 0, 100);
      const customNick = CreaturesMod.truncateTopicLabel(model?.identity?.displayName || "Collie", 10);
      const activeVariant = (typeof SpritesMod.getActivePetVariant === "function")
        ? SpritesMod.getActivePetVariant(skinId)
        : null;
      const petName = (activeVariant && activeVariant.name)
        ? `${customNick}·${activeVariant.name}`
        : (coatCfg.id === "border-collie" ? customNick : `${customNick}·${coatCfg.label}`);
      const labelTxt = `${petName} · ${ctxPct}%`;
      const strokeColor = ctxPct >= (r?.rotateAt || 80) ? pal.warn : (isSelected || isHovered ? pal.selectRing : pal.pillBorder);
      const sprite = getPillSprite(labelTxt, "", 15, coatCfg.collar, strokeColor, 1.4, pal.ok, true, pal);
      const lw = sprite ? sprite.w : 96;
      const lh = sprite ? sprite.h : 22;
      const lx = collie.x - lw / 2;
      const ly = geom.topY - lh - 6 * sc;
      const cBubble = entityBubbles.get("collie");

      pendingPills.push({
        kind: "collie",
        id: "collie",
        x: lx,
        y: ly,
        origX: lx,
        origY: ly,
        w: lw,
        h: lh,
        priority: 85,
        centerX: collie.x,
        anchorX: collie.x,
        anchorY: geom.topY,
        alpha: 1,
        sprite,
        bubble: (cBubble && animClock < cBubble.until) ? cBubble : null,
      });

      hitItems.push({
        kind: "collie",
        id: "collie",
        data: r,
        x: Math.min(collie.x - geom.width * 0.52, lx - 4),
        y: ly - 4,
        w: Math.max(geom.width * 1.05, lw + 8),
        h: (collie.y + 12) - (ly - 4),
      });
    }

    function drawPeerEntity(pn, pal) {
      const peer = pn.peer;
      if (!peer) return;
      const pm = peerMotion.get(pn.id) || {
        x: pn.x,
        y: pn.y,
        dir: pn.dir || "SE",
        gaitPhase: 0,
        moving: false,
      };
      const isOnline = Boolean(peer.online);
      const pose = isOnline ? (pm.moving ? "run" : "stand") : "sleep";
      const sc = LayoutMod.depthScale(pm.y) * 0.88;
      const wState = weather.getState();
      const coatCfg = SpritesMod.getCoatConfig(pn.coatId || "shiba");
      const isSelected = selectedTarget && selectedTarget.kind === "peer" && selectedTarget.id === pn.id;
      const isHovered = hoveredTarget && hoveredTarget.kind === "peer" && hoveredTarget.id === pn.id;
      const peerKey = `peer:${pn.id}`;
      const hopY = getHopOffset(peerKey);

      const peerVariantId = resolvePeerVariantId(pn);

      ctx.save();
      ctx.globalAlpha = isOnline ? 1 : 0.74;
      const geom = CreaturesMod.drawRouterPet(ctx, {
        x: pm.x,
        y: pm.y + hopY,
        scale: sc,
        dir: pm.dir,
        pose,
        gaitFrame: pm.gaitPhase,
        walkBlend: pm.walkBlend,
        isRunning: false,
        clock: animClock + (pn.phase || 0),
        coatId: coatCfg.id,
        assets,
        nightAlpha: wState.nightAlpha,
        isSelected,
        isHovered: effectsEnabled && isHovered,
        selectRingColor: "#2e90a8",
        variantId: peerVariantId,
      });
      ctx.restore();

      const dotColor = isOnline ? "#22c55e" : "#94a3b8";
      const displayName = CreaturesMod.truncateTopicLabel(peer.name || pn.id, 10);
      const pillLabel = isOnline ? `串门 · ${displayName}` : `${displayName} · 离线`;
      const strokeColor = isSelected || isHovered
        ? "#2e90a8"
        : (peer.hasUnread ? "#f59e0b" : (isOnline ? "rgba(46, 144, 168, 0.72)" : pal.pillBorder));
      const sprite = getPillSprite(pillLabel, "", 14, dotColor, strokeColor, 1.3, dotColor, isOnline, pal);
      const lw = sprite ? sprite.w : 88;
      const lh = sprite ? sprite.h : 20;
      const lx = pm.x - lw / 2;
      const ly = geom.topY - lh - 5 * sc;

      const petBubble = entityBubbles.get(peerKey);
      let activeBubble = (petBubble && animClock < petBubble.until) ? petBubble : null;
      if (!activeBubble && peer.hasUnread && peer.greetingText) {
        activeBubble = { text: peer.greetingText, accent: "#2e90a8" };
      }

      if (!labelsHidden || isHovered || isSelected || Boolean(activeBubble)) {
        pendingPills.push({
          kind: "peer",
          id: pn.id,
          x: lx,
          y: ly,
          origX: lx,
          origY: ly,
          w: lw,
          h: lh,
          priority: isSelected ? 88 : (peer.hasUnread ? 82 : (isOnline ? 72 : 52)),
          centerX: pm.x,
          anchorX: pm.x,
          anchorY: geom.topY,
          alpha: isOnline ? 1 : 0.82,
          sprite,
          bubble: activeBubble,
        });
      }

      hitItems.push({
        kind: "peer",
        id: pn.id,
        data: peer,
        x: Math.min(pm.x - geom.width * 0.52, lx - 4),
        y: ly - 4,
        w: Math.max(geom.width * 1.05, lw + 8),
        h: (pm.y + 12) - (ly - 4),
      });
    }

    function drawCharacterPinBadge(ctx, cx, cy, pal) {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.beginPath();
      ctx.arc(0, 0, 7, 0, Math.PI * 2);
      ctx.fillStyle = theme === "dark" ? "rgba(31, 46, 38, 0.92)" : "rgba(255, 255, 255, 0.94)";
      ctx.fill();
      ctx.lineWidth = 1.2;
      ctx.strokeStyle = pal && pal.ok ? pal.ok : "#2a8c57";
      ctx.stroke();
      // Restrained miniature pushpin icon
      ctx.strokeStyle = pal && pal.ok ? pal.ok : "#2a8c57";
      ctx.fillStyle = pal && pal.ok ? pal.ok : "#2a8c57";
      ctx.lineWidth = 1.25;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(0, 1.5);
      ctx.lineTo(0, 4.2);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0, -1.2, 2.3, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    function drawResolvedPillsPass(pal) {
      if (!pendingPills.length) {
        lastRenderedPillRects = [];
        return;
      }
      CreaturesMod.resolveLabelRects(pendingPills, placedBubbles);
      lastRenderedPillRects = pendingPills.filter((p) => !p.hidden).map((p) => ({ id: p.id, kind: p.kind, x: p.x, y: p.y, w: p.w, h: p.h }));

      // Seed speech bubble collision layer with visible resolved pills so speech bubbles never cover topic titles
      for (let i = 0; i < pendingPills.length; i++) {
        const p = pendingPills[i];
        if (!p.hidden) placedBubbles.push({ x: p.x - 2, y: p.y - 2, w: p.w + 4, h: p.h + 4 });
      }

      // Render lower-priority pills first so hovered/selected/high-priority pills always sit cleanly on top!
      const drawOrder = pendingPills.slice().sort((a, b) => Number(a.priority ?? 50) - Number(b.priority ?? 50));
      for (let i = 0; i < drawOrder.length; i++) {
        const p = drawOrder[i];
        const pillAlpha = clamp(Number.isFinite(p.alpha) ? p.alpha : 1, 0, 1);
        ctx.save();
        try {
          ctx.globalAlpha = pillAlpha;
          if (p.hidden) {
            // Crowded lower-priority pill retreated cleanly: draw a tiny status dot right above the sheep (hover reveals full pill!)
            if (p.kind === "topic" && Number.isFinite(p.anchorX) && Number.isFinite(p.anchorY)) {
              ctx.save();
              ctx.fillStyle = p.stateDotColor || "#8ea498";
              ctx.strokeStyle = "#ffffff";
              ctx.lineWidth = 1.5;
              ctx.beginPath();
              ctx.arc(p.anchorX, p.anchorY - 6, 4.2, 0, Math.PI * 2);
              ctx.fill();
              ctx.stroke();
              ctx.restore();
            }
            continue;
          }
          // Subtle anchor pointer / thin tether connecting pill cleanly to its exact host sheep!
          if (p.kind === "topic" && Number.isFinite(p.anchorX) && Number.isFinite(p.anchorY)) {
            const pillMidX = p.x + p.w * 0.5;
            const pillBotY = p.y + p.h;
            const stemX = clamp(p.anchorX, p.x + 12, p.x + p.w - 12);
            ctx.save();
            if ((p.offsetDist || 0) > 8) {
              ctx.strokeStyle = pal.pillBorder;
              ctx.lineWidth = 1.1;
              ctx.globalAlpha = pillAlpha * 0.72;
              ctx.beginPath();
              ctx.moveTo(stemX, pillBotY - 0.5);
              ctx.lineTo(p.anchorX, p.anchorY);
              ctx.stroke();
            } else {
              ctx.fillStyle = pal.pillBg;
              ctx.beginPath();
              ctx.moveTo(pillMidX - 3.6, pillBotY - 0.5);
              ctx.lineTo(pillMidX + 3.6, pillBotY - 0.5);
              ctx.lineTo(pillMidX, pillBotY + 3.8);
              ctx.closePath();
              ctx.fill();
            }
            ctx.restore();
          }
          if (p.sprite) {
            const pPad = p.sprite.pad * (p.pillScale || 1);
            ctx.drawImage(
              p.sprite.canvas,
              p.x - pPad,
              p.y - pPad,
              p.w + pPad * 2,
              p.h + pPad * 2
            );
          }
          if (p.kind === "topic" && p.isPinned) {
            drawCharacterPinBadge(ctx, p.x + 2, p.y + 1, pal);
          }
          if (p.kind === "topic" && (p.hasPending || p.unreadCount > 0)) {
            drawTopicCornerBadges(ctx, {
              anchorX: p.x + p.w - 3,
              anchorY: p.y + 1,
              hasPending: p.hasPending,
              unreadCount: p.unreadCount,
              pal,
            });
          }
          if (p.bubble) {
            drawSpeechBubble(p.centerX, p.y - 8, p.bubble.text, p.bubble.accent, pal);
          }
        } finally {
          ctx.restore();
        }
      }
    }

    /* ---------------- Layer 2b / 5: Dynamic Sky (Stars, Moon, Clouds, Fog, Flash), Warm Lanterns & Particles ---------------- */
    const NIGHT_LANTERNS = [
      { x: 545, y: 368, r: 84, phase: 0.2 },   // Barn upper gable lantern
      { x: 336, y: 542, r: 66, phase: 1.3 },   // Dog feeding station warm lamp
      { x: 1858, y: 552, r: 74, phase: 2.1 },  // Wooden sheepfold lantern
    ];

    function drawDynamicSkyLayer(wState) {
      const W = LayoutMod.WORLD_W;

      // 1. Subtle twinkling stars + soft lunar halo aligned over backdrop-night's hand-painted crescent moon (zero duplicate moon!)
      const sAlpha = Number(wState.starsAlpha || 0);
      const mAlpha = Number(wState.moonAlpha || 0);
      if (sAlpha > 0.03 || mAlpha > 0.03) {
        ctx.save();
        if (sAlpha > 0.03) {
          ctx.fillStyle = "#f4f8ff";
          for (let i = 0; i < NIGHT_STARS.length; i++) {
            const st = NIGHT_STARS[i];
            const tw = effectsEnabled ? (0.45 + 0.55 * Math.sin(animClock * 1.9 + st[3])) : 0.75;
            ctx.globalAlpha = clamp(sAlpha * tw * 0.78, 0, 0.82);
            ctx.beginPath();
            ctx.arc(st[0] * WORLD_SCALE, st[1] * WORLD_SCALE, st[2] * WORLD_SCALE, 0, Math.PI * 2);
            ctx.fill();
          }
        }
        if (mAlpha > 0.03 && moonGlowSprite) {
          const moonPos = getSkinScene()?.moon || { x: 1234, y: 108 };
          const mx = moonPos.x * WORLD_SCALE;
          const my = moonPos.y * WORLD_SCALE;
          const haloHalf = 96 * WORLD_SCALE;
          const breath = effectsEnabled ? (0.88 + 0.12 * Math.sin(animClock * 0.9)) : 0.92;
          ctx.globalCompositeOperation = "screen";
          ctx.globalAlpha = clamp(mAlpha * 0.36 * breath, 0, 0.42);
          ctx.drawImage(moonGlowSprite, mx - haloHalf, my - haloHalf, haloHalf * 2, haloHalf * 2);
          ctx.globalCompositeOperation = "source-over";
        }
        ctx.restore();
      }

      // 2. Multi-variant painterly/ink-wash drifting clouds placed STRICTLY BETWEEN the clean sky and the
      //    pixel-accurate mountain/tree/windmill foreground occlusion matte (tucked behind distant ridges!).
      //    In Eco Mode / reduced-motion, cloudDriftClock pauses cleanly while clouds remain softly parked.
      const cover = Math.max(0.18, Number(wState.cloudCover || 0));
      lastVisibleCloudCount = 0;
      const cloudMode = resolveCloudPaletteMode(wState);
      const cloudStyle = getSkinScene()?.cloudStyle || "watercolor";
      const cloudSet = getCloudSpriteSet(cloudMode, cloudStyle);
      if (cloudSet && cloudSet.length) {
        const minSkyX = -260 * WORLD_SCALE;
        const maxSkyX = W + 260 * WORLD_SCALE;
        const span = maxSkyX - minSkyX;
        const baseOpacity = cloudMode === "night"
          ? 0.72
          : cloudMode === "storm"
            ? 0.84
            : cloudMode === "overcast"
              ? 0.86
              : cloudMode === "dawn" || cloudMode === "dusk"
                ? 0.80
                : 0.86;
        ctx.save();
        for (let i = 0; i < SKY_CLOUDS.length; i++) {
          const cl = SKY_CLOUDS[i];
          if (cover < cl.minCover) continue;
          const spr = cloudSet[cl.variant % cloudSet.length] || softMistSprite;
          if (!spr) continue;
          const density = clamp((cover - cl.minCover + 0.36) / 0.54, 0.45, 1.0);
          const offset = ((cl.x * WORLD_SCALE - minSkyX) + cloudDriftClock * cl.speed * WORLD_SCALE) % span;
          const cx = minSkyX + (offset < 0 ? offset + span : offset);
          const cy = cl.y * WORLD_SCALE;
          const cw = cl.w * WORLD_SCALE;
          const ch = cl.h * WORLD_SCALE;
          if (lastVisibleCloudCount === 0) lastFirstCloudX = Number(cx.toFixed(2));
          lastVisibleCloudCount++;
          ctx.globalAlpha = clamp(cl.alpha * density * baseOpacity, 0.14, 0.90);
          ctx.drawImage(spr, cx - cw * 0.5, cy - ch * 0.5, cw, ch);
        }
        ctx.restore();
      }

      // 3. Restrained thunderstorm occasional sky flash (gentle cool-white upper sky pulse, behind mountains)
      if (isWindAnimActive() && lightningFlash > 0.02) {
        const pulse = lightningFlash > 0.55 ? lightningFlash : lightningFlash * 0.55;
        ctx.save();
        ctx.fillStyle = `rgba(224, 238, 255, ${(clamp(pulse * 0.24, 0, 0.24)).toFixed(3)})`;
        ctx.fillRect(0, 0, W, SKY_OCCLUSION_WORLD_H);
        ctx.restore();
      }

      // 4. Pixel-accurate foreground occlusion pass: distant mountain ridges, pine trees, oak canopies,
      //    barn silo & windmill tower composite cleanly IN FRONT OF the clouds & lightning (single blit!).
      if (!skyFgCacheReady) {
        ensureWorldBackdropCache(wState);
      }
      if (skyFgCacheReady && skyFgCache) {
        ctx.drawImage(skyFgCache, 0, 0, W, SKY_OCCLUSION_WORLD_H);
      }
    }

    function drawFogLayer(wState) {
      const fAlpha = Number(wState.fogAlpha || 0);
      if (fAlpha < 0.02 || !softMistSprite) return;
      const W = LayoutMod.WORLD_W;
      const span = W + 920 * WORLD_SCALE;
      ctx.save();
      for (let i = 0; i < FOG_BANDS.length; i++) {
        const fb = FOG_BANDS[i];
        const drift = isWindAnimActive() ? cloudDriftClock * fb.speed * WORLD_SCALE : 0;
        const cx = ((fb.x * WORLD_SCALE + drift) % span) - 460 * WORLD_SCALE;
        const rx = fb.rx * WORLD_SCALE;
        const ry = fb.ry * WORLD_SCALE;
        ctx.globalAlpha = clamp(fAlpha * fb.alpha, 0, 0.42);
        ctx.drawImage(softMistSprite, cx - rx, fb.y * WORLD_SCALE - ry, rx * 2, ry * 2);
      }
      ctx.restore();
    }

    function drawNightLanternGlows(wState) {
      const lAlpha = Math.max(Number(wState.lanternAlpha || 0), wState.nightAlpha > 0.35 ? wState.nightAlpha : 0);
      if (!effectsEnabled || lAlpha < 0.12 || !lanternGlowSprite) return;
      const lanterns = getSkinScene()?.lanterns || NIGHT_LANTERNS;
      ctx.save();
      ctx.globalCompositeOperation = "screen";
      for (let i = 0; i < lanterns.length; i++) {
        const l = lanterns[i];
        const breath = 0.78 + 0.22 * Math.sin(animClock * 1.9 + l.phase);
        ctx.globalAlpha = clamp(lAlpha * 0.46 * breath, 0, 0.50);
        const rad = l.r * WORLD_SCALE * (0.94 + 0.08 * breath);
        ctx.drawImage(lanternGlowSprite, l.x * WORLD_SCALE - rad, l.y * WORLD_SCALE - rad, rad * 2, rad * 2);
      }
      ctx.restore();
    }

    function drawWindTreesLayer(wState) {
      lastVisibleTreeBoughCount = 0;
      lastTreeSampleAngleDeg = 0;
      if (!isWindAnimActive()) return;
      const tAmp = Number(wState.treeAmp || 0);
      const tLean = Number(wState.treeLean || 0);
      if (tAmp < 0.015 && tLean < 0.015) return;
      const isNight = wState.nightAlpha > 0.5;
      const foliageStyle = getSkinScene()?.foliageStyle || "meadow";
      if (foliageStyle === "none") return;
      const isShanshui = foliageStyle === "shanshui";
      const dir = (wState.condition === "rain" || wState.condition === "thunderstorm" || wState.condition === "snow") ? -1 : 1;

      // 1. Subtle feathered backdrop canopy breathing behind outer leafy/pine boughs
      const sprites = ensureTreeCanopySprites(isNight);
      if (sprites && sprites.length) {
        ctx.save();
        for (let i = 0; i < TREE_CANOPIES.length; i++) {
          const c = TREE_CANOPIES[i];
          const spr = sprites[i];
          if (!spr) continue;
          const sway = Math.sin(treeSwayPhase * c.freqMul + c.phase) * 0.78 + Math.sin(treeSwayPhase * 0.55 + c.phase * 1.7) * 0.22;
          const shearX = clamp(dir * (tLean * 0.16 + tAmp * 0.145 * sway) * c.ampMul, -0.24, 0.24);
          ctx.save();
          ctx.translate(c.pivotX * WORLD_SCALE, c.pivotY * WORLD_SCALE);
          if (typeof ctx.transform === "function") ctx.transform(1, 0, shearX, 1, 0, 0);
          else ctx.rotate(shearX * 0.45);
          ctx.drawImage(spr, (c.x - c.pivotX) * WORLD_SCALE, (c.y - c.pivotY) * WORLD_SCALE, c.w * WORLD_SCALE, c.h * WORLD_SCALE);
          ctx.restore();
        }
        ctx.restore();
      }

      // 2. High-contrast pre-baked fine-brushstroke bough silhouettes (oak in pasture, pine & bamboo in shanshui)
      const boughSprites = isShanshui
        ? (isNight ? shanshuiBoughsNight : shanshuiBoughsDay)
        : (isNight ? treeBoughsNight : treeBoughsDay);
      const boughList = isShanshui ? SHANSHUI_TREE_BOUGHS : TREE_BOUGHS;
      if (boughSprites && boughSprites.length) {
        ctx.save();
        ctx.globalAlpha = isNight ? 0.78 : (isShanshui ? 0.76 : 0.80);
        for (let i = 0; i < boughList.length; i++) {
          const b = boughList[i];
          const spr = boughSprites[b.variant] || boughSprites[0];
          if (!spr) continue;
          const gust = Math.sin(treeSwayPhase * 0.68 - dir * b.x * 0.0028 + b.phase * 0.7);
          const sway = Math.sin(treeSwayPhase * b.freqMul + b.phase) * 0.78 + gust * 0.22;
          const rotRad = clamp(dir * (tLean * 0.12 + tAmp * 0.15 * sway) * b.ampMul, -0.32, 0.32);
          const shearX = clamp(dir * (tLean * 0.14 + tAmp * 0.13 * sway) * b.ampMul, -0.25, 0.25);
          if (i === 0) lastTreeSampleAngleDeg = Number((rotRad * 180 / Math.PI).toFixed(2));
          lastVisibleTreeBoughCount++;
          const w = spr.width * b.scale * WORLD_SCALE;
          const h = spr.height * b.scale * WORLD_SCALE;
          const ox = b.pivotOx * b.scale * WORLD_SCALE;
          const oy = b.pivotOy * b.scale * WORLD_SCALE;
          ctx.save();
          ctx.translate(b.x * WORLD_SCALE, b.y * WORLD_SCALE);
          ctx.rotate(rotRad);
          if (typeof ctx.transform === "function") ctx.transform(1, 0, shearX, 1, 0, 0);
          ctx.drawImage(spr, -ox, -oy, w, h);
          ctx.restore();
        }
        ctx.restore();
      }
    }

    function drawWindGrassLayer(wState, foregroundOnly) {
      if (!isWindAnimActive()) return;
      const gAmp = Number(wState.grassAmp || 0);
      const gLean = Number(wState.grassLean || 0);
      if (gAmp < 0.02 && gLean < 0.01) return;
      const foliageStyle = getSkinScene()?.foliageStyle || "meadow";
      if (foliageStyle === "none") return;
      const isShanshui = foliageStyle === "shanshui";
      const isCartoon = foliageStyle === "cartoon";
      const sprites = isShanshui
        ? (wState.nightAlpha > 0.5 ? shanshuiGrassNight : shanshuiGrassDay)
        : isCartoon
          ? (wState.nightAlpha > 0.5 ? cartoonGrassNight : cartoonGrassDay)
          : (wState.nightAlpha > 0.5 ? grassSpritesNight : grassSpritesDay);
      const dir = (wState.condition === "rain" || wState.condition === "thunderstorm" || wState.condition === "snow") ? -1 : 1;
      ctx.save();
      ctx.globalAlpha = isShanshui
        ? (wState.nightAlpha > 0.5 ? 0.52 : 0.60)
        : isCartoon
          ? (wState.nightAlpha > 0.5 ? 0.58 : 0.68)
          : (wState.nightAlpha > 0.5 ? 0.78 : 0.84);
      for (let i = 0; i < GRASS_TUFTS.length; i++) {
        const t = GRASS_TUFTS[i];
        const isFg = t.y >= 950;
        if (foregroundOnly !== isFg) continue;
        const spr = sprites[t.kind] || sprites[0];
        if (!spr) continue;
        const w = spr.width * t.scale * WORLD_SCALE;
        const h = spr.height * t.scale * WORLD_SCALE;
        const gustWave = Math.sin(grassSwayPhase * 0.72 - dir * t.x * 0.0042 + t.phase * 0.6);
        const sway = Math.sin(grassSwayPhase * t.freqMul + t.phase);
        const shearX = clamp(
          dir * (gLean * 0.24 * t.leanMul + gAmp * (0.16 * sway + 0.055 * gustWave) * t.leanMul),
          -0.42,
          0.42
        );
        ctx.save();
        ctx.translate(t.x * WORLD_SCALE, t.y * WORLD_SCALE);
        if (typeof ctx.transform === "function") ctx.transform(1, 0, shearX, 1, 0, 0);
        else ctx.rotate(shearX * 0.5);
        ctx.drawImage(spr, -w * 0.5, -h, w, h);
        ctx.restore();
      }
      ctx.restore();
    }

    function drawParticlesLayer() {
      if (!isWindAnimActive()) return;
      for (let i = 0; i < MAX_PARTICLES; i++) {
        const p = particles[i];
        if (!p.active) continue;
        const t = p.life / p.maxLife;
        const fade = t < 0.2 ? t / 0.2 : 1 - (t - 0.2) / 0.8;

        if (p.kind === "firefly" && fireflyGlowSprite) {
          const glow = 0.52 + 0.48 * Math.sin(animClock * 3.8 + p.phase);
          const alpha = clamp(fade * glow, 0, 1);
          const rad = p.r * 3.6;
          const prevA = ctx.globalAlpha;
          ctx.globalAlpha = alpha;
          ctx.drawImage(fireflyGlowSprite, p.x - rad, p.y - rad, rad * 2, rad * 2);
          ctx.globalAlpha = prevA;
          continue;
        }

        ctx.save();
        if (p.kind === "rain") {
          ctx.globalAlpha = 0.58 * fade;
          ctx.strokeStyle = p.color;
          ctx.lineWidth = p.r || 1.5;
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(p.x - p.vx * 0.032, p.y - p.vy * 0.032);
          ctx.stroke();
        } else if (p.kind === "snow") {
          ctx.globalAlpha = 0.88 * fade;
          ctx.fillStyle = p.color;
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
          ctx.fill();
          if (p.r >= 3.1) {
            ctx.globalAlpha = 0.32 * fade;
            ctx.beginPath();
            ctx.arc(p.x, p.y, p.r * 1.7, 0, Math.PI * 2);
            ctx.fill();
          }
        } else if (p.kind === "ripple") {
          ctx.globalAlpha = 0.52 * (1 - t);
          ctx.strokeStyle = p.color;
          ctx.lineWidth = 1.25;
          ctx.beginPath();
          ctx.ellipse(p.x, p.y, p.r, p.r * 0.38, 0, 0, Math.PI * 2);
          ctx.stroke();
        } else if (p.kind === "butterfly" && CreaturesMod) {
          CreaturesMod.drawButterflyGlyph(ctx, p.x, p.y, p.r, p.color, animClock * 11.5 + p.phase, 0.92 * fade);
        } else if (p.kind === "ring") {
          ctx.globalAlpha = 0.78 * (1 - t);
          ctx.strokeStyle = p.color;
          ctx.lineWidth = 2.5;
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
          ctx.stroke();
        } else if (p.kind === "dust") {
          const puffFade = (1 - t) * (1 - t);
          ctx.globalAlpha = 0.56 * puffFade;
          ctx.fillStyle = p.color;
          ctx.beginPath();
          ctx.ellipse(p.x, p.y, p.r * 1.35, p.r * 0.92, 0, 0, Math.PI * 2);
          ctx.fill();
        } else if (p.kind === "crumb") {
          ctx.globalAlpha = 0.85 * (1 - t);
          ctx.fillStyle = p.color;
          ctx.beginPath();
          ctx.ellipse(p.x, p.y, p.r * 1.1, p.r * 0.65, p.phase, 0, Math.PI * 2);
          ctx.fill();
        } else if (p.kind === "leaf") {
          ctx.globalAlpha = 0.86 * fade;
          ctx.fillStyle = p.color;
          ctx.translate(p.x, p.y);
          ctx.rotate(animClock * 3.4 + p.phase);
          if (getSkinScene()?.leafStyle === "bamboo") {
            const len = p.r * 2.2;
            const wid = p.r * 0.42;
            ctx.beginPath();
            ctx.moveTo(-len * 0.5, 0);
            ctx.quadraticCurveTo(0, -wid, len * 0.5, 0);
            ctx.quadraticCurveTo(0, wid, -len * 0.5, 0);
            ctx.closePath();
            ctx.fill();
          } else {
            ctx.beginPath();
            ctx.ellipse(0, 0, p.r * 1.45, p.r * 0.62, 0, 0, Math.PI * 2);
            ctx.fill();
          }
        } else if (p.kind === "heart" && CreaturesMod) {
          CreaturesMod.drawHeartGlyph(ctx, p.x, p.y, p.r * (0.85 + 0.25 * Math.sin(t * Math.PI)), p.color, 0.92 * fade);
        } else if (p.kind === "star" && CreaturesMod) {
          const twinkle = 0.72 + 0.28 * Math.sin(animClock * 9.0 + p.phase);
          CreaturesMod.drawStarGlyph(ctx, p.x, p.y, p.r * (0.85 + 0.25 * twinkle), p.color, animClock * 2.4 + p.phase, fade * twinkle);
        } else {
          // Dandelion seeds / sunlit dust / mist
          ctx.globalAlpha = 0.64 * fade;
          ctx.fillStyle = p.color;
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }
    }

    /* ---------------- Main Composite Frame ---------------- */
    function drawFrame() {
      if (!layout) return;
      const wState = weather.getState();
      const pal = assets.getPalette(wState.nightAlpha > 0.5 ? "dark" : "light");

      // Declarative frame reset: never allow a prior frame's globalAlpha or composite mode to leak!
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
      lastRenderedSheepStates.clear();

      const canUseCache = camera.isSettled() && !wState.transitioning && ensureBackdropCache(wState);
      if (canUseCache) {
        // 1:1 device-pixel blit of pre-rendered Layer 1 (Backdrop) + Layer 2 (Weather) — zero per-frame resampling!
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.drawImage(backdropCache, 0, 0);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      } else {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        const scBg = getSkinScene();
        ctx.fillStyle = wState.nightAlpha > 0.5
          ? ((scBg && scBg.nightBgFallback) || "#0d1620")
          : ((scBg && scBg.dayBgFallback) || "#5c7d4d");
        ctx.fillRect(0, 0, viewW, viewH);
      }

      ctx.save();
      try {
        camera.applyTransform(ctx);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "medium";

        hitItems.length = 0;
        placedBubbles.length = 0;
        pendingPills.length = 0;
        machineCampPlaques.length = 0;
        renderEntities.length = 0;

        if (!canUseCache) {
          // During active pan/zoom: single drawImage from worldBackdropCache (0 gradients / 0 screen composite per frame!)
          if (!wState.transitioning && ensureWorldBackdropCache(wState)) {
            ctx.drawImage(worldBackdropCache, 0, 0, LayoutMod.WORLD_W, LayoutMod.WORLD_H);
          } else {
            drawBackdropLayer(ctx, wState);
            drawWeatherLayer(ctx, wState);
          }
        }

        // Layer 2b: Dynamic Sky (Stars, Crescent Moon, Wind-Driven Clouds, Subtle Thunderstorm Flash) & Far/Mid Fog
        drawDynamicSkyLayer(wState);
        drawFogLayer(wState);

        // Layer 3: Aligned Landmarks (Barn/Silo, Trough, Windmill Blades, Sheepfold) + Warm Lantern Glows
        drawNightLanternGlows(wState);
        drawWindTreesLayer(wState);
        drawLandmarksLayer(pal, wState);
        drawWindGrassLayer(wState, false);

        if (isGameSandbox()) {
          // Isolated Sandbox Game Layer (hides real topic sheep, pills, mailbox & popovers; zero real-data intrusion)
          lastRenderedPillRects = [];
          if (typeof gameBridge.render === "function") {
            gameBridge.render(ctx, { assets, CreaturesMod, LayoutMod, pal, wState, coat, animClock, effectsEnabled });
          }
          drawWindGrassLayer(wState, true);
          drawParticlesLayer();
        } else {
        const overlayMode = isGameOverlay();
        const gameRenderEnv = overlayMode ? { assets, CreaturesMod, LayoutMod, pal, wState, coat, animClock, effectsEnabled } : null;
        // Machine-distribution view: organic dashed camp turf boundaries drawn UNDER sheep (plaques drawn ON TOP in Layer 4b!)
        if (viewMode === "machine" && layout.islands && layout.islands.length) {
          for (let i = 0; i < layout.islands.length; i++) {
            const isl = layout.islands[i];
            const m = isl.machine;
            const islHover = hoveredTarget && hoveredTarget.kind === "island" && hoveredTarget.id === m.id;
            const rx = isl.rx || 170;
            const ry = isl.ry || 74;

            ctx.save();
            ctx.strokeStyle = islHover ? pal.selectRing : (m.online ? "rgba(255, 250, 232, 0.42)" : "rgba(218, 92, 82, 0.45)");
            ctx.fillStyle = m.online ? "rgba(255, 252, 238, 0.06)" : "rgba(218, 92, 82, 0.06)";
            ctx.lineWidth = islHover ? 2.2 : 1.4;
            ctx.setLineDash([7, 6]);
            ctx.beginPath();
            ctx.ellipse(isl.centerX, isl.centerY + 8, rx * 1.05, ry * 1.08, 0, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
            ctx.restore();

            machineCampPlaques.push({ isl, m, islHover, ry });
          }
        }

        // Layer 4: Y-Depth Sorted Ground Entities (Mailbox, Topic Sheep, Collie, Visitor Peer Dogs)
        if (overlayMode && typeof gameBridge.renderBackground === "function") {
          gameBridge.renderBackground(ctx, gameRenderEnv);
        }
        ctx.globalAlpha = 1;
        const activeMb = getActiveLandmarks().mailbox;
        renderEntities.push({ kind: 0, y: activeMb.footY, ref: activeMb });
        for (let i = 0; i < layout.sheepNodes.length; i++) {
          const sn = layout.sheepNodes[i];
          const m = sheepMotion.get(sn.key);
          const gameOv = (overlayMode && typeof gameBridge.getSheepOverride === "function")
            ? gameBridge.getSheepOverride(sn.key)
            : null;
          if (gameOv && gameOv.hidden) continue;
          renderEntities.push({ kind: 1, y: (gameOv && Number.isFinite(gameOv.y)) ? gameOv.y : (m ? m.y : sn.y), ref: sn, gameOv });
        }
        if (Array.isArray(layout.peerNodes)) {
          for (let i = 0; i < layout.peerNodes.length; i++) {
            const pn = layout.peerNodes[i];
            const pm = peerMotion.get(pn.id);
            renderEntities.push({ kind: 3, y: pm ? pm.y : pn.y, ref: pn });
          }
        }
        if (overlayMode && typeof gameBridge.getExtraSheepRenderItems === "function") {
          const extras = gameBridge.getExtraSheepRenderItems();
          if (Array.isArray(extras)) {
            for (let i = 0; i < extras.length; i++) {
              renderEntities.push({ kind: 5, y: extras[i].y, ref: extras[i] });
            }
          }
        }
        if (overlayMode && typeof gameBridge.renderPracticeSheepIfNeeded === "function") {
          gameBridge.renderPracticeSheepIfNeeded(ctx, gameRenderEnv);
        }
        const gamePlayerY = (overlayMode && typeof gameBridge.getPlayerRenderY === "function")
          ? gameBridge.getPlayerRenderY()
          : null;
        if (overlayMode && Number.isFinite(gamePlayerY)) {
          renderEntities.push({ kind: 4, y: gamePlayerY, ref: null });
        } else {
          renderEntities.push({ kind: 2, y: collie.y, ref: null });
        }

        renderEntities.sort((a, b) => a.y - b.y);
        for (let i = 0; i < renderEntities.length; i++) {
          const e = renderEntities[i];
          if (e.kind === 1) drawSheepEntity(e.ref, pal, e.gameOv);
          else if (e.kind === 0) drawMailboxEntity(e.ref, pal);
          else if (e.kind === 3) drawPeerEntity(e.ref, pal);
          else if (e.kind === 4 && typeof gameBridge.renderPlayer === "function") gameBridge.renderPlayer(ctx, gameRenderEnv);
          else if (e.kind === 5 && typeof gameBridge.renderExtraSheep === "function") gameBridge.renderExtraSheep(ctx, e.ref, gameRenderEnv);
          else drawCollieEntity(pal);
        }

        // Draw Machine camp plaques cleanly at 6-o'clock bottom outer rim BELOW every sheep's hooves
        for (let i = 0; i < machineCampPlaques.length; i++) {
          const cp = machineCampPlaques[i];
          const { isl, m, islHover } = cp;
          const campSheep = layout.sheepNodes
            .filter((sn) => sn.groupKey === `m:${m.id}`)
            .map((sn) => sheepMotion.get(sn.key) || sn);
          const pos = LayoutMod.computeMachinePlaquePosition(isl, campSheep);
          const workingTopics = (isl.topics || []).filter((tp) => tp.state === "working").length;
          const subTxt = workingTopics > 0
            ? `${(isl.topics || []).length} 话题 · ${workingTopics} 执行中`
            : `${(isl.topics || []).length} 话题 · ${m.online ? "在线待命" : "离线"}`;
          const mBox = drawWorldPlaque(
            pos.x,
            pos.y,
            `${m.local ? m.name + " (本机)" : m.name}`,
            subTxt,
            m.online ? pal.ok : pal.danger,
            pal,
            { fontSize: 13, subSize: 11, highlight: islHover }
          );
          placedBubbles.push({ x: mBox.x - 4, y: mBox.y - 4, w: mBox.w + 8, h: mBox.h + 8 });
          hitItems.push({
            kind: "island",
            id: m.id,
            data: isl,
            x: mBox.x - 4,
            y: mBox.y - 4,
            w: mBox.w + 8,
            h: mBox.h + 8,
          });
        }

        // Foreground wind-coupled grass & wildflowers (below sheep drop bounds for 2.5D depth)
        drawWindGrassLayer(wState, true);

        // Layer 4b: Anti-overlap Topic Name pills + Collie pill + Speech bubbles (0 pill clipping!)
        drawResolvedPillsPass(pal);

        // Layer 4c: Lifted Sheep during Drag (always top z-order; supports both Barn drop & Meadow repositioning!)
        if (sheepDrag && sheepDrag.active && CreaturesMod) {
          const canPlaceOnMeadow = !sheepDrag.overBarn && viewMode === "topic";
          const drawX = canPlaceOnMeadow && Number.isFinite(sheepDrag.previewX) ? sheepDrag.previewX : sheepDrag.currX;
          const drawY = canPlaceOnMeadow && Number.isFinite(sheepDrag.previewY) ? sheepDrag.previewY : sheepDrag.currY;
          const dsc = clamp(LayoutMod.depthScale(drawY) * 1.08, 0.56, 1.16);
          const wStateNow = weather.getState();
          // Ground landing guide ring on valid grass target when moving sheep on the meadow
          if (canPlaceOnMeadow) {
            ctx.save();
            ctx.strokeStyle = pal.ok;
            ctx.fillStyle = wStateNow.nightAlpha > 0.5 ? "rgba(86, 200, 134, 0.16)" : "rgba(58, 160, 98, 0.16)";
            ctx.lineWidth = 2;
            ctx.setLineDash([5, 4]);
            ctx.beginPath();
            ctx.ellipse(drawX, drawY + 8 * dsc, 36 * dsc, 13 * dsc, 0, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
            ctx.restore();
          }
          // Offset drop shadow below lifted hooves
          CreaturesMod.drawContactShadow(ctx, drawX, drawY + 12 * dsc, 34 * dsc, 10 * dsc, wStateNow.nightAlpha);
          const liftGeom = CreaturesMod.drawTopicSheep(ctx, {
            x: drawX,
            y: drawY - 14 * dsc,
            scale: dsc,
            dir: drawX >= sheepDrag.startWorldX ? "SE" : "SW",
            pose: "walk",
            gaitFrame: (animClock * 9.0) % 4,
            clock: animClock,
            phase: 0,
            assets,
            nightAlpha: wStateNow.nightAlpha,
            attentionCount: 0,
            showClock: false,
            isSelected: true,
            isHovered: false,
            selectRingColor: sheepDrag.overBarn ? pal.amber : pal.ok,
            topicKey: sheepDrag.key,
          });
          const dragCopy = (SpritesMod && typeof SpritesMod.getSkinCopy === "function")
            ? SpritesMod.getSkinCopy(skinId)
            : null;
          const hintTxt = sheepDrag.overBarn
            ? `松手${(dragCopy && dragCopy.sendToBarnVerb) || "收进羊圈"}`
            : canPlaceOnMeadow
              ? `松手安放 · ${CreaturesMod.truncateTopicLabel(sheepDrag.title, 8)}`
              : CreaturesMod.truncateTopicLabel(sheepDrag.title, 10);
          drawSpeechBubble(
            drawX,
            liftGeom.topY - 8,
            hintTxt,
            sheepDrag.overBarn ? pal.amber : pal.ok,
            pal
          );
        }

        // Layer 5: Fixed Object-Pool Particles (+ Overlay Game foreground sparkles & score popups)
        drawParticlesLayer();
        if (overlayMode && typeof gameBridge.renderForeground === "function") {
          gameBridge.renderForeground(ctx, gameRenderEnv);
        }
        }
      } finally {
        ctx.restore();
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = "source-over";
      }

      // Layer 6 helper: Auto-Minimap when zoomed in (pre-baked bg + 8fps throttled redraw!)
      drawMinimap(wState, pal);
    }

    function ensureMinimapBgCache(isNight, mw, mh) {
      if (!minimapBgCache || !minimapBgCtx) return false;
      const key = `${skinId}|${isNight ? "n" : "d"}|${dpr}|${backdropImgRev}`;
      if (minimapBgKey === key) return true;
      const pw = Math.round(mw * dpr);
      const ph = Math.round(mh * dpr);
      if (minimapBgCache.width !== pw || minimapBgCache.height !== ph) {
        minimapBgCache.width = pw;
        minimapBgCache.height = ph;
      }
      minimapBgCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const bgImg = assets.getImage(isNight ? "backdrop-night" : "backdrop-day");
      if (bgImg) {
        minimapBgCtx.drawImage(bgImg, 0, 0, mw, mh);
      } else {
        minimapBgCtx.fillStyle = isNight ? "#1b2c3a" : "#486b42";
        minimapBgCtx.fillRect(0, 0, mw, mh);
      }
      minimapBgKey = key;
      return true;
    }

    function drawMinimap(wState, pal) {
      if (!minimapWrap || !miniCtx || !layout) return;
      if (!minimapEnabled || isGameSandbox()) {
        if (minimapWrap.classList.contains("visible")) minimapWrap.classList.remove("visible");
        return;
      }
      const worldRect = camera.getViewportWorldRect();
      const zoomedIn = worldRect.w < layout.width * 0.92 || worldRect.h < layout.height * 0.92;
      if (minimapWrap.classList.contains("visible") !== zoomedIn) {
        minimapWrap.classList.toggle("visible", zoomedIn);
      }
      if (!zoomedIn) return;

      const isNight = wState.nightAlpha > 0.5;
      const camSig = `${isNight ? 1 : 0}|${Math.round(worldRect.x)}|${Math.round(worldRect.y)}|${Math.round(worldRect.w)}|${Math.round(worldRect.h)}|${layout.sheepNodes.length}|${layout.activeZoneId || "all"}`;
      const now = performance.now();
      // Throttle minimap redraws to ~8fps (125ms) unless camera viewport or night mode changed!
      if (camSig === lastMinimapCamSig && (now - lastMinimapDrawAt) < 125) {
        minimapSkipCount++;
        return;
      }
      lastMinimapCamSig = camSig;
      lastMinimapDrawAt = now;
      minimapDrawCount++;

      const mw = 168, mh = 96;
      if (ensureMinimapBgCache(isNight, mw, mh)) {
        miniCtx.setTransform(1, 0, 0, 1, 0, 0);
        miniCtx.drawImage(minimapBgCache, 0, 0);
        miniCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      } else {
        miniCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
        miniCtx.fillStyle = "#486b42";
        miniCtx.fillRect(0, 0, mw, mh);
      }

      const sx = mw / layout.width;
      const sy = mh / layout.height;

      // Tiny topic sheep dots on minimap
      for (let i = 0; i < layout.sheepNodes.length; i++) {
        const sn = layout.sheepNodes[i];
        const m = sheepMotion.get(sn.key) || sn;
        miniCtx.fillStyle = sn.state === "attention" ? "#e85d4a" : sn.state === "working" ? "#4fc084" : sn.state === "scheduled" ? "#75a9cf" : "#ffffff";
        miniCtx.beginPath();
        miniCtx.arc(m.x * sx, m.y * sy, 2.5, 0, Math.PI * 2);
        miniCtx.fill();
      }
      // Subtle visitor peer dog dots on minimap
      if (Array.isArray(layout.peerNodes)) {
        for (let i = 0; i < layout.peerNodes.length; i++) {
          const pn = layout.peerNodes[i];
          const pm = peerMotion.get(pn.id) || pn;
          miniCtx.fillStyle = pn.online ? "#38bdf8" : "rgba(148, 163, 184, 0.7)";
          miniCtx.beginPath();
          miniCtx.arc(pm.x * sx, pm.y * sy, pn.online ? 2.4 : 1.8, 0, Math.PI * 2);
          miniCtx.fill();
        }
      }

      // Viewport rectangle (high-contrast white halo + coral-red inner stroke so it pops on all day/night skins)
      const vx1 = clamp(worldRect.x * sx, 1, mw - 9);
      const vy1 = clamp(worldRect.y * sy, 1, mh - 9);
      const vx2 = clamp((worldRect.x + worldRect.w) * sx, vx1 + 8, mw - 1);
      const vy2 = clamp((worldRect.y + worldRect.h) * sy, vy1 + 8, mh - 1);
      const vw = vx2 - vx1;
      const vh = vy2 - vy1;
      miniCtx.fillStyle = "rgba(255, 255, 255, 0.12)";
      miniCtx.fillRect(vx1, vy1, vw, vh);
      miniCtx.strokeStyle = "rgba(255, 255, 255, 0.94)";
      miniCtx.lineWidth = 2.6;
      miniCtx.strokeRect(vx1, vy1, vw, vh);
      miniCtx.strokeStyle = "#ff5a45";
      miniCtx.lineWidth = 1.5;
      miniCtx.strokeRect(vx1, vy1, vw, vh);
    }

    function hitTest(wx, wy) {
      for (let i = hitItems.length - 1; i >= 0; i--) {
        const it = hitItems[i];
        if (wx >= it.x && wx <= it.x + it.w && wy >= it.y && wy <= it.y + it.h) {
          return it;
        }
      }
      return null;
    }

    function tick(now) {
      rafId = 0;
      if (document.hidden) {
        currentTier = "0fps (后台暂停)";
        reportStats(camera.state.scale, currentTier);
        return;
      }

      if (isInputPaused(now)) {
        pauseForInput();
        return;
      }

      const gamePlaying = isGamePlaying();
      const isHigh = gamePlaying || now < highFpsUntil || !camera.isSettled() || weather.getState().transitioning;
      const hasAnim = needsContinuousAnim();

      if (!isHigh && !hasAnim) {
        const tR0 = performance.now();
        drawFrame();
        recordFrameTiming(0, performance.now() - tR0);
        currentTier = effectsEnabled ? "0fps (静息省电)" : "0fps (节能静息)";
        reportStats(camera.state.scale, currentTier);
        return;
      }

      const targetInterval = gamePlaying
        ? (effectsEnabled ? 16 : 33)
        : (isHigh ? 16 : (effectsEnabled ? 45 : 83)); // 60fps interactive (30fps eco game) vs 22fps full vs 12fps Eco Mode
      if (now - lastFrameAt >= targetInterval - 2) {
        const dt = Math.min(0.1, Math.max(0.008, (now - lastFrameAt) / 1000));
        lastFrameAt = now;
        animClock += dt;
        const t0 = performance.now();
        updateSimulation(dt);
        const t1 = performance.now();
        drawFrame();
        const t2 = performance.now();
        recordFrameTiming(t1 - t0, t2 - t1);
        currentTier = gamePlaying
          ? (effectsEnabled ? "60fps (游戏)" : "30fps (节能游戏)")
          : (isHigh ? "60fps" : (effectsEnabled ? "22fps" : "12fps (节能)"));
        reportStats(camera.state.scale, currentTier);
      }
      rafId = requestAnimationFrame(tick);
    }

    function schedule() {
      if (document.hidden || isInputPaused()) return;
      if (!rafId) {
        lastFrameAt = lastFrameAt ? lastFrameAt : performance.now() - 50;
        rafId = requestAnimationFrame(tick);
      }
    }

    function renderOnce() {
      if (document.hidden) return;
      weather.step(0.016, getWeatherContext());
      drawFrame();
      reportStats(camera.state.scale, isInputPaused() ? "0fps (输入静默)" : currentTier);
      if (!isInputPaused() && (needsContinuousAnim() || !camera.isSettled() || performance.now() < highFpsUntil)) {
        schedule();
      }
    }

    function cancelDrag() {
      const hadDrag = Boolean(sheepDrag || dragging);
      sheepDrag = null;
      dragging = false;
      canvas.classList.remove("dragging");
      if (hadDrag) {
        renderOnce();
      }
      return hadDrag;
    }

    // Pointer Events (Sheep Drag-to-Barn >8px threshold vs Click vs Camera Pan; isolated routing in Game Mode)
    canvas.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const w = camera.screenToWorld(sx, sy);
      if (isGameActive()) {
        if (typeof gameBridge.handlePointer === "function") {
          gameBridge.handlePointer("down", w.x, w.y, e);
        }
        return;
      }
      const hit = hitTest(w.x, w.y);
      if (hit && hit.kind === "topic" && !(hit.data && hit.data.isFreePasture) && !(layout && layout.zenMode)) {
        const m = sheepMotion.get(hit.id);
        const initX = m ? m.x : w.x;
        const initY = m ? m.y : w.y;
        const initClamped = typeof LayoutMod.clampTopicDropPosition === "function"
          ? LayoutMod.clampTopicDropPosition(initX, initY)
          : { x: initX, y: initY, scale: LayoutMod.depthScale(initY) };
        sheepDrag = {
          key: hit.id,
          title: (hit.data && hit.data.title) || hit.id,
          startClientX: e.clientX,
          startClientY: e.clientY,
          startWorldX: initX,
          startWorldY: initY,
          currX: w.x,
          currY: w.y,
          previewX: initClamped.x,
          previewY: initClamped.y,
          previewScale: initClamped.scale,
          active: false,
          overBarn: false,
        };
        dragging = false;
        bumpHighFps(1200);
        return;
      }
      sheepDrag = null;
      dragging = true;
      const freePastureDragHit = (hit && hit.kind === "topic" && hit.data && hit.data.isFreePasture && !(layout && layout.zenMode))
        ? hit.data
        : null;
      dragStart = {
        x: e.clientX,
        y: e.clientY,
        tx: camera.state.tx,
        ty: camera.state.ty,
        moved: false,
        freePastureDragHit,
        freePastureNotified: false,
      };
      canvas.classList.add("dragging");
      bumpHighFps(1200);
    });

    global.addEventListener("mousemove", (e) => {
      if (isGameActive()) {
        if (e.target === canvas) {
          const rect = canvas.getBoundingClientRect();
          const sx = e.clientX - rect.left;
          const sy = e.clientY - rect.top;
          if (sx >= 0 && sy >= 0 && sx <= viewW && sy <= viewH) {
            const w = camera.screenToWorld(sx, sy);
            if (typeof gameBridge.handlePointer === "function") {
              gameBridge.handlePointer("move", w.x, w.y, e);
            }
          }
        }
        return;
      }
      if (!dragging && !sheepDrag && e.target !== canvas) return;
      // Guard against lost mouseup (e.g. pointer released outside browser window/iframe): cancel immediately!
      if (shouldCancelDragOnMouseMove(Boolean(sheepDrag || dragging), e)) {
        cancelDrag();
        return;
      }
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      if (sheepDrag) {
        const distPx = Math.hypot(e.clientX - sheepDrag.startClientX, e.clientY - sheepDrag.startClientY);
        if (!sheepDrag.active && distPx > SHEEP_DRAG_THRESHOLD_PX) {
          sheepDrag.active = true;
          canvas.classList.add("dragging");
          if (onHover) onHover(null, 0, 0);
        }
        if (sheepDrag.active && layout) {
          const w = camera.screenToWorld(sx, sy);
          sheepDrag.currX = w.x;
          sheepDrag.currY = w.y;
          sheepDrag.overBarn = LayoutMod.isPointInBarnDropZone(w.x, w.y, getActiveLandmarks().barn);
          const clamped = typeof LayoutMod.clampTopicDropPosition === "function"
            ? LayoutMod.clampTopicDropPosition(w.x, w.y)
            : { x: w.x, y: w.y, scale: LayoutMod.depthScale(w.y) };
          sheepDrag.previewX = clamped.x;
          sheepDrag.previewY = clamped.y;
          sheepDrag.previewScale = clamped.scale;
          bumpHighFps(400);
          renderOnce();
        }
        return;
      }
      if (dragging) {
        const dx = e.clientX - dragStart.x;
        const dy = e.clientY - dragStart.y;
        const dist = Math.hypot(dx, dy);
        if (dist > 4) dragStart.moved = true;
        if (dist > SHEEP_DRAG_THRESHOLD_PX && dragStart.freePastureDragHit && !dragStart.freePastureNotified) {
          dragStart.freePastureNotified = true;
          if (typeof onFreePastureHint === "function") {
            onFreePastureHint("drag", dragStart.freePastureDragHit);
          }
        }
        camera.panImmediate(dragStart.tx + dx, dragStart.ty + dy);
        renderOnce();
        return;
      }
      if (sx < 0 || sy < 0 || sx > viewW || sy > viewH) return;
      const w = camera.screenToWorld(sx, sy);
      const hit = hitTest(w.x, w.y);
      const prevKey = hoveredTarget ? hoveredTarget.kind + ":" + hoveredTarget.id : "";
      const nextKey = hit ? hit.kind + ":" + hit.id : "";
      hoveredTarget = hit;
      canvas.classList.toggle("pointer", Boolean(hit));
      if (prevKey !== nextKey) {
        if (prevKey.startsWith("silo:") || prevKey.startsWith("trough:") || prevKey.startsWith("overlay-pin:")) {
          scheduleOverlayGraceRedraw();
        }
        renderOnce();
      }
      if (onHover && (prevKey !== nextKey || hit)) {
        onHover(hit, sx, sy);
      }
    });

    global.addEventListener("mouseup", (e) => {
      if (isGameActive()) {
        if (typeof gameBridge.handlePointer === "function") {
          const rect = canvas.getBoundingClientRect();
          const w = camera.screenToWorld(e.clientX - rect.left, e.clientY - rect.top);
          gameBridge.handlePointer("up", w.x, w.y, e);
        }
        return;
      }
      if (sheepDrag) {
        const drag = sheepDrag;
        sheepDrag = null;
        canvas.classList.remove("dragging");
        if (drag.active) {
          if (drag.overBarn && typeof onDropTopicToBarn === "function") {
            onDropTopicToBarn(drag.key, drag.title);
          } else if (viewMode === "topic" && typeof onMoveTopicSheep === "function") {
            const placed = typeof LayoutMod.clampTopicDropPosition === "function"
              ? LayoutMod.clampTopicDropPosition(drag.currX, drag.currY)
              : { x: drag.currX, y: drag.currY, scale: LayoutMod.depthScale(drag.currY) };
            const m = sheepMotion.get(drag.key);
            if (m) {
              m.x = placed.x;
              m.y = placed.y;
              m.tx = placed.x;
              m.ty = placed.y;
              m.vx = 0;
              m.vy = 0;
              m.pauseTimer = 1.6;
              m._customPlaced = true;
              m._customX = placed.x;
              m._customY = placed.y;
            }
            entityHops.set(drag.key, { elapsed: 0, duration: 0.34, height: 12 });
            if (effectsEnabled) {
              for (let k = 0; k < 5; k++) {
                const ang = (k / 5) * Math.PI * 2;
                spawnParticle("dust", placed.x + Math.cos(ang) * 14, placed.y + 4, Math.cos(ang) * 20, -10 - Math.random() * 8, 0.55, "rgba(216, 206, 174, 0.55)", 2.2 * placed.scale);
              }
            }
            bumpHighFps(700);
            onMoveTopicSheep(drag.key, placed, drag.title);
          } else {
            entityHops.set(drag.key, { elapsed: 0, duration: 0.32, height: 10 });
          }
          renderOnce();
          return;
        }
        // Released within <=8px threshold: treat as normal click / double-click on the sheep!
        const rect = canvas.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        const w = camera.screenToWorld(sx, sy);
        const hit = hitTest(w.x, w.y);
        if (hit && hit.kind === "overlay-pin") {
          toggleOverlayPinned(hit.id);
          return;
        }
        const now = performance.now();
        const hitKey = hit ? hit.kind + ":" + hit.id : "grass";
        let hitScreenRect = null;
        if (hit) {
          const tl = camera.worldToScreen(hit.x, hit.y);
          const br = camera.worldToScreen(hit.x + hit.w, hit.y + hit.h);
          hitScreenRect = {
            left: Math.min(tl.x, br.x),
            top: Math.min(tl.y, br.y),
            right: Math.max(tl.x, br.x),
            bottom: Math.max(tl.y, br.y),
          };
        }
        const screenInfo = {
          x: sx,
          y: sy,
          clientX: e.clientX,
          clientY: e.clientY,
          anchor: hitScreenRect
            ? { x: (hitScreenRect.left + hitScreenRect.right) * 0.5, y: (hitScreenRect.top + hitScreenRect.bottom) * 0.5 }
            : { x: sx, y: sy },
          anchorBox: hitScreenRect,
        };
        if (hitKey === lastClickId && now - lastClickAt < 340) {
          if (onDoubleClick) onDoubleClick(hit, w, screenInfo);
          lastClickAt = 0;
        } else {
          lastClickAt = now;
          lastClickId = hitKey;
          if (onClick) onClick(hit, w, screenInfo);
        }
        return;
      }
      if (!dragging) return;
      dragging = false;
      canvas.classList.remove("dragging");
      if (!dragStart.moved) {
        const rect = canvas.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        const w = camera.screenToWorld(sx, sy);
        const hit = hitTest(w.x, w.y);
        if (hit && hit.kind === "overlay-pin") {
          toggleOverlayPinned(hit.id);
          return;
        }
        const now = performance.now();
        const hitKey = hit ? hit.kind + ":" + hit.id : "grass";
        let hitScreenRect = null;
        if (hit) {
          const tl = camera.worldToScreen(hit.x, hit.y);
          const br = camera.worldToScreen(hit.x + hit.w, hit.y + hit.h);
          hitScreenRect = {
            left: Math.min(tl.x, br.x),
            top: Math.min(tl.y, br.y),
            right: Math.max(tl.x, br.x),
            bottom: Math.max(tl.y, br.y),
          };
        }
        const screenInfo = {
          x: sx,
          y: sy,
          clientX: e.clientX,
          clientY: e.clientY,
          anchor: hitScreenRect
            ? { x: (hitScreenRect.left + hitScreenRect.right) * 0.5, y: (hitScreenRect.top + hitScreenRect.bottom) * 0.5 }
            : { x: sx, y: sy },
          anchorBox: hitScreenRect,
        };
        if (hitKey === lastClickId && now - lastClickAt < 340) {
          if (onDoubleClick) onDoubleClick(hit, w, screenInfo);
          lastClickAt = 0;
        } else {
          lastClickAt = now;
          lastClickId = hitKey;
          if (onClick) onClick(hit, w, screenInfo);
        }
      }
    });

    canvas.addEventListener("contextmenu", (e) => {
      if (isGameActive()) return;
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const w = camera.screenToWorld(sx, sy);
      const hit = hitTest(w.x, w.y);
      if (hit && hit.kind === "topic" && layout && Array.isArray(layout.sheepNodes)) {
        const sn = layout.sheepNodes.find((n) => n.key === hit.id);
        if (hit.data && hit.data.isFreePasture) {
          if (typeof onFreePastureHint === "function") {
            e.preventDefault();
            onFreePastureHint("contextmenu", hit.data);
          }
          return;
        }
        if (typeof onTopicContextMenu === "function" && hit.data && !hit.data.isTimerOnly && !hit.data.isFreePasture) {
          e.preventDefault();
          onTopicContextMenu(hit, { x: sx, y: sy }, {
            customPlaced: Boolean(sn && sn.customPlaced),
            zenPlaced: Boolean(sn && sn.zenPlaced),
          });
          return;
        }
        if (viewMode === "topic" && typeof onResetTopicSheepPosition === "function" && sn && sn.customPlaced) {
          e.preventDefault();
          entityHops.set(hit.id, { elapsed: 0, duration: 0.32, height: 10 });
          bumpHighFps(700);
          onResetTopicSheepPosition(hit.id, (hit.data && hit.data.title) || hit.id);
        }
      }
    });

    canvas.addEventListener("mouseleave", () => {
      if (isGameActive()) {
        if (typeof gameBridge.handlePointer === "function") {
          gameBridge.handlePointer("leave", 0, 0, null);
        }
        return;
      }
      hoveredTarget = null;
      if (onHover) onHover(null, 0, 0);
      renderOnce();
    });

    // Touch controls for Game Mode (drag to steer, tap to bark/pounce)
    let gameTouchStartAt = 0;
    let gameTouchStartPt = null;
    canvas.addEventListener("touchstart", (e) => {
      if (!isGameActive() || !e.touches || !e.touches.length) return;
      e.preventDefault();
      const t = e.touches[0];
      const rect = canvas.getBoundingClientRect();
      const w = camera.screenToWorld(t.clientX - rect.left, t.clientY - rect.top);
      gameTouchStartAt = performance.now();
      gameTouchStartPt = { x: t.clientX, y: t.clientY, wx: w.x, wy: w.y };
      if (typeof gameBridge.handlePointer === "function") {
        gameBridge.handlePointer("move", w.x, w.y, e);
      }
    }, { passive: false });
    canvas.addEventListener("touchmove", (e) => {
      if (!isGameActive() || !e.touches || !e.touches.length) return;
      e.preventDefault();
      const t = e.touches[0];
      const rect = canvas.getBoundingClientRect();
      const w = camera.screenToWorld(t.clientX - rect.left, t.clientY - rect.top);
      if (typeof gameBridge.handlePointer === "function") {
        gameBridge.handlePointer("move", w.x, w.y, e);
      }
    }, { passive: false });
    canvas.addEventListener("touchend", (e) => {
      if (!isGameActive()) return;
      e.preventDefault();
      const elapsedTap = performance.now() - gameTouchStartAt;
      const t = (e.changedTouches && e.changedTouches[0]) || null;
      if (t && gameTouchStartPt && elapsedTap < 280 && Math.hypot(t.clientX - gameTouchStartPt.x, t.clientY - gameTouchStartPt.y) < 18) {
        if (typeof gameBridge.handlePointer === "function") {
          gameBridge.handlePointer("down", gameTouchStartPt.wx, gameTouchStartPt.wy, e);
        }
      } else if (typeof gameBridge.handlePointer === "function") {
        gameBridge.handlePointer("leave", 0, 0, e);
      }
      gameTouchStartPt = null;
    }, { passive: false });

    canvas.addEventListener("dragstart", (e) => {
      e.preventDefault();
      cancelDrag();
    });
    canvas.addEventListener("contextmenu", () => {
      cancelDrag();
    });
    global.addEventListener("blur", () => {
      cancelDrag();
    });
    global.addEventListener("pointercancel", () => {
      cancelDrag();
    });
    global.addEventListener("touchcancel", () => {
      cancelDrag();
    });

    canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      if (isGameActive()) return;
      const rect = canvas.getBoundingClientRect();
      const factor = e.deltaY < 0 ? 1.13 : 0.88;
      zoomBy(factor, e.clientX - rect.left, e.clientY - rect.top);
    }, { passive: false });

    if (minimapWrap) {
      let miniDragging = false;
      const resetMiniDrag = () => {
        if (!miniDragging) return;
        miniDragging = false;
        minimapWrap.classList.remove("dragging");
      };
      const navigateMinimap = (e, immediate) => {
        if (!layout) return;
        const rect = minimapWrap.getBoundingClientRect();
        const pt = CameraMod.minimapPointToWorld({
          x: e.clientX - rect.left,
          y: e.clientY - rect.top,
          width: rect.width,
          height: rect.height,
          worldW: layout.width,
          worldH: layout.height,
        });
        if (immediate) {
          const s = camera.state.scale;
          camera.panImmediate(viewW * 0.5 - pt.x * s, viewH * 0.5 - pt.y * s);
          renderOnce();
        } else {
          camera.focusWorldPoint(pt.x, pt.y);
          bumpHighFps(700);
        }
      };

      minimapWrap.addEventListener("mousedown", (e) => {
        if (e.button !== 0 || !layout) return;
        e.stopPropagation();
        miniDragging = true;
        minimapWrap.classList.add("dragging");
        navigateMinimap(e, false);
      });

      global.addEventListener("mousemove", (e) => {
        if (!miniDragging) return;
        if (shouldCancelDragOnMouseMove(miniDragging, e)) {
          resetMiniDrag();
          return;
        }
        navigateMinimap(e, true);
      });

      global.addEventListener("mouseup", resetMiniDrag);
      global.addEventListener("blur", resetMiniDrag);
      global.addEventListener("pointercancel", resetMiniDrag);
      document.addEventListener("visibilitychange", () => {
        if (document.hidden) resetMiniDrag();
      });
    }

    // Zero-latency input guardrail: pause animation loop while any input/textarea is focused or within 450ms of typing
    document.addEventListener("focusin", (e) => {
      if (isTextInputElement(e.target)) {
        pauseForInput();
      }
    }, true);

    document.addEventListener("focusout", (e) => {
      if (isTextInputElement(e.target)) {
        scheduleInputResume();
      }
    }, true);

    const onTypingActivity = (e) => {
      if (isTextInputElement(e.target) || isTextInputElement(document.activeElement)) {
        typingCooldownUntil = performance.now() + INPUT_COOLDOWN_MS;
        pauseForInput();
        scheduleInputResume();
      }
    };
    document.addEventListener("keydown", onTypingActivity, true);
    document.addEventListener("input", onTypingActivity, true);
    document.addEventListener("compositionstart", onTypingActivity, true);
    document.addEventListener("compositionupdate", onTypingActivity, true);
    document.addEventListener("compositionend", onTypingActivity, true);

    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        cancelDrag();
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
      } else {
        // Always paint 1 fresh declarative frame on tab return (renderOnce keeps RAF paused if an input is focused!)
        renderOnce();
      }
    });

    resize();
    global.addEventListener("resize", resize);

    function exportPostcardDataUrl(dateObj) {
      if (typeof document === "undefined" || canvas.width <= 0 || canvas.height <= 0) return "";
      drawFrame();
      const off = document.createElement("canvas");
      off.width = canvas.width;
      off.height = canvas.height;
      const octx = off.getContext("2d");
      octx.drawImage(canvas, 0, 0);

      // Subtle, tasteful bottom-right storybook stamp: "Collie Pasture · YYYY-MM-DD"
      const dt = dateObj instanceof Date ? dateObj : new Date();
      const brandLabel = (getSkinScene()?.labels?.postcardBrand) || "";
      const dateStr = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
      const stamp = brandLabel && brandLabel !== "Collie Pasture"
        ? `${brandLabel} · ${dateStr}`
        : `Collie Pasture · ${dateStr}`;
      const isNight = weather.getState().nightAlpha > 0.5;
      const fontPx = Math.max(14, Math.round(13 * dpr));
      octx.save();
      octx.font = `600 ${fontPx}px ${FONT_SANS}`;
      const tw = octx.measureText(stamp).width;
      const padX = Math.round(12 * dpr);
      const padY = Math.round(6 * dpr);
      const bw = tw + padX * 2;
      const bh = fontPx + padY * 2;
      const margin = Math.round(18 * dpr);
      const bx = off.width - bw - margin;
      const by = off.height - bh - margin;
      octx.fillStyle = isNight ? "rgba(18, 25, 34, 0.62)" : "rgba(252, 249, 242, 0.68)";
      octx.strokeStyle = isNight ? "rgba(180, 198, 218, 0.24)" : "rgba(118, 94, 66, 0.24)";
      octx.lineWidth = Math.max(1, dpr);
      roundRect(octx, bx, by, bw, bh, Math.round(9 * dpr));
      octx.fill();
      octx.stroke();
      octx.fillStyle = isNight ? "rgba(238, 242, 239, 0.88)" : "rgba(54, 41, 28, 0.84)";
      octx.textAlign = "center";
      octx.textBaseline = "middle";
      octx.fillText(stamp, bx + bw / 2, by + bh / 2 + 0.5);
      octx.restore();
      return off.toDataURL("image/png");
    }

    function setGameBridge(nextBridge) {
      gameBridge = nextBridge || null;
      if (isGameActive()) {
        cancelDrag();
        hoveredTarget = null;
        canvas.classList.remove("pointer", "dragging");
        canvas.classList.add("game-mode");
        bumpHighFps(600);
        schedule();
      } else {
        canvas.classList.remove("game-mode");
      }
      renderOnce();
    }

    function getCameraSnapshot() {
      return {
        scale: camera.state.scale,
        tx: camera.state.tx,
        ty: camera.state.ty,
        targetScale: camera.state.targetScale,
        targetTx: camera.state.targetTx,
        targetTy: camera.state.targetTy,
      };
    }

    function restoreCameraSnapshot(snap) {
      if (!snap || typeof snap !== "object") return false;
      if (Number.isFinite(snap.scale)) camera.state.scale = snap.scale;
      if (Number.isFinite(snap.tx)) camera.state.tx = snap.tx;
      if (Number.isFinite(snap.ty)) camera.state.ty = snap.ty;
      if (Number.isFinite(snap.targetScale)) camera.state.targetScale = snap.targetScale;
      if (Number.isFinite(snap.targetTx)) camera.state.targetTx = snap.targetTx;
      if (Number.isFinite(snap.targetTy)) camera.state.targetTy = snap.targetTy;
      if (typeof camera.clampState === "function") camera.clampState();
      invalidateBackdropCache();
      renderOnce();
      return true;
    }

    return {
      camera,
      weather,
      setGameBridge,
      isGameActive,
      getCameraSnapshot,
      restoreCameraSnapshot,
      setAppearance,
      setSkin,
      getSkin: () => skinId,
      setEffectsEnabled,
      setMinimapEnabled,
      isMinimapEnabled: () => minimapEnabled,
      setDefaultZoomMode,
      getDefaultZoomMode: () => (typeof camera.getDefaultZoomMode === "function" ? camera.getDefaultZoomMode() : "comfort"),
      setReducedMotion,
      isReducedMotion: () => reducedMotion,
      isWindAnimActive,
      setLabelsHidden,
      setPinnedCharacters,
      isCharacterPinned: (k) => isTopicCharPinned(k),
      getSheepWorldPosition,
      stepSimulationForTest: (dt) => updateSimulation(Math.min(0.1, Math.max(0.001, Number(dt) || 0.016))),
      getPinnedOverlays: () => ({ ...pinnedOverlays }),
      setOverlayPinned,
      toggleOverlayPinned,
      isEffectsEnabled: () => effectsEnabled,
      setWeatherPreset,
      cycleWeatherPreset,
      setEnvironmentData,
      setAutoEnvironment,
      setWeatherPreview,
      setWindOverride,
      getWeatherState,
      setData,
      setFilter,
      getFilterState: () => ({ filterState, searchQuery }),
      hasActiveFilter: () => Boolean(filterState || searchQuery),
      cancelDrag,
      isDragging: () => Boolean((sheepDrag && sheepDrag.active) || dragging),
      setSelected,
      fitWorld,
      resetCamera: fitWorld,
      fitPanorama,
      focusWorldRect,
      zoomBy,
      triggerWhistle,
      petEntity,
      celebrateTopicCompletion,
      setNotifyOnlyOnTaskFinish,
      notifyTopicMessage,
      focusCollieOnTopic,
      highlightEntity,
      getHighlightState,
      focusZenCenter,
      flyToTopic,
      exportPostcardDataUrl,
      renderOnce,
      getScale: () => camera.state.scale,
      getRenderedPillRects: () => lastRenderedPillRects.map((r) => ({ ...r })),
      getEntityScreenPoint: (kind, id) => {
        if (kind === "collie") return camera.worldToScreen(collie.x, collie.y - 30);
        if (kind === "topic" && id) {
          const m = sheepMotion.get(id);
          if (m) return camera.worldToScreen(m.x, m.y - 30);
        }
        if (kind === "peer" && id) {
          const pm = peerMotion.get(id) || (layout?.peerNodes || []).find((p) => p.id === id);
          if (pm) return camera.worldToScreen(pm.x, pm.y - 30);
        }
        if (kind === "mailbox" && layout?.mailbox) {
          const mb = getActiveLandmarks().mailbox;
          return camera.worldToScreen(mb.footX, mb.footY - 50);
        }
        return { x: viewW * 0.5, y: viewH * 0.45 };
      },
      getEntityScreenRect: (kind, id) => {
        const it = hitItems.find((h) => h.kind === kind && (!id || h.id === id));
        if (!it) return null;
        const tl = camera.worldToScreen(it.x, it.y);
        const br = camera.worldToScreen(it.x + it.w, it.y + it.h);
        return {
          left: Math.min(tl.x, br.x),
          top: Math.min(tl.y, br.y),
          right: Math.max(tl.x, br.x),
          bottom: Math.max(tl.y, br.y),
        };
      },
      getLiveSheepSnapshot: () => (
        layout && Array.isArray(layout.sheepNodes)
          ? layout.sheepNodes.map((sn) => {
              const m = sheepMotion.get(sn.key) || sn;
              return {
                key: sn.key,
                title: sn.title,
                x: m.x,
                y: m.y,
                dir: m.dir || sn.dir || "SE",
                behavior: m.behavior || "graze",
                phase: Number.isFinite(m.phase) ? m.phase : sn.phase,
                scale: LayoutMod.depthScale(m.y),
                state: sn.state,
              };
            })
          : []
      ),
      getCreatureStates: () => ({
        collie: { x: collie.x, y: collie.y, dir: collie.dir, moving: collie.moving, gaitPhase: collie.gaitPhase, mode: collieMode },
        sheep: Array.from(sheepMotion.entries()).map(([k, v]) => {
          const rs = lastRenderedSheepStates.get(k);
          return {
            key: k,
            x: v.x,
            y: v.y,
            dir: v.dir,
            behavior: v.behavior,
            gaitPhase: v.gaitPhase,
            walkBlend: v.walkBlend || 0,
            opacity: rs ? rs.opacity : 1,
            opacityCss: rs ? rs.opacityCss : "1",
            matched: rs ? rs.matched : true,
            isBeingDragged: rs ? rs.isBeingDragged : false,
          };
        }),
      }),
      getSheepOpacityStates: () => Array.from(lastRenderedSheepStates.values()).map((s) => ({ ...s })),
      getContextAlpha: () => ctx.globalAlpha,
      getPerfStats: () => ({
        dpr,
        maxDpr: MAX_DPR,
        skin: skinId,
        canvasW: canvas.width,
        canvasH: canvas.height,
        effectsEnabled,
        reducedMotion,
        windAnimActive: isWindAnimActive(),
        windKmh: weather.getState().windKmh,
        windTier: weather.getState().windTier,
        windmillSpeedMul: weather.getState().windmillSpeedMul,
        windmillAngle: Number(windmillAngle.toFixed(4)),
        windmillVelocity: Number(lastWindVelocity.toFixed(4)),
        grassAmp: weather.getState().grassAmp,
        grassLean: weather.getState().grassLean,
        grassFreq: weather.getState().grassFreq,
        treeAmp: weather.getState().treeAmp,
        treeLean: weather.getState().treeLean,
        treeFreq: weather.getState().treeFreq,
        treeSampleAngleDeg: lastTreeSampleAngleDeg,
        visibleTreeBoughCount: lastVisibleTreeBoughCount,
        cloudDriftClock: Number(cloudDriftClock.toFixed(3)),
        firstCloudX: lastFirstCloudX,
        visibleCloudCount: lastVisibleCloudCount,
        skyFgCacheReady,
        activeLeafCount: particles.filter((p) => p.active && p.kind === "leaf").length,
        backdropCacheBuilds,
        backdropCacheHits,
        backdropCacheInvalidations,
        plaqueCacheHits,
        plaqueCacheBuilds,
        pillCacheHits,
        pillCacheBuilds,
        minimapDrawCount,
        minimapSkipCount,
        lastUpdateMs: Number(lastUpdateMs.toFixed(3)),
        lastRenderMs: Number(lastRenderMs.toFixed(3)),
        updateMs: summarizeTiming(timingUpdate),
        renderMs: summarizeTiming(timingRender),
        frameJsMs: summarizeTiming(timingTotal),
        nightAlpha: Number(weather.getState().nightAlpha.toFixed(3)),
        whistleRallyActive: Boolean(whistleRally && whistleRally.active),
        activeBubbleCount: entityBubbles.size,
        activeHeartCount: particles.filter((p) => p.active && p.kind === "heart").length,
        activeStarCount: particles.filter((p) => p.active && p.kind === "star").length,
        ecoParticleCount: CreaturesMod ? CreaturesMod.countEcoParticles(particles) : 0,
        inputPaused: isInputPaused(),
        rafActive: Boolean(rafId),
        tier: currentTier,
      }),
    };
  }

  function clampBubbleX(centerX, bubbleW, visMinX, visMaxX, margin) {
    const pad = Number.isFinite(margin) ? margin : 12;
    const minBx = visMinX + pad;
    const maxBx = visMaxX - bubbleW - pad;
    if (maxBx < minBx) return minBx;
    return clamp(centerX - bubbleW / 2, minBx, maxBx);
  }

  const api = Object.freeze({
    VALID_FILTER_STATES,
    normalizeFilterState,
    normalizeSearchQuery,
    matchesTopicFilter: matchesTopicFilterSpec,
    reconcileSpotlightFilter,
    computeSheepRenderAlpha,
    shouldCancelDragOnMouseMove,
    clampBubbleX,
    computeTopicCornerBadges,
    createRenderer,
  });

  global.ColliePastureRenderer = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);

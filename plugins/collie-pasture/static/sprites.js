/* Hand-drawn 2.5D Meadow Asset Loader + Pluggable 6-Coat COAT_SPRITES Table & Neck Scarf Anchors. */
(function (global) {
  "use strict";

  const BACKDROP_PATHS = {
    day: "./assets/backdrop-day.webp",
    night: "./assets/backdrop-night.webp",
  };

  const CORE_SPRITE_PATHS = {
    "sheep-sheet": "./assets/sprites/sheep-sheet.webp",
    "collie-sheet": "./assets/sprites/collie-sheet.webp",
    "husky-sheet": "./assets/sprites/husky-sheet.webp",
    "collie-stand": "./assets/sprites/collie-stand.png",
    "collie-run": "./assets/sprites/collie-run.png",
    "collie-sleep": "./assets/sprites/collie-sleep.webp",
    "sheep-graze": "./assets/sprites/sheep-graze.webp",
    "sheep-walk": "./assets/sprites/sheep-walk.png",
    "sheep-lie": "./assets/sprites/sheep-lie.webp",
    "sheep-rest": "./assets/sprites/sheep-rest.webp",
    "mailbox-down": "./assets/sprites/mailbox-down.webp",
    "mailbox-up": "./assets/sprites/mailbox-up.webp",
    "signpost": "./assets/sprites/signpost.png",
    "windmill-blades": "./assets/sprites/windmill-blades.webp",
  };

  const FALLBACK_SPRITE_PATHS = {
    "sheep-sheet": "./assets/sprites/sheep-sheet.png",
    "collie-sheet": "./assets/sprites/collie-sheet.png",
    "husky-sheet": "./assets/sprites/husky-sheet.png",
    "collie-sleep": "./assets/sprites/collie-sleep.png",
    "sheep-graze": "./assets/sprites/sheep-graze.png",
    "sheep-lie": "./assets/sprites/sheep-lie.png",
    "sheep-rest": "./assets/sprites/sheep-rest.png",
    "mailbox-down": "./assets/sprites/mailbox-down.png",
    "mailbox-up": "./assets/sprites/mailbox-up.png",
    "windmill-blades": "./assets/sprites/windmill-blades.png",
  };

  const FIRST_PAINT_SPRITES = [
    "sheep-sheet",
    "sheep-graze",
    "sheep-lie",
    "sheep-rest",
    "mailbox-down",
    "mailbox-up",
    "windmill-blades",
  ];

  /**
   * 6-coat Router pet skin table mapped directly from localStorage['collie.coat'].
   * - border-collie (classic/default) uses hand-painted 2x4 collie-sheet.png directly.
   * - husky uses hand-painted 2x4 husky-sheet.png directly.
   * - Other 4 coats are baked ONCE into offscreen canvases from these 2 hand-painted sheets
   *   (zero per-frame ctx.filter, strict 60fps!).
   */
  const COAT_SPRITES = {
    "border-collie": {
      id: "border-collie",
      label: "边牧",
      sheetKey: "collie-sheet",
      collar: "#3f8d63",
      collarAccent: "#f5e9c8",
      filter: "none",
      ready: true,
      sprites: {
        stand: "./assets/sprites/collie-stand.png",
        run: "./assets/sprites/collie-run.png",
        sleep: "./assets/sprites/collie-sleep.png",
      },
    },
    shiba: {
      id: "shiba",
      label: "柴犬",
      sheetKey: "husky-sheet",
      collar: "#c24f32",
      collarAccent: "#fae3b8",
      filter: "sepia(0.72) saturate(2.15) hue-rotate(-18deg) brightness(1.08) contrast(1.04)",
      ready: true,
      sprites: {
        stand: "./assets/sprites/collie-stand.png",
        run: "./assets/sprites/collie-run.png",
        sleep: "./assets/sprites/collie-sleep.png",
      },
    },
    husky: {
      id: "husky",
      label: "哈士奇",
      sheetKey: "husky-sheet",
      collar: "#3a78bd",
      collarAccent: "#e4f0fb",
      filter: "none",
      ready: true,
      sprites: {
        stand: "./assets/sprites/husky-sheet.png",
        run: "./assets/sprites/husky-sheet.png",
        sleep: "./assets/sprites/collie-sleep.png",
      },
    },
    "russian-blue": {
      id: "russian-blue",
      label: "蓝猫",
      sheetKey: "husky-sheet",
      collar: "#357e77",
      collarAccent: "#d9f0ec",
      filter: "saturate(0.85) hue-rotate(178deg) brightness(1.04) contrast(1.05)",
      ready: true,
      sprites: {
        stand: "./assets/sprites/collie-stand.png",
        run: "./assets/sprites/collie-run.png",
        sleep: "./assets/sprites/collie-sleep.png",
      },
    },
    ragdoll: {
      id: "ragdoll",
      label: "布偶",
      sheetKey: "collie-sheet",
      collar: "#6d6399",
      collarAccent: "#efeaf8",
      filter: "sepia(0.28) brightness(1.24) contrast(0.88) saturate(0.95)",
      ready: true,
      sprites: {
        stand: "./assets/sprites/collie-stand.png",
        run: "./assets/sprites/collie-run.png",
        sleep: "./assets/sprites/collie-sleep.png",
      },
    },
    "black-cat": {
      id: "black-cat",
      label: "黑猫",
      sheetKey: "collie-sheet",
      collar: "#d49a34",
      collarAccent: "#fff0c4",
      filter: "brightness(0.84) contrast(1.26) saturate(0.82)",
      ready: true,
      sprites: {
        stand: "./assets/sprites/collie-stand.png",
        run: "./assets/sprites/collie-run.png",
        sleep: "./assets/sprites/collie-sleep.png",
      },
    },
  };

  const ENGINE_SCARVES = {
    claude: { fill: "#c96a4b", shade: "#9c482e", hi: "#e69478" },
    codex: { fill: "#368a63", shade: "#226144", hi: "#62b58e" },
    agy: { fill: "#3a78c2", shade: "#25548f", hi: "#6fa6e6" },
    cursor: { fill: "#5a69bd", shade: "#3d488f", hi: "#8795e0" },
    traex: { fill: "#7a6191", shade: "#56406b", hi: "#a38ab8" },
    other: { fill: "#69737a", shade: "#495157", hi: "#919ba3" },
  };

  /**
   * Normalized sprite geometry & attachment anchors (facing right).
   * - anchorX, anchorY: ground foot point (or exact center 0.5, 0.5 for windmill-blades)
   * - baseHeight: world-space pixel height at perspective scale 1.0 (in 1920x1080 world)
   * - neck: normalized { x, y, rx, ry, rot } for engine bandana / pet collar
   */
  const SPRITE_META = {
    "sheep-graze": { anchorX: 0.48, anchorY: 0.92, baseHeight: 92, neck: { x: 0.72, y: 0.56, w: 0.14, h: 0.11, rot: 0.42 } },
    "sheep-walk": { anchorX: 0.48, anchorY: 0.92, baseHeight: 98, neck: { x: 0.75, y: 0.39, w: 0.14, h: 0.10, rot: 0.28 } },
    "sheep-rest": { anchorX: 0.48, anchorY: 0.88, baseHeight: 74, neck: { x: 0.74, y: 0.52, w: 0.14, h: 0.12, rot: 0.30 } },
    "collie-stand": { anchorX: 0.50, anchorY: 0.92, baseHeight: 118, neck: { x: 0.71, y: 0.43, w: 0.15, h: 0.08, rot: 0.36 } },
    "collie-run": { anchorX: 0.50, anchorY: 0.90, baseHeight: 102, neck: { x: 0.72, y: 0.46, w: 0.13, h: 0.09, rot: 0.34 } },
    "collie-sleep": { anchorX: 0.50, anchorY: 0.88, baseHeight: 72, neck: { x: 0.66, y: 0.48, w: 0.14, h: 0.09, rot: 0.22 } },
    "mailbox-down": { anchorX: 0.52, anchorY: 0.96, baseHeight: 122 },
    "mailbox-up": { anchorX: 0.52, anchorY: 0.96, baseHeight: 138 },
    "signpost": { anchorX: 0.45, anchorY: 0.95, baseHeight: 112 },
    "windmill-blades": { anchorX: 0.50, anchorY: 0.50, baseHeight: 236 },
  };

  const UI_PALETTES = {
    light: {
      plaqueBg: "rgba(250, 244, 232, 0.90)",
      plaqueBorder: "rgba(118, 86, 52, 0.72)",
      plaqueText: "#362719",
      plaqueSub: "#69533c",
      pillBg: "rgba(252, 248, 240, 0.88)",
      pillBorder: "rgba(116, 92, 62, 0.36)",
      pillText: "#2a241d",
      shadow: "rgba(32, 46, 26, 0.28)",
      ok: "#2a8c57",
      warn: "#cf8324",
      danger: "#c94c42",
      sched: "#3f7196",
      amber: "#d97b24",
      amberGlow: "rgba(232, 146, 46, 0.38)",
      selectRing: "#37a368",
      waterOk: "rgba(86, 186, 182, 0.32)",
      waterWarn: "rgba(232, 162, 58, 0.45)",
      waterDanger: "rgba(216, 86, 74, 0.50)",
    },
    dark: {
      plaqueBg: "rgba(32, 29, 25, 0.88)",
      plaqueBorder: "rgba(156, 126, 88, 0.65)",
      plaqueText: "#f2eadc",
      plaqueSub: "#b9ab97",
      pillBg: "rgba(22, 28, 34, 0.84)",
      pillBorder: "rgba(156, 174, 188, 0.28)",
      pillText: "#eef2ef",
      shadow: "rgba(6, 12, 16, 0.48)",
      ok: "#4fc084",
      warn: "#e3a14b",
      danger: "#e06d64",
      sched: "#75a9cf",
      amber: "#eba04b",
      amberGlow: "rgba(240, 166, 72, 0.44)",
      selectRing: "#5bd091",
      waterOk: "rgba(90, 200, 196, 0.34)",
      waterWarn: "rgba(238, 168, 66, 0.48)",
      waterDanger: "rgba(228, 98, 88, 0.54)",
    },
  };

  function getCoatConfig(coatKey) {
    if (!coatKey || coatKey === "classic") return COAT_SPRITES["border-collie"];
    return COAT_SPRITES[coatKey] || COAT_SPRITES["border-collie"];
  }

  function createAssetBank(onUpdate) {
    const images = new Map();
    const bitmaps = new Map(); // pre-decoded ImageBitmap cache for zero-jank GPU upload
    const bakedCache = new Map(); // key -> offscreen <canvas> (one-time bake, zero per-frame ctx.filter!)
    let loadedCount = 0;
    let totalCount = 0;

    function resolvePath(key) {
      if (key === "backdrop-day") return BACKDROP_PATHS.day;
      if (key === "backdrop-night") return BACKDROP_PATHS.night;
      return CORE_SPRITE_PATHS[key] || null;
    }

    function loadOne(key, srcOverride) {
      if (images.has(key) || typeof Image === "undefined") return;
      const src = srcOverride || resolvePath(key);
      if (!src) return;
      totalCount++;
      const img = new Image();
      img.decoding = "async";
      let triedFallback = false;
      img.onload = () => {
        loadedCount++;
        for (const bk of Array.from(bakedCache.keys())) {
          if (bk.startsWith(key + "|")) bakedCache.delete(bk);
        }
        // Off-main-thread GPU texture pre-decoding via createImageBitmap when available
        if (typeof global.createImageBitmap === "function") {
          global.createImageBitmap(img).then((bmp) => {
            const old = bitmaps.get(key);
            if (old && typeof old.close === "function") {
              try { old.close(); } catch (_) {}
            }
            bitmaps.set(key, bmp);
            if (typeof onUpdate === "function") onUpdate(key, bmp);
          }).catch(() => {
            if (typeof onUpdate === "function") onUpdate(key, img);
          });
        } else if (typeof onUpdate === "function") {
          onUpdate(key, img);
        }
      };
      img.onerror = () => {
        if (!triedFallback && FALLBACK_SPRITE_PATHS[key] && img.src !== FALLBACK_SPRITE_PATHS[key]) {
          triedFallback = true;
          img.src = FALLBACK_SPRITE_PATHS[key];
          return;
        }
        loadedCount++;
        if (typeof onUpdate === "function") onUpdate(key, null);
      };
      img.src = src;
      images.set(key, img);
    }

    if (typeof Image !== "undefined") {
      // Load ONLY active theme backdrop + active coat sheet + active sprites for minimal first-paint bytes!
      const look = global.ColliePastureAppearance ? global.ColliePastureAppearance.getState() : null;
      const initDark = look ? look.effectiveTheme === "dark" : false;
      const initCoatCfg = getCoatConfig(look ? look.coat : "border-collie");
      const primaryBackdrop = initDark ? "backdrop-night" : "backdrop-day";
      const secondaryBackdrop = initDark ? "backdrop-day" : "backdrop-night";
      const primarySheet = initCoatCfg.sheetKey || "collie-sheet";

      loadOne(primaryBackdrop);
      loadOne(primarySheet);
      for (const key of FIRST_PAINT_SPRITES) {
        loadOne(key);
      }

      // Staggered idle warm-up: preload secondary backdrop/sleep & pre-bake night sheet variants off the animation hot frame
      const runWarmup = (delayMs, fn) => {
        setTimeout(() => {
          if (typeof document !== "undefined" && document.hidden) return;
          if (typeof global.requestIdleCallback === "function") {
            global.requestIdleCallback(() => { if (!document.hidden) fn(); }, { timeout: 1000 });
          } else {
            fn();
          }
        }, delayMs);
      };
      runWarmup(250, () => {
        loadOne(secondaryBackdrop);
        loadOne("collie-sleep");
        if (getImage("sheep-sheet")) getBakedImage("sheep-sheet", "none", true);
      });
      runWarmup(450, () => {
        if (getImage(primarySheet)) getBakedImage(primarySheet, initCoatCfg.filter, true);
        if (getImage("sheep-rest")) getBakedImage("sheep-rest", "none", true);
      });
    }

    function getImage(key) {
      const bmp = bitmaps.get(key);
      if (bmp && bmp.width > 0) return bmp;
      const img = images.get(key);
      if (img) {
        if (img.complete && img.naturalWidth > 0) return img;
        return null;
      }
      // Lazy on-demand load for deferred/conditional sprites (e.g. husky-sheet, collie-sleep, inactive backdrop)
      if (resolvePath(key)) loadOne(key);
      return null;
    }

    /**
     * Return a ready-to-draw image/bitmap or ONE-TIME offscreen-baked canvas (coat tint + optional night dimming).
     * Guarantees pure GPU drawImage() per frame with zero per-frame ctx.filter cost!
     */
    function getBakedImage(key, filterStr, isNight) {
      const img = getImage(key);
      if (!img) return null;
      const nightFilter = isNight ? "brightness(0.84) saturate(0.90)" : "";
      const f1 = filterStr && filterStr !== "none" ? filterStr : "";
      const combined = [f1, nightFilter].filter(Boolean).join(" ");
      if (!combined || typeof document === "undefined") return img;

      const cacheKey = `${key}|${combined}`;
      if (bakedCache.has(cacheKey)) return bakedCache.get(cacheKey);

      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      if (!w || !h) return img;

      const off = document.createElement("canvas");
      off.width = w;
      off.height = h;
      const octx = off.getContext("2d");
      octx.filter = combined;
      octx.drawImage(img, 0, 0);
      bakedCache.set(cacheKey, off);
      return off;
    }

    function getPetSheet(coatKey, isNight) {
      const cfg = getCoatConfig(coatKey);
      const sheetKey = cfg.sheetKey || "collie-sheet";
      const sheet = getBakedImage(sheetKey, cfg.filter, isNight);
      return { sheet, coat: cfg, sheetKey };
    }

    function getPetSprite(coatKey, pose) {
      const cfg = getCoatConfig(coatKey);
      const normPose = pose === "run" || pose === "sleep" ? pose : "stand";
      const metaKey = `collie-${normPose}`;
      return {
        img: getImage(metaKey),
        meta: SPRITE_META[metaKey],
        coat: cfg,
        filter: cfg.filter || "none",
        isFallback: cfg.id !== "border-collie" && cfg.id !== "husky",
      };
    }

    return {
      getImage,
      getBakedImage,
      getPetSheet,
      getPetSprite,
      getPalette: (theme) => UI_PALETTES[theme === "dark" ? "dark" : "light"],
      getProgress: () => ({ loaded: loadedCount, total: totalCount, ready: loadedCount >= totalCount }),
      meta: SPRITE_META,
      scarves: ENGINE_SCARVES,
    };
  }

  const api = Object.freeze({
    BACKDROP_PATHS,
    CORE_SPRITE_PATHS,
    COAT_SPRITES,
    ENGINE_SCARVES,
    SPRITE_META,
    UI_PALETTES,
    getCoatConfig,
    createAssetBank,
  });

  global.ColliePastureSprites = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);

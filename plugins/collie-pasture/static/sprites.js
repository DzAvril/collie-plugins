/* Hand-drawn 2.5D Meadow Asset Loader + Pluggable 6-Coat COAT_SPRITES Table & Neck Scarf Anchors. */
(function (global) {
  "use strict";

  const BACKDROP_PATHS = {
    day: "./assets/backdrop-day.webp",
    night: "./assets/backdrop-night.webp",
    fgMaskDay: "./assets/backdrop-fg-mask-day.webp",
    fgMaskNight: "./assets/backdrop-fg-mask-night.webp",
  };

  const CORE_SPRITE_PATHS = {
    "sheep-sheet": "./assets/sprites/sheep-sheet.webp",
    "collie-sheet": "./assets/sprites/collie-sheet.webp",
    "husky-sheet": "./assets/sprites/husky-sheet.webp",
    "collie-sleep": "./assets/sprites/collie-sleep.webp",
    "sheep-graze": "./assets/sprites/sheep-graze.webp",
    "sheep-lie": "./assets/sprites/sheep-lie.webp",
    "sheep-rest": "./assets/sprites/sheep-rest.webp",
    "mailbox-down": "./assets/sprites/mailbox-down.webp",
    "mailbox-up": "./assets/sprites/mailbox-up.webp",
    "windmill-blades": "./assets/sprites/windmill-blades.webp",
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
   * - border-collie (classic/default) uses hand-painted 2x4 collie-sheet.webp directly.
   * - husky uses hand-painted 2x4 husky-sheet.webp directly.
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
        sheet: "./assets/sprites/collie-sheet.webp",
        sleep: "./assets/sprites/collie-sleep.webp",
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
        sheet: "./assets/sprites/husky-sheet.webp",
        sleep: "./assets/sprites/collie-sleep.webp",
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
        sheet: "./assets/sprites/husky-sheet.webp",
        sleep: "./assets/sprites/collie-sleep.webp",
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
        sheet: "./assets/sprites/husky-sheet.webp",
        sleep: "./assets/sprites/collie-sleep.webp",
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
        sheet: "./assets/sprites/collie-sheet.webp",
        sleep: "./assets/sprites/collie-sleep.webp",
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
        sheet: "./assets/sprites/collie-sheet.webp",
        sleep: "./assets/sprites/collie-sleep.webp",
      },
    },
  };

  const ENGINE_SCARVES = {
    claude: { fill: "#c96a4b", shade: "#9c482e", hi: "#e69478" },
    codex: { fill: "#368a63", shade: "#226144", hi: "#62b58e" },
    agy: { fill: "#3a78c2", shade: "#25548f", hi: "#6fa6e6" },
    cursor: { fill: "#5a69bd", shade: "#3d488f", hi: "#8795e0" },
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
      pendingBadgeBg: "#e37e22",
      unreadBadgeBg: "#e5484d",
      badgeStroke: "#ffffff",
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
      pendingBadgeBg: "#ef9433",
      unreadBadgeBg: "#e5484d",
      badgeStroke: "#ffffff",
      selectRing: "#5bd091",
      waterOk: "rgba(90, 200, 196, 0.34)",
      waterWarn: "rgba(238, 168, 66, 0.48)",
      waterDanger: "rgba(228, 98, 88, 0.54)",
    },
  };

  const SHANSHUI_UI_PALETTES = Object.freeze({
    light: {
      plaqueBg: "rgba(248, 243, 232, 0.93)",
      plaqueBorder: "rgba(72, 66, 54, 0.50)",
      plaqueText: "#23211c",
      plaqueSub: "#5d564b",
      pillBg: "rgba(249, 244, 234, 0.92)",
      pillBorder: "rgba(72, 66, 54, 0.36)",
      pillText: "#211f1a",
      shadow: "rgba(26, 32, 28, 0.24)",
      ok: "#2a6e54",
      warn: "#b87624",
      danger: "#b33a2c",
      sched: "#39617a",
      amber: "#b8432a",
      amberGlow: "rgba(196, 86, 56, 0.36)",
      pendingBadgeBg: "#c95b24",
      unreadBadgeBg: "#e5484d",
      badgeStroke: "#faf5ea",
      selectRing: "#2d7a5e",
      waterOk: "rgba(86, 152, 146, 0.30)",
      waterWarn: "rgba(208, 148, 56, 0.42)",
      waterDanger: "rgba(192, 74, 62, 0.46)",
    },
    dark: {
      plaqueBg: "rgba(19, 27, 34, 0.90)",
      plaqueBorder: "rgba(154, 174, 180, 0.44)",
      plaqueText: "#efe9dc",
      plaqueSub: "#aeb8b4",
      pillBg: "rgba(19, 28, 35, 0.89)",
      pillBorder: "rgba(154, 174, 180, 0.34)",
      pillText: "#f0ebdf",
      shadow: "rgba(6, 11, 16, 0.44)",
      ok: "#5ab38a",
      warn: "#dfb060",
      danger: "#dc7066",
      sched: "#7aa8c4",
      amber: "#e08454",
      amberGlow: "rgba(226, 138, 86, 0.40)",
      pendingBadgeBg: "#e68545",
      unreadBadgeBg: "#e5484d",
      badgeStroke: "#f6f0e4",
      selectRing: "#5ec294",
      waterOk: "rgba(92, 178, 172, 0.32)",
      waterWarn: "rgba(224, 162, 68, 0.45)",
      waterDanger: "rgba(216, 94, 84, 0.50)",
    },
  });

  const DEFAULT_SKIN_ID = "pasture";
  const SKIN_STORAGE_KEY = "collie.pasture.skin";
  const SKIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

  const DEFAULT_PET_SPEC = Object.freeze({
    sheetLayout: "sheet-2x4",
    baseHeight: 132,
    sleepHeight: 74,
    anchorY: 0.82,
    hitWidthRatio: 0.92,
    hitHeightRatio: 0.86,
    shadowRx: 52,
    shadowRxSleep: 48,
    shadowRy: 16,
    shadowRySleep: 15,
    runBob: 0,
    sprite: null,
  });

  const DEFAULT_SHEEP_SPEC = Object.freeze({
    sheetLayout: "quadruped",
    baseHeight: 114,
    anchorY: 0.78,
    restAnchorY: 0.78,
    hitWidthRatio: 0.88,
    hitHeightRatio: 0.84,
    restHitHeightRatio: 0.84,
    shadowRx: 42,
    shadowRxRest: 39,
    shadowRy: 14,
    runBob: 0,
    sprite: null,
    characters: Object.freeze([]),
  });

  const BUILTIN_GAMES_SUPPORTED = Object.freeze({
    herding: Object.freeze({ supported: true }),
    leapfrog: Object.freeze({ supported: true }),
    counting: Object.freeze({ supported: true }),
  });

  /**
   * Built-in original scene skins (zero third-party copyright assets in main repo).
   * Additional DIY / external skin packs are hot-discovered from ~/.collie/collie-pasture/skins/
   * via GET /api/skins and registered dynamically through registerExternalSkins().
   */
  const BUILTIN_SKINS = Object.freeze({
    pasture: Object.freeze({
      id: "pasture",
      name: "水彩草原",
      label: "水彩草原",
      shortName: "草原",
      shortLabel: "草原",
      description: "原版手绘水彩田园牧场",
      subtitle: "原版手绘水彩田园牧场",
      author: "collie-pasture",
      version: "1.0.0",
      icon: "",
      iconType: "text",
      source: "builtin",
      swatch: Object.freeze(["#b8daf0", "#86b868", "#c9894c"]),
      backdrops: Object.freeze({ ...BACKDROP_PATHS }),
      sprites: Object.freeze({ ...CORE_SPRITE_PATHS }),
      fallbacks: Object.freeze({}),
      palettes: UI_PALETTES,
      coatFilters: null,
      pet: DEFAULT_PET_SPEC,
      sheep: DEFAULT_SHEEP_SPEC,
      games: BUILTIN_GAMES_SUPPORTED,
      scene: Object.freeze({
        windmillHub: null,
        moon: Object.freeze({ x: 1234, y: 108 }),
        lanterns: Object.freeze([
          Object.freeze({ x: 545, y: 368, r: 84, phase: 0.2 }),
          Object.freeze({ x: 336, y: 542, r: 66, phase: 1.3 }),
          Object.freeze({ x: 1858, y: 552, r: 74, phase: 2.1 }),
        ]),
        foliageStyle: "meadow",
        cloudStyle: "watercolor",
        leafStyle: "meadow",
        clockColor: "#3f7196",
        clockTrim: "#4d7ea3",
        dayBgFallback: "#5c7d4d",
        nightBgFallback: "#0d1620",
        gameBadgeAccent: "ok",
        labels: Object.freeze({
          siloCard: "粮仓",
          siloTooltip: "木谷仓 · 今日牧场收成",
          troughCard: "狗粮",
          troughTooltip: "狗粮储备 · 额度监测",
          troughDesc: "狗粮盆 = 5h 短期额度 · 麻布大粮袋 = 7d 长期额度",
          barn: "羊圈",
          barnTooltip: "羊圈 · 历史话题",
          barnDropHover: "✓ 松手收进羊圈",
          barnDropHint: "拖到这里收进羊圈",
          mailbox: "路边信箱",
          mailboxTooltip: "路边木信箱",
          pending: "待我拍板",
          postcardBrand: "Collie Pasture",
        }),
      }),
    }),
    shanshui: Object.freeze({
      id: "shanshui",
      name: "中国山水画",
      label: "中国山水画",
      shortName: "山水",
      shortLabel: "山水",
      description: "宣纸水墨 · 淡青绿山水",
      subtitle: "宣纸水墨 · 淡青绿山水",
      author: "collie-pasture",
      version: "1.0.0",
      icon: "",
      iconType: "text",
      source: "builtin",
      swatch: Object.freeze(["#efe6d2", "#6f9584", "#2f4a45", "#b8432a"]),
      backdrops: Object.freeze({
        day: "./assets/skins/shanshui/backdrop-day.webp",
        night: "./assets/skins/shanshui/backdrop-night.webp",
        fgMaskDay: "./assets/skins/shanshui/backdrop-fg-mask-day.webp",
        fgMaskNight: "./assets/skins/shanshui/backdrop-fg-mask-night.webp",
      }),
      sprites: Object.freeze({
        "sheep-sheet": "./assets/skins/shanshui/sprites/sheep-sheet.webp",
        "collie-sheet": "./assets/skins/shanshui/sprites/collie-sheet.webp",
        "husky-sheet": "./assets/skins/shanshui/sprites/husky-sheet.webp",
        "collie-sleep": "./assets/skins/shanshui/sprites/collie-sleep.webp",
        "sheep-graze": "./assets/skins/shanshui/sprites/sheep-graze.webp",
        "sheep-lie": "./assets/skins/shanshui/sprites/sheep-lie.webp",
        "sheep-rest": "./assets/skins/shanshui/sprites/sheep-rest.webp",
        "mailbox-down": "./assets/skins/shanshui/sprites/mailbox-down.webp",
        "mailbox-up": "./assets/skins/shanshui/sprites/mailbox-up.webp",
        "windmill-blades": "./assets/skins/shanshui/sprites/windmill-blades.webp",
      }),
      fallbacks: Object.freeze({}),
      palettes: SHANSHUI_UI_PALETTES,
      coatFilters: Object.freeze({
        "border-collie": "none",
        husky: "none",
        shiba: "sepia(0.68) saturate(1.45) hue-rotate(-14deg) brightness(1.04) contrast(1.02)",
        "russian-blue": "saturate(0.72) hue-rotate(172deg) brightness(1.02) contrast(1.04)",
        ragdoll: "sepia(0.24) brightness(1.16) contrast(0.92) saturate(0.78)",
        "black-cat": "brightness(0.84) contrast(1.22) saturate(0.62)",
      }),
      pet: DEFAULT_PET_SPEC,
      sheep: DEFAULT_SHEEP_SPEC,
      games: BUILTIN_GAMES_SUPPORTED,
      scene: Object.freeze({
        windmillHub: Object.freeze({ hubX: 1304, hubY: 272, bladeSize: 184 }),
        moon: Object.freeze({ x: 1209, y: 137 }),
        lanterns: Object.freeze([
          Object.freeze({ x: 514, y: 463, r: 92, phase: 0.2 }),
          Object.freeze({ x: 1337, y: 275, r: 58, phase: 1.3 }),
          Object.freeze({ x: 1747, y: 616, r: 82, phase: 2.1 }),
        ]),
        foliageStyle: "shanshui",
        cloudStyle: "ink",
        leafStyle: "bamboo",
        clockColor: "#39617a",
        clockTrim: "#4e7a94",
        dayBgFallback: "#8c9c7d",
        nightBgFallback: "#111c26",
        gameBadgeAccent: "ok",
        labels: Object.freeze({
          siloCard: "书斋",
          siloTooltip: "水墨书斋 · 今日卷帙收成",
          troughCard: "青瓷盏",
          troughTooltip: "青瓷盏与粗布粮袋 · 额度监测",
          troughDesc: "青瓷盏 = 5h 短期额度 · 粗布粮袋 = 7d 长期额度",
          barn: "竹院",
          barnTooltip: "竹篱小院 · 历史话题",
          barnDropHover: "✓ 松手收进竹院",
          barnDropHint: "拖到这里收进竹院",
          mailbox: "驿站木匣",
          mailboxTooltip: "驿站传书木匣",
          pending: "待我拍板",
          postcardBrand: "青绿山水 · Collie Pasture",
        }),
      }),
    }),
  });

  const BUILTIN_SKIN_ORDER = Object.freeze(Object.keys(BUILTIN_SKINS));
  const externalSkins = Object.create(null);
  let externalSkinOrder = [];

  function normalizeExternalSkinManifest(raw) {
    if (!raw || typeof raw !== "object") return null;
    const id = typeof raw.id === "string" ? raw.id.trim().toLowerCase() : "";
    if (!id || !SKIN_ID_RE.test(id) || Object.prototype.hasOwnProperty.call(BUILTIN_SKINS, id)) {
      return null;
    }
    const base = BUILTIN_SKINS.pasture;
    const name = String(raw.name || raw.label || id).trim().slice(0, 48) || id;
    const shortName = String(raw.shortName || raw.shortLabel || name.slice(0, 4)).trim().slice(0, 16) || name.slice(0, 4);
    const description = String(raw.description || raw.subtitle || "").trim().slice(0, 120);

    const rawBd = (raw.backdrops && typeof raw.backdrops === "object") ? raw.backdrops : {};
    const dayUrl = (typeof rawBd.day === "string" && rawBd.day.trim()) ? rawBd.day.trim() : BACKDROP_PATHS.day;
    const nightUrl = (typeof rawBd.night === "string" && rawBd.night.trim()) ? rawBd.night.trim() : dayUrl;
    const fgMaskDay = (typeof rawBd.fgMaskDay === "string" && rawBd.fgMaskDay.trim()) ? rawBd.fgMaskDay.trim() : null;
    const fgMaskNight = (typeof rawBd.fgMaskNight === "string" && rawBd.fgMaskNight.trim()) ? rawBd.fgMaskNight.trim() : fgMaskDay;

    const spritesMap = {};
    if (raw.sprites && typeof raw.sprites === "object") {
      for (const [k, v] of Object.entries(raw.sprites)) {
        if (typeof v === "string" && v.trim()) spritesMap[k] = v.trim();
      }
    }

    const rawPet = (raw.pet && typeof raw.pet === "object") ? raw.pet : {};
    const petSpriteUrl = (typeof rawPet.sprite === "string" && rawPet.sprite.trim()) ? rawPet.sprite.trim() : null;
    if (petSpriteUrl) spritesMap["pet-single"] = petSpriteUrl;
    const pet = Object.freeze({
      ...DEFAULT_PET_SPEC,
      ...(rawPet.sheetLayout === "single" || rawPet.sheetLayout === "sheet-2x4" ? { sheetLayout: rawPet.sheetLayout } : {}),
      ...(Number.isFinite(rawPet.baseHeight) ? { baseHeight: Number(rawPet.baseHeight) } : {}),
      ...(Number.isFinite(rawPet.sleepHeight) ? { sleepHeight: Number(rawPet.sleepHeight) } : {}),
      ...(Number.isFinite(rawPet.anchorY) ? { anchorY: Number(rawPet.anchorY) } : {}),
      ...(Number.isFinite(rawPet.hitWidthRatio) ? { hitWidthRatio: Number(rawPet.hitWidthRatio) } : {}),
      ...(Number.isFinite(rawPet.hitHeightRatio) ? { hitHeightRatio: Number(rawPet.hitHeightRatio) } : {}),
      ...(Number.isFinite(rawPet.shadowRx) ? { shadowRx: Number(rawPet.shadowRx) } : {}),
      ...(Number.isFinite(rawPet.shadowRxSleep) ? { shadowRxSleep: Number(rawPet.shadowRxSleep) } : {}),
      ...(Number.isFinite(rawPet.shadowRy) ? { shadowRy: Number(rawPet.shadowRy) } : {}),
      ...(Number.isFinite(rawPet.shadowRySleep) ? { shadowRySleep: Number(rawPet.shadowRySleep) } : {}),
      ...(Number.isFinite(rawPet.runBob) ? { runBob: Number(rawPet.runBob) } : {}),
      sprite: petSpriteUrl,
    });

    const rawSheep = (raw.sheep && typeof raw.sheep === "object") ? raw.sheep : {};
    const sheepSpriteUrl = (typeof rawSheep.sprite === "string" && rawSheep.sprite.trim()) ? rawSheep.sprite.trim() : null;
    if (sheepSpriteUrl) spritesMap["sheep-single"] = sheepSpriteUrl;
    const characters = [];
    if (Array.isArray(rawSheep.characters)) {
      for (const ch of rawSheep.characters) {
        if (!ch || typeof ch !== "object" || typeof ch.id !== "string") continue;
        const cid = ch.id.trim().toLowerCase();
        if (!cid) continue;
        const sheetKey = (typeof ch.sheetKey === "string" && ch.sheetKey.trim()) ? ch.sheetKey.trim() : `sheep-${cid}`;
        if (typeof ch.sprite === "string" && ch.sprite.trim()) {
          spritesMap[sheetKey] = ch.sprite.trim();
        }
        const role = (ch.role === "agile" || ch.role === "nap" || ch.role === "normal")
          ? ch.role
          : (ch.pref === "agile" || ch.pref === "nap" ? ch.pref : "normal");
        characters.push(Object.freeze({
          id: cid,
          name: String(ch.name || cid).trim().slice(0, 32) || cid,
          sheetKey,
          role,
        }));
      }
    }
    const sheep = Object.freeze({
      ...DEFAULT_SHEEP_SPEC,
      ...(rawSheep.sheetLayout === "bipedal-2x4" || rawSheep.sheetLayout === "single" || rawSheep.sheetLayout === "quadruped"
        ? { sheetLayout: rawSheep.sheetLayout }
        : {}),
      ...(Number.isFinite(rawSheep.baseHeight) ? { baseHeight: Number(rawSheep.baseHeight) } : {}),
      ...(Number.isFinite(rawSheep.anchorY) ? { anchorY: Number(rawSheep.anchorY) } : {}),
      ...(Number.isFinite(rawSheep.restAnchorY) ? { restAnchorY: Number(rawSheep.restAnchorY) } : {}),
      ...(Number.isFinite(rawSheep.hitWidthRatio) ? { hitWidthRatio: Number(rawSheep.hitWidthRatio) } : {}),
      ...(Number.isFinite(rawSheep.hitHeightRatio) ? { hitHeightRatio: Number(rawSheep.hitHeightRatio) } : {}),
      ...(Number.isFinite(rawSheep.restHitHeightRatio) ? { restHitHeightRatio: Number(rawSheep.restHitHeightRatio) } : {}),
      ...(Number.isFinite(rawSheep.shadowRx) ? { shadowRx: Number(rawSheep.shadowRx) } : {}),
      ...(Number.isFinite(rawSheep.shadowRxRest) ? { shadowRxRest: Number(rawSheep.shadowRxRest) } : {}),
      ...(Number.isFinite(rawSheep.shadowRy) ? { shadowRy: Number(rawSheep.shadowRy) } : {}),
      ...(Number.isFinite(rawSheep.runBob) ? { runBob: Number(rawSheep.runBob) } : {}),
      sprite: sheepSpriteUrl,
      characters: Object.freeze(characters),
    });

    const rawGames = (raw.games && typeof raw.games === "object") ? raw.games : {};
    const games = {};
    for (const [gid, gcfg] of Object.entries(rawGames)) {
      if (!gcfg || typeof gcfg !== "object") continue;
      const gKey = String(gid).trim().toLowerCase();
      if (!gKey) continue;
      if (gcfg.sprites && typeof gcfg.sprites === "object") {
        for (const [sk, sv] of Object.entries(gcfg.sprites)) {
          if (typeof sv === "string" && sv.trim()) {
            spritesMap[`game:${gKey}:${sk}`] = sv.trim();
          }
        }
      }
      games[gKey] = Object.freeze({ ...gcfg, supported: gcfg.supported === true });
    }

    const rawPal = (raw.palettes && typeof raw.palettes === "object") ? raw.palettes : {};
    const palettes = Object.freeze({
      light: Object.freeze({ ...UI_PALETTES.light, ...(rawPal.light && typeof rawPal.light === "object" ? rawPal.light : {}) }),
      dark: Object.freeze({ ...UI_PALETTES.dark, ...(rawPal.dark && typeof rawPal.dark === "object" ? rawPal.dark : {}) }),
    });

    const rawScene = (raw.scene && typeof raw.scene === "object") ? raw.scene : {};
    const rawLabels = (rawScene.labels && typeof rawScene.labels === "object") ? rawScene.labels : {};
    const scene = Object.freeze({
      windmillHub: rawScene.windmillHub && typeof rawScene.windmillHub === "object"
        ? Object.freeze({ ...rawScene.windmillHub })
        : null,
      moon: rawScene.moon && typeof rawScene.moon === "object"
        ? Object.freeze({ ...rawScene.moon })
        : base.scene.moon,
      lanterns: Array.isArray(rawScene.lanterns)
        ? Object.freeze(rawScene.lanterns.map((l) => Object.freeze({ ...l })))
        : base.scene.lanterns,
      foliageStyle: rawScene.foliageStyle || "meadow",
      cloudStyle: rawScene.cloudStyle || "watercolor",
      leafStyle: rawScene.leafStyle || "meadow",
      clockColor: rawScene.clockColor || base.scene.clockColor,
      clockTrim: rawScene.clockTrim || base.scene.clockTrim,
      dayBgFallback: rawScene.dayBgFallback || base.scene.dayBgFallback,
      nightBgFallback: rawScene.nightBgFallback || base.scene.nightBgFallback,
      gameBadgeAccent: rawScene.gameBadgeAccent === "attn" ? "attn" : "ok",
      labels: Object.freeze({ ...base.scene.labels, ...rawLabels }),
    });

    const coatFiltersSrc = (raw.coatFilters && typeof raw.coatFilters === "object")
      ? raw.coatFilters
      : (rawPet.coatFilters && typeof rawPet.coatFilters === "object" ? rawPet.coatFilters : null);

    const swatch = Array.isArray(raw.swatch) && raw.swatch.length >= 2
      ? Object.freeze(raw.swatch.slice(0, 4).map((c) => String(c)))
      : Object.freeze(["#86b868", "#f4e9cf", "#d97b24"]);

    return Object.freeze({
      id,
      name,
      label: name,
      shortName,
      shortLabel: shortName,
      description,
      subtitle: description,
      author: String(raw.author || "").trim().slice(0, 48),
      version: String(raw.version || "").trim().slice(0, 24),
      icon: String(raw.icon || "").trim(),
      iconType: raw.iconType === "image" ? "image" : "text",
      source: "external",
      swatch,
      theme: (raw.theme && typeof raw.theme === "object") ? raw.theme : null,
      backdrops: Object.freeze({ day: dayUrl, night: nightUrl, fgMaskDay, fgMaskNight }),
      sprites: Object.freeze(spritesMap),
      fallbacks: Object.freeze({}),
      palettes,
      coatFilters: coatFiltersSrc ? Object.freeze({ ...coatFiltersSrc }) : null,
      pet,
      sheep,
      games: Object.freeze(games),
      scene,
    });
  }

  function registerExternalSkins(manifestList) {
    for (const k of Object.keys(externalSkins)) delete externalSkins[k];
    externalSkinOrder = [];
    const registered = [];
    if (Array.isArray(manifestList)) {
      for (const raw of manifestList) {
        if (raw && raw.source === "builtin") continue;
        const norm = normalizeExternalSkinManifest(raw);
        if (!norm || Object.prototype.hasOwnProperty.call(externalSkins, norm.id)) continue;
        externalSkins[norm.id] = norm;
        externalSkinOrder.push(norm.id);
        registered.push(norm);
      }
    }
    return registered;
  }

  function unregisterExternalSkins() {
    for (const k of Object.keys(externalSkins)) delete externalSkins[k];
    externalSkinOrder = [];
  }

  function resolveSkinId(skinId) {
    if (typeof skinId !== "string") return DEFAULT_SKIN_ID;
    const norm = skinId.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(BUILTIN_SKINS, norm)) return norm;
    if (Object.prototype.hasOwnProperty.call(externalSkins, norm)) return norm;
    return DEFAULT_SKIN_ID;
  }

  function getSkinConfig(skinId) {
    const id = resolveSkinId(skinId);
    return BUILTIN_SKINS[id] || externalSkins[id] || BUILTIN_SKINS[DEFAULT_SKIN_ID];
  }

  function getSkinOrder() {
    return [...BUILTIN_SKIN_ORDER, ...externalSkinOrder];
  }

  function listSkins() {
    return getSkinOrder().map((id) => BUILTIN_SKINS[id] || externalSkins[id]).filter(Boolean);
  }

  function resolveSkinSheepCharacter(skinId, topicKey) {
    const cfg = getSkinConfig(skinId);
    const chars = cfg && cfg.sheep && Array.isArray(cfg.sheep.characters) ? cfg.sheep.characters : [];
    if (!chars.length) return null;
    const str = String(topicKey || "default");
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const idx = (h >>> 0) % chars.length;
    return chars[idx];
  }

  function getCoatConfig(coatKey, skinId) {
    const base = (!coatKey || coatKey === "classic")
      ? COAT_SPRITES["border-collie"]
      : (COAT_SPRITES[coatKey] || COAT_SPRITES["border-collie"]);
    const skinCfg = skinId ? getSkinConfig(skinId) : null;
    if (skinCfg && skinCfg.coatFilters && Object.prototype.hasOwnProperty.call(skinCfg.coatFilters, base.id)) {
      return { ...base, filter: skinCfg.coatFilters[base.id] };
    }
    return base;
  }

  function createAssetBank(onUpdate, initialSkinId) {
    const images = new Map();
    const bitmaps = new Map(); // pre-decoded ImageBitmap cache for zero-jank GPU upload
    const bakedCache = new Map(); // skin::key|filter -> offscreen <canvas> (one-time bake, zero per-frame ctx.filter!)
    let loadedCount = 0;
    let totalCount = 0;
    const initLook = global.ColliePastureAppearance ? global.ColliePastureAppearance.getState() : null;
    let activeSkinId = resolveSkinId(initialSkinId || (initLook ? initLook.skin : DEFAULT_SKIN_ID));

    function cacheKeyFor(skinId, key) {
      return `${skinId}::${key}`;
    }

    function resolvePath(key, skinId) {
      const cfg = getSkinConfig(skinId || activeSkinId);
      if (key === "backdrop-day") return cfg.backdrops.day;
      if (key === "backdrop-night") return cfg.backdrops.night;
      if (key === "backdrop-fg-mask-day") return cfg.backdrops.fgMaskDay;
      if (key === "backdrop-fg-mask-night") return cfg.backdrops.fgMaskNight;
      return cfg.sprites[key] || CORE_SPRITE_PATHS[key] || null;
    }

    function resolveFallback(key, skinId) {
      const cfg = getSkinConfig(skinId || activeSkinId);
      return (cfg.fallbacks && cfg.fallbacks[key]) || null;
    }

    function loadOne(key, srcOverride, skinIdOverride) {
      const skinId = resolveSkinId(skinIdOverride || activeSkinId);
      const ck = cacheKeyFor(skinId, key);
      if (images.has(ck) || typeof Image === "undefined") return;
      const src = srcOverride || resolvePath(key, skinId);
      if (!src) return;
      totalCount++;
      const img = new Image();
      img.decoding = "async";
      let triedFallback = false;
      img.onload = () => {
        loadedCount++;
        for (const bk of Array.from(bakedCache.keys())) {
          if (bk.startsWith(ck + "|")) bakedCache.delete(bk);
        }
        // Off-main-thread GPU texture pre-decoding via createImageBitmap when available
        if (typeof global.createImageBitmap === "function") {
          global.createImageBitmap(img).then((bmp) => {
            const old = bitmaps.get(ck);
            if (old && typeof old.close === "function") {
              try { old.close(); } catch (_) {}
            }
            bitmaps.set(ck, bmp);
            if (skinId === activeSkinId && typeof onUpdate === "function") onUpdate(key, bmp, skinId);
          }).catch(() => {
            if (skinId === activeSkinId && typeof onUpdate === "function") onUpdate(key, img, skinId);
          });
        } else if (skinId === activeSkinId && typeof onUpdate === "function") {
          onUpdate(key, img, skinId);
        }
      };
      img.onerror = () => {
        const fb = resolveFallback(key, skinId);
        if (!triedFallback && fb && img.src !== fb) {
          triedFallback = true;
          img.src = fb;
          return;
        }
        loadedCount++;
        if (skinId === activeSkinId && typeof onUpdate === "function") onUpdate(key, null, skinId);
      };
      img.src = src;
      images.set(ck, img);
    }

    function preloadSkin(skinId) {
      if (typeof Image === "undefined") return;
      const targetSkin = resolveSkinId(skinId || activeSkinId);
      const look = global.ColliePastureAppearance ? global.ColliePastureAppearance.getState() : null;
      const initDark = look ? look.effectiveTheme === "dark" : false;
      const initCoatCfg = getCoatConfig(look ? look.coat : "border-collie", targetSkin);
      const primaryBackdrop = initDark ? "backdrop-night" : "backdrop-day";
      const secondaryBackdrop = initDark ? "backdrop-day" : "backdrop-night";
      const primaryFgMask = initDark ? "backdrop-fg-mask-night" : "backdrop-fg-mask-day";
      const secondaryFgMask = initDark ? "backdrop-fg-mask-day" : "backdrop-fg-mask-night";
      const primarySheet = initCoatCfg.sheetKey || "collie-sheet";

      loadOne(primaryBackdrop, null, targetSkin);
      loadOne(primaryFgMask, null, targetSkin);
      loadOne(primarySheet, null, targetSkin);
      for (const key of FIRST_PAINT_SPRITES) {
        loadOne(key, null, targetSkin);
      }
      const targetCfg = getSkinConfig(targetSkin);
      if (targetCfg.pet && targetCfg.pet.sprite) loadOne("pet-single", null, targetSkin);
      if (targetCfg.sheep && targetCfg.sheep.sprite) loadOne("sheep-single", null, targetSkin);
      if (targetCfg.sheep && Array.isArray(targetCfg.sheep.characters)) {
        for (const ch of targetCfg.sheep.characters) {
          if (ch && ch.sheetKey) loadOne(ch.sheetKey, null, targetSkin);
        }
      }

      // Staggered idle warm-up: preload secondary backdrop/sleep & pre-bake night sheet variants off the animation hot frame
      const runWarmup = (delayMs, fn) => {
        setTimeout(() => {
          if (typeof document !== "undefined" && document.hidden) return;
          if (activeSkinId !== targetSkin) return;
          if (typeof global.requestIdleCallback === "function") {
            global.requestIdleCallback(() => { if (!document.hidden && activeSkinId === targetSkin) fn(); }, { timeout: 1000 });
          } else {
            fn();
          }
        }, delayMs);
      };
      runWarmup(250, () => {
        loadOne(secondaryBackdrop, null, targetSkin);
        loadOne(secondaryFgMask, null, targetSkin);
        loadOne("collie-sleep", null, targetSkin);
        loadOne("husky-sheet", null, targetSkin);
        if (getImage("sheep-sheet")) getBakedImage("sheep-sheet", "none", true);
      });
      runWarmup(450, () => {
        if (getImage(primarySheet)) getBakedImage(primarySheet, initCoatCfg.filter, true);
        if (getImage("sheep-rest")) getBakedImage("sheep-rest", "none", true);
      });
    }

    preloadSkin(activeSkinId);

    function setSkin(nextSkinId, opts) {
      const next = resolveSkinId(nextSkinId);
      const force = Boolean(opts && opts.force);
      if (!force && next === activeSkinId) return activeSkinId;
      activeSkinId = next;
      preloadSkin(activeSkinId);
      if (typeof onUpdate === "function") onUpdate("__skin__", null, activeSkinId);
      return activeSkinId;
    }

    function getImage(key) {
      const ck = cacheKeyFor(activeSkinId, key);
      const bmp = bitmaps.get(ck);
      if (bmp && bmp.width > 0) return bmp;
      const img = images.get(ck);
      if (img) {
        if (img.complete && img.naturalWidth > 0) return img;
        return null;
      }
      // Lazy on-demand load for deferred/conditional sprites (e.g. husky-sheet, collie-sleep, inactive backdrop)
      if (resolvePath(key, activeSkinId)) loadOne(key, null, activeSkinId);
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

      const cacheKey = `${cacheKeyFor(activeSkinId, key)}|${combined}`;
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
      const cfg = getCoatConfig(coatKey, activeSkinId);
      const sheetKey = cfg.sheetKey || "collie-sheet";
      const sheet = getBakedImage(sheetKey, cfg.filter, isNight);
      return { sheet, coat: cfg, sheetKey };
    }

    function getPetSprite(coatKey, pose) {
      const cfg = getCoatConfig(coatKey, activeSkinId);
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
      setSkin,
      getSkinId: () => activeSkinId,
      getSkinConfig: () => getSkinConfig(activeSkinId),
      resolvePath: (key) => resolvePath(key, activeSkinId),
      getPalette: (theme) => {
        const pals = getSkinConfig(activeSkinId).palettes || UI_PALETTES;
        return pals[theme === "dark" ? "dark" : "light"];
      },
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
    SHANSHUI_UI_PALETTES,
    DEFAULT_PET_SPEC,
    DEFAULT_SHEEP_SPEC,
    DEFAULT_SKIN_ID,
    SKIN_STORAGE_KEY,
    BUILTIN_SKIN_ORDER,
    BUILTIN_SKINS,
    get SKIN_ORDER() { return Object.freeze(getSkinOrder()); },
    get SKINS() { return Object.freeze({ ...BUILTIN_SKINS, ...externalSkins }); },
    registerExternalSkins,
    unregisterExternalSkins,
    normalizeExternalSkinManifest,
    resolveSkinSheepCharacter,
    resolveSkinId,
    getSkinConfig,
    getSkinOrder,
    listSkins,
    getCoatConfig,
    createAssetBank,
  });

  global.ColliePastureSprites = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);

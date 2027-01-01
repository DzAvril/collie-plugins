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
  const PET_VARIANT_STORAGE_KEY = "collie.pasture.petVariants";
  const SKIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
  const ALLOWED_AUDIO_PRESETS = Object.freeze(new Set(["shanshui", "arcade8bit", "xianxia", "moba", "cartoon"]));
  const ALLOWED_AUDIO_FILE_KEYS = Object.freeze(new Set(["hero", "sheep", "jump", "score", "tumble", "alert", "whistle"]));
  const DEFAULT_BGM_VOLUME = 0.20;
  const MIN_BGM_VOLUME = 0.05;
  const MAX_BGM_VOLUME = 0.50;
  const MAX_BGM_PLAYLIST_ITEMS = 20;
  const MAX_BGM_TITLE_LEN = 64;
  const MAX_SCORE_COMBO_ITEMS = 12;
  const SAFE_AUDIO_EXT_RE = /\.(?:mp3|wav|ogg|m4a)$/i;

  function isSafeAudioUrl(raw) {
    if (typeof raw !== "string") return false;
    const s = raw.trim();
    if (!s || s.length > 320) return false;
    if (s.startsWith("//")) return false;
    if (!(s.startsWith("./skins/") || s.startsWith("./audio/"))) return false;
    if (/[\s\x00-\x1f\\?#]/.test(s)) return false;
    if (!SAFE_AUDIO_EXT_RE.test(s)) return false;
    const parts = s.split("/");
    if (parts.some((p) => p === "..")) return false;
    return true;
  }

  function normalizeScoreCombo(rawAudio) {
    if (!rawAudio || typeof rawAudio !== "object" || !Array.isArray(rawAudio.scoreCombo)) {
      return Object.freeze([]);
    }
    const list = [];
    for (const item of rawAudio.scoreCombo) {
      if (list.length >= MAX_SCORE_COMBO_ITEMS) break;
      if (!isSafeAudioUrl(item)) continue;
      list.push(item.trim());
    }
    return Object.freeze(list);
  }

  function clampBgmVolume(val) {
    if (typeof val !== "number" || !Number.isFinite(val)) return DEFAULT_BGM_VOLUME;
    return Math.round(Math.max(MIN_BGM_VOLUME, Math.min(MAX_BGM_VOLUME, val)) * 10000) / 10000;
  }

  function cleanBgmTitle(val) {
    if (typeof val !== "string") return "";
    return val.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, MAX_BGM_TITLE_LEN);
  }

  function normalizeBgmPlaylist(rawAudio) {
    if (!rawAudio || typeof rawAudio !== "object") return Object.freeze([]);
    const rawEntries = [];
    if (Array.isArray(rawAudio.bgmPlaylist)) {
      rawEntries.push(...rawAudio.bgmPlaylist);
    }
    if (typeof rawAudio.bgm === "string" || (rawAudio.bgm && typeof rawAudio.bgm === "object" && !Array.isArray(rawAudio.bgm))) {
      rawEntries.push(rawAudio.bgm);
    } else if (Array.isArray(rawAudio.bgm)) {
      rawEntries.push(...rawAudio.bgm);
    }
    if (Array.isArray(rawAudio.bgmList)) {
      rawEntries.push(...rawAudio.bgmList);
    }

    const list = [];
    const seen = new Map();
    for (const entry of rawEntries) {
      let src = "";
      let title = "";
      if (typeof entry === "string") {
        src = entry.trim();
      } else if (entry && typeof entry === "object") {
        src = typeof entry.src === "string" ? entry.src.trim() : "";
        title = cleanBgmTitle(entry.title);
      } else {
        continue;
      }
      if (!isSafeAudioUrl(src)) continue;
      if (seen.has(src)) {
        const idx = seen.get(src);
        if (!list[idx].title && title) {
          list[idx] = { src, title };
        }
        continue;
      }
      if (list.length >= MAX_BGM_PLAYLIST_ITEMS) continue;
      seen.set(src, list.length);
      list.push({ src, title });
    }
    return Object.freeze(list.map((item) => Object.freeze(item)));
  }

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
    variants: Object.freeze([]),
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
      audio: null,
      games: BUILTIN_GAMES_SUPPORTED,
      scene: Object.freeze({
        windmillHub: null,
        landmarks: null,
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
          scene: "草原",
          topicUnit: "话题羊",
          topicCounter: "只",
          hero: "边牧",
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
        "pet-variant:crane": "./assets/skins/shanshui/sprites/pet-crane.webp",
        "pet-variant:swordsman": "./assets/skins/shanshui/sprites/pet-swordsman.webp",
        "pet-variant:angler": "./assets/skins/shanshui/sprites/pet-angler.webp",
        "pet-variant:panda": "./assets/skins/shanshui/sprites/pet-panda.webp",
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
      pet: Object.freeze({
        ...DEFAULT_PET_SPEC,
        variants: Object.freeze([
          Object.freeze({
            id: "collie",
            name: "水墨牧犬",
            icon: "犬",
            iconType: "text",
            sprite: "./assets/skins/shanshui/sprites/collie-sheet.webp",
            sheetKey: "collie-sheet",
            sleepSprite: "./assets/skins/shanshui/sprites/collie-sleep.webp",
            sleepSheetKey: "collie-sleep",
            sheetLayout: "sheet-2x4",
            baseHeight: 132,
            sleepHeight: 74,
            playerLabel: "水墨牧犬",
            actionCallout: "轻吠引路，墨客归院！",
            jumpCallouts: Object.freeze(["踏云一跃！", "身轻如燕~", "潇洒越羊！", "凌波微步！"]),
            tumbleCallouts: Object.freeze(["失足扑地矣！", "眼冒金星~", "哎呀绊了一跤！", "晕头转向~"]),
          }),
          Object.freeze({
            id: "crane",
            name: "丹顶仙鹤",
            icon: "鹤",
            iconType: "text",
            sprite: "./assets/skins/shanshui/sprites/pet-crane.webp",
            sheetKey: "pet-variant:crane",
            sheetLayout: "single",
            baseHeight: 146,
            runBob: 3.4,
            playerLabel: "丹顶仙鹤",
            actionCallout: "清唳一声，诸君入画！",
            jumpCallouts: Object.freeze(["振翅凌云！", "鹤影翩跹~", "御风越岭！", "扶摇直上！"]),
            tumbleCallouts: Object.freeze(["羽翼微乱！", "哎呀落羽飘飘~", "险些踩滑苔石！", "仙鹤打了个趔趄~"]),
          }),
          Object.freeze({
            id: "swordsman",
            name: "青衫剑客",
            icon: "剑",
            iconType: "text",
            sprite: "./assets/skins/shanshui/sprites/pet-swordsman.webp",
            sheetKey: "pet-variant:swordsman",
            sheetLayout: "single",
            baseHeight: 142,
            runBob: 2.6,
            playerLabel: "青衫剑客",
            actionCallout: "青衫仗剑，诸位请随行！",
            jumpCallouts: Object.freeze(["御剑踏青云！", "剑气凌空~", "轻功草上飞！", "一剑霜寒越平川！"]),
            tumbleCallouts: Object.freeze(["哎呀！剑鞘绊住衣摆！", "青衫沾了半身露水…", "少侠轻功岔了半口气~", "莫笑！石阶青苔太滑！"]),
          }),
          Object.freeze({
            id: "angler",
            name: "蓑笠隐士",
            icon: "笠",
            iconType: "text",
            sprite: "./assets/skins/shanshui/sprites/pet-angler.webp",
            sheetKey: "pet-variant:angler",
            sheetLayout: "single",
            baseHeight: 138,
            runBob: 2.6,
            playerLabel: "蓑笠垂钓隐士",
            actionCallout: "独钓寒江，闲看云起~",
            jumpCallouts: Object.freeze(["一苇渡江！", "蓑衣拂风起~", "竹竿点水轻跃！", "闲云野鹤般自在！"]),
            tumbleCallouts: Object.freeze(["哎哟！斗笠歪了半寸！", "鱼篓差点打翻啦~", "蓑衣挂住竹枝矣！", "老翁踩滑青石板~"]),
          }),
          Object.freeze({
            id: "panda",
            name: "墨竹熊猫",
            icon: "竹",
            iconType: "text",
            sprite: "./assets/skins/shanshui/sprites/pet-panda.webp",
            sheetKey: "pet-variant:panda",
            sheetLayout: "single",
            baseHeight: 132,
            runBob: 3.2,
            playerLabel: "墨竹熊猫",
            actionCallout: "啃竹听风，墨韵满园~",
            jumpCallouts: Object.freeze(["圆滚滚飞跃！", "抱竹凌空翻~", "墨团轻盈一跳！", "竹影腾挪！"]),
            tumbleCallouts: Object.freeze(["咕噜噜滚成一团啦！", "竹笋掉草丛里了~", "哎呀肚皮着地！", "圆滚滚站不起来咯~"]),
          }),
        ]),
      }),
      sheep: DEFAULT_SHEEP_SPEC,
      audio: Object.freeze({ preset: "shanshui", files: Object.freeze({}), scoreCombo: Object.freeze([]), bgm: null, bgmPlaylist: Object.freeze([]), bgmVolume: DEFAULT_BGM_VOLUME }),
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
          scene: "山水画卷",
          topicUnit: "墨客",
          topicCounter: "位",
          hero: "水墨牧犬",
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
    const petVariants = [];
    if (Array.isArray(rawPet.variants)) {
      const seenVariantIds = new Set();
      for (const rv of rawPet.variants) {
        if (!rv || typeof rv !== "object" || typeof rv.id !== "string") continue;
        const vid = rv.id.trim().toLowerCase();
        if (!vid || seenVariantIds.has(vid)) continue;
        const vsprite = (typeof rv.sprite === "string" && rv.sprite.trim()) ? rv.sprite.trim() : null;
        if (!vsprite) continue;
        seenVariantIds.add(vid);
        const vSheetKey = `pet-variant:${vid}`;
        spritesMap[vSheetKey] = vsprite;
        const vSleep = (typeof rv.sleepSprite === "string" && rv.sleepSprite.trim()) ? rv.sleepSprite.trim() : null;
        const vJump = (typeof rv.jumpSprite === "string" && rv.jumpSprite.trim()) ? rv.jumpSprite.trim() : null;
        const vTumble = (typeof rv.tumbleSprite === "string" && rv.tumbleSprite.trim()) ? rv.tumbleSprite.trim() : null;
        if (vSleep) spritesMap[`${vSheetKey}:sleep`] = vSleep;
        if (vJump) spritesMap[`${vSheetKey}:jump`] = vJump;
        if (vTumble) spritesMap[`${vSheetKey}:tumble`] = vTumble;
        const vEntry = {
          id: vid,
          name: String(rv.name || vid).trim().slice(0, 32) || vid,
          icon: typeof rv.icon === "string" ? rv.icon.trim() : "",
          iconType: rv.iconType === "image" ? "image" : "text",
          sprite: vsprite,
          sheetKey: vSheetKey,
          ...(vSleep ? { sleepSprite: vSleep, sleepSheetKey: `${vSheetKey}:sleep` } : {}),
          ...(vJump ? { jumpSprite: vJump, jumpSheetKey: `${vSheetKey}:jump` } : {}),
          ...(vTumble ? { tumbleSprite: vTumble, tumbleSheetKey: `${vSheetKey}:tumble` } : {}),
          ...(rv.sheetLayout === "single" || rv.sheetLayout === "sheet-2x4" ? { sheetLayout: rv.sheetLayout } : {}),
          ...(Number.isFinite(rv.baseHeight) ? { baseHeight: Number(rv.baseHeight) } : {}),
          ...(Number.isFinite(rv.sleepHeight) ? { sleepHeight: Number(rv.sleepHeight) } : {}),
          ...(Number.isFinite(rv.anchorY) ? { anchorY: Number(rv.anchorY) } : {}),
          ...(Number.isFinite(rv.hitWidthRatio) ? { hitWidthRatio: Number(rv.hitWidthRatio) } : {}),
          ...(Number.isFinite(rv.hitHeightRatio) ? { hitHeightRatio: Number(rv.hitHeightRatio) } : {}),
          ...(Number.isFinite(rv.shadowRx) ? { shadowRx: Number(rv.shadowRx) } : {}),
          ...(Number.isFinite(rv.shadowRxSleep) ? { shadowRxSleep: Number(rv.shadowRxSleep) } : {}),
          ...(Number.isFinite(rv.shadowRy) ? { shadowRy: Number(rv.shadowRy) } : {}),
          ...(Number.isFinite(rv.shadowRySleep) ? { shadowRySleep: Number(rv.shadowRySleep) } : {}),
          ...(Number.isFinite(rv.runBob) ? { runBob: Number(rv.runBob) } : {}),
          ...(typeof rv.playerLabel === "string" && rv.playerLabel.trim() ? { playerLabel: rv.playerLabel.trim().slice(0, 32) } : {}),
          ...(typeof rv.actionCallout === "string" && rv.actionCallout.trim() ? { actionCallout: rv.actionCallout.trim().slice(0, 64) } : {}),
          ...(Array.isArray(rv.jumpCallouts) && rv.jumpCallouts.length ? { jumpCallouts: Object.freeze(rv.jumpCallouts.map((s) => String(s).trim()).filter(Boolean)) } : {}),
          ...(Array.isArray(rv.tumbleCallouts) && rv.tumbleCallouts.length ? { tumbleCallouts: Object.freeze(rv.tumbleCallouts.map((s) => String(s).trim()).filter(Boolean)) } : {}),
        };
        petVariants.push(Object.freeze(vEntry));
      }
    }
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
      variants: Object.freeze(petVariants),
    });

    const rawSheep = (raw.sheep && typeof raw.sheep === "object") ? raw.sheep : {};
    const sheepSpriteUrl = (typeof rawSheep.sprite === "string" && rawSheep.sprite.trim()) ? rawSheep.sprite.trim() : null;
    if (sheepSpriteUrl) spritesMap["sheep-single"] = sheepSpriteUrl;
    const characters = [];
    const rawCharList = Array.isArray(rawSheep.characters)
      ? rawSheep.characters
      : (Array.isArray(rawSheep.variants) ? rawSheep.variants : []);
    if (rawCharList.length) {
      for (const ch of rawCharList) {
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
    const rawLabels = (rawScene.labels && typeof rawScene.labels === "object") ? { ...rawScene.labels } : {};
    if (raw.facilities && typeof raw.facilities === "object") {
      const facMap = [
        ["pen", "barn"],
        ["barn", "barn"],
        ["scene", "scene"],
        ["meadow", "scene"],
        ["silo", "siloCard"],
        ["trough", "troughCard"],
        ["mailbox", "mailbox"],
      ];
      for (const [fk, lk] of facMap) {
        if (rawLabels[lk]) continue;
        const fobj = raw.facilities[fk];
        const fval = (fobj && typeof fobj === "object") ? (fobj.label || fobj.name) : fobj;
        if (typeof fval === "string" && fval.trim()) rawLabels[lk] = fval.trim();
      }
    }
    if (raw.ui && typeof raw.ui === "object") {
      for (const [uk, uv] of Object.entries(raw.ui)) {
        if (!rawLabels[uk] && typeof uv === "string" && uv.trim()) rawLabels[uk] = uv.trim();
      }
    }
    const mergedLabels = { ...base.scene.labels, ...rawLabels };
    // Do not let pasture's default scene/topicUnit/hero overwrite external skin preset fallbacks unless explicitly declared
    if (!rawLabels.scene && !rawLabels.meadow) delete mergedLabels.scene;
    if (!rawLabels.topicUnit && !rawLabels.sheepUnit && !rawLabels.sheepLabel) {
      delete mergedLabels.topicUnit;
    }
    if (!rawLabels.topicCounter && !rawLabels.sheepCounter) {
      delete mergedLabels.topicCounter;
    }
    if (!rawLabels.hero) delete mergedLabels.hero;
    if (!rawLabels.barn) delete mergedLabels.barn;
    const scene = Object.freeze({
      windmillHub: rawScene.windmillHub && typeof rawScene.windmillHub === "object"
        ? Object.freeze({ ...rawScene.windmillHub })
        : null,
      landmarks: rawScene.landmarks && typeof rawScene.landmarks === "object"
        ? Object.freeze(
            Object.fromEntries(
              Object.entries(rawScene.landmarks)
                .filter(([k, v]) => (k === "barn" || k === "bowl" || k === "pen" || k === "mailbox") && v && typeof v === "object")
                .map(([k, v]) => {
                  const copy = { ...v };
                  if (Array.isArray(v.haySpots)) {
                    copy.haySpots = Object.freeze(v.haySpots.map((s) => Object.freeze({ ...s })));
                  } else if (Array.isArray(v.restSpots)) {
                    copy.haySpots = Object.freeze(v.restSpots.map((s) => Object.freeze({ ...s })));
                    delete copy.restSpots;
                  }
                  return [k, Object.freeze(copy)];
                })
            )
          )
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
      labels: Object.freeze(mergedLabels),
    });

    const ALLOWED_BUBBLE_CATS = new Set(["sheep", "idle", "poke", "working", "graze", "rest", "done", "attention", "rally", "hero"]);
    const bubblesObj = {};
    for (const src of [raw.callouts, raw.bubbles]) {
      if (!src || typeof src !== "object") continue;
      for (const [bk, bv] of Object.entries(src)) {
        if (!ALLOWED_BUBBLE_CATS.has(bk)) continue;
        const list = [];
        if (typeof bv === "string" && bv.trim()) {
          list.push(bv.trim().slice(0, 48));
        } else if (Array.isArray(bv)) {
          for (const item of bv.slice(0, 12)) {
            if (typeof item === "string" && item.trim()) {
              const cs = item.trim().slice(0, 48);
              if (!list.includes(cs)) list.push(cs);
            }
          }
        }
        if (list.length) bubblesObj[bk] = Object.freeze(list);
      }
    }
    const bubbles = Object.keys(bubblesObj).length ? Object.freeze(bubblesObj) : null;

    const coatFiltersSrc = (raw.coatFilters && typeof raw.coatFilters === "object")
      ? raw.coatFilters
      : (rawPet.coatFilters && typeof rawPet.coatFilters === "object" ? rawPet.coatFilters : null);

    const swatch = Array.isArray(raw.swatch) && raw.swatch.length >= 2
      ? Object.freeze(raw.swatch.slice(0, 4).map((c) => String(c)))
      : Object.freeze(["#86b868", "#f4e9cf", "#d97b24"]);

    let audio = null;
    if (raw.audio && typeof raw.audio === "object") {
      const presetRaw = typeof raw.audio.preset === "string" ? raw.audio.preset.trim().toLowerCase() : "";
      const preset = ALLOWED_AUDIO_PRESETS.has(presetRaw) ? presetRaw : null;
      const files = {};
      if (raw.audio.files && typeof raw.audio.files === "object") {
        for (const [ak, av] of Object.entries(raw.audio.files)) {
          const nk = typeof ak === "string" ? ak.trim().toLowerCase() : "";
          if (ALLOWED_AUDIO_FILE_KEYS.has(nk) && typeof av === "string" && av.trim()) {
            files[nk] = av.trim();
          }
        }
      }
      const scoreCombo = normalizeScoreCombo(raw.audio);
      const bgmPlaylist = normalizeBgmPlaylist(raw.audio);
      const bgm = bgmPlaylist.length > 0 ? bgmPlaylist[0].src : null;
      const bgmVolume = clampBgmVolume(raw.audio.bgmVolume);
      if (preset || Object.keys(files).length > 0 || scoreCombo.length > 0 || bgm) {
        audio = Object.freeze({
          preset,
          files: Object.freeze(files),
          scoreCombo,
          bgm,
          bgmPlaylist,
          bgmVolume,
        });
      }
    }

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
      audio,
      bubbles,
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
    for (const k of Object.keys(externalSkins)) {
      delete externalSkins[k];
      sheepCharAssignments.delete(k);
    }
    externalSkinOrder = [];
  }

  function resolveSkinId(skinId) {
    if (typeof skinId !== "string") return DEFAULT_SKIN_ID;
    const norm = skinId.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(BUILTIN_SKINS, norm)) return norm;
    if (Object.prototype.hasOwnProperty.call(externalSkins, norm)) return norm;
    return DEFAULT_SKIN_ID;
  }

  const PRESET_SKIN_COPY = Object.freeze({
    pasture: Object.freeze({ scene: "草原", barn: "羊圈", unit: "话题羊", counter: "只", hero: "边牧", rallyShort: "吹哨" }),
    shanshui: Object.freeze({ scene: "山水画卷", barn: "竹院", unit: "墨客", counter: "位", hero: "水墨牧犬", rallyShort: "雅集" }),
    xianxia: Object.freeze({ scene: "灵山道场", barn: "古传送阵", unit: "道友", counter: "位", hero: "掌门", rallyShort: "召令" }),
    arcade8bit: Object.freeze({ scene: "冒险关卡", barn: "通关传送管", unit: "伙伴", counter: "位", hero: "主角", rallyShort: "出发" }),
    moba: Object.freeze({ scene: "竞技战场", barn: "传送门", unit: "英雄", counter: "位", hero: "主角", rallyShort: "集合" }),
    cartoon: Object.freeze({ scene: "青青草原", barn: "大门", unit: "小羊", counter: "只", hero: "主角", rallyShort: "集合" }),
  });

  const PRESET_SKIN_BUBBLES = Object.freeze({
    pasture: Object.freeze({
      sheep: Object.freeze(["咩~"]),
      idle: Object.freeze(["咩~"]),
      poke: Object.freeze(["咩~"]),
      working: Object.freeze(["忙着呢"]),
      graze: Object.freeze(["咩~"]),
      rest: Object.freeze(["咩~"]),
      done: Object.freeze(["咩~ 搞定啦!"]),
      attention: Object.freeze(["汪！等你拍板"]),
      rally: Object.freeze(["吹哨集合！"]),
      hero: Object.freeze(["汪！随时待命"]),
    }),
    shanshui: Object.freeze({
      sheep: Object.freeze(["清风徐来", "墨韵悠然", "云深不知处"]),
      idle: Object.freeze(["清风徐来", "墨韵悠然", "云深不知处"]),
      poke: Object.freeze(["清风徐来", "墨韵悠然"]),
      working: Object.freeze(["研墨挥毫中", "临帖思索中"]),
      graze: Object.freeze(["煮茶听松~", "观云小憩~"]),
      rest: Object.freeze(["煮茶听松~", "观云小憩~"]),
      done: Object.freeze(["妙笔生花！", "画卷已成！"]),
      attention: Object.freeze(["请君裁夺！", "待君落印！"]),
      rally: Object.freeze(["鹤鸣相召！", "雅集共赏！"]),
      hero: Object.freeze(["挥毫点墨", "清风相迎"]),
    }),
    xianxia: Object.freeze({
      sheep: Object.freeze(["道友请留步", "灵气充盈~", "闭关悟道中", "祭出法宝！"]),
      idle: Object.freeze(["道友请留步", "灵气充盈~", "闭关悟道中"]),
      poke: Object.freeze(["道友请留步", "祭出法宝！", "灵气充盈~"]),
      working: Object.freeze(["运功炼丹中", "参悟功法中", "催动阵法中"]),
      graze: Object.freeze(["吐纳调息~", "打坐养神~"]),
      rest: Object.freeze(["吐纳调息~", "闭关静修~"]),
      done: Object.freeze(["功德圆满！", "突破完成！"]),
      attention: Object.freeze(["请道友定夺！", "秘境抉择！"]),
      rally: Object.freeze(["传音召令！", "剑阵集结！"]),
      hero: Object.freeze(["御剑而来！", "道友何事？", "灵识已至！"]),
    }),
    arcade8bit: Object.freeze({
      sheep: Object.freeze(["Power Up!", "1-UP!", "金币+1", "Ready!"]),
      idle: Object.freeze(["Power Up!", "1-UP!", "金币+1"]),
      poke: Object.freeze(["Power Up!", "Ready!", "1-UP!"]),
      working: Object.freeze(["冲刺闯关中", "收集金币中"]),
      graze: Object.freeze(["存档休息中~", "补给能量~"]),
      rest: Object.freeze(["存档休息中~", "补给能量~"]),
      done: Object.freeze(["Stage Clear!", "通关啦！"]),
      attention: Object.freeze(["Check Point!", "等待操作！"]),
      rally: Object.freeze(["Let's Go!", "全员出发！"]),
      hero: Object.freeze(["Game On!", "Here we go!"]),
    }),
    moba: Object.freeze({
      sheep: Object.freeze(["准备开团！", "稳住能赢", "正在路上", "视野已插"]),
      idle: Object.freeze(["准备开团！", "稳住能赢", "视野已插"]),
      poke: Object.freeze(["正在路上", "准备开团！", "稳住能赢"]),
      working: Object.freeze(["带线推进中", "打野发育中"]),
      graze: Object.freeze(["回城补给~", "草丛蹲伏~"]),
      rest: Object.freeze(["回城补给~", "草丛蹲伏~"]),
      done: Object.freeze(["Victory!", "大获全胜！"]),
      attention: Object.freeze(["请求协助！", "等待指挥！"]),
      rally: Object.freeze(["全军出击！", "中路集合！"]),
      hero: Object.freeze(["全军出击！", "准备开团！"]),
    }),
    cartoon: Object.freeze({
      sheep: Object.freeze(["咩~", "青草真香~", "快跑啦！"]),
      idle: Object.freeze(["咩~", "青草真香~"]),
      poke: Object.freeze(["咩~", "快跑啦！"]),
      working: Object.freeze(["动脑筋中…", "发明实验中"]),
      graze: Object.freeze(["吃点小零食~", "晒太阳打盹~"]),
      rest: Object.freeze(["吃点小零食~", "晒太阳打盹~"]),
      done: Object.freeze(["太棒啦！", "大成功！"]),
      attention: Object.freeze(["快来帮忙！", "等你拿主意！"]),
      rally: Object.freeze(["大家集合啦！", "全员集合！"]),
      hero: Object.freeze(["全速出击！", "抓紧行动！"]),
    }),
  });

  function getSkinCopy(skinId) {
    const sid = resolveSkinId(skinId);
    const cfg = getSkinConfig(sid);
    const labels = (cfg && cfg.scene && cfg.scene.labels && typeof cfg.scene.labels === "object") ? cfg.scene.labels : {};
    const sheep = (cfg && cfg.sheep && typeof cfg.sheep === "object") ? cfg.sheep : {};
    const presetKey = (cfg && cfg.audio && cfg.audio.preset && PRESET_SKIN_COPY[cfg.audio.preset])
      ? cfg.audio.preset
      : (PRESET_SKIN_COPY[sid] ? sid : "pasture");
    const preset = PRESET_SKIN_COPY[presetKey] || PRESET_SKIN_COPY.pasture;
    const isDefaultPasture = sid === "pasture";

    let sceneName = "";
    if (typeof labels.scene === "string" && labels.scene.trim()) {
      sceneName = labels.scene.trim();
    } else if (typeof labels.meadow === "string" && labels.meadow.trim()) {
      sceneName = labels.meadow.trim();
    } else if (!isDefaultPasture && typeof labels.postcardBrand === "string" && labels.postcardBrand.trim()) {
      const firstSeg = labels.postcardBrand.split("·")[0].trim();
      if (firstSeg && firstSeg !== "Collie Pasture") {
        sceneName = firstSeg;
      }
    }
    if (!sceneName) sceneName = preset.scene || "草原";

    const barn = (typeof labels.barn === "string" && labels.barn.trim())
      ? labels.barn.trim()
      : (preset.barn || "羊圈");

    const unitCandidates = [
      labels.topicUnit,
      labels.sheepUnit,
      labels.sheepLabel,
      sheep.unitLabel,
      sheep.label,
    ];
    let unit = "";
    for (const c of unitCandidates) {
      if (typeof c === "string" && c.trim()) {
        unit = c.trim();
        break;
      }
    }
    if (!unit) unit = preset.unit || "话题羊";

    const rawCounter = (typeof labels.topicCounter === "string" && labels.topicCounter.trim())
      ? labels.topicCounter.trim()
      : ((typeof labels.sheepCounter === "string" && labels.sheepCounter.trim())
        ? labels.sheepCounter.trim()
        : "");
    const counter = rawCounter || (unit.endsWith("羊") ? "只" : (unit === preset.unit && preset.counter ? preset.counter : "个"));

    const activeVar = getActivePetVariant(sid);
    const hero = (activeVar && activeVar.name)
      || (typeof labels.hero === "string" && labels.hero.trim())
      || preset.hero
      || "主角";

    return {
      skinId: sid,
      presetKey,
      isDefaultPasture,
      scene: sceneName,
      barn,
      unit,
      counter,
      hero,
      rallyShort: (typeof labels.rally === "string" && labels.rally.trim()) ? labels.rally.trim() : (preset.rallyShort || "集合"),
      silo: (typeof labels.siloCard === "string" && labels.siloCard.trim()) ? labels.siloCard.trim() : "粮仓",
      siloTooltip: (typeof labels.siloTooltip === "string" && labels.siloTooltip.trim()) ? labels.siloTooltip.trim() : "木谷仓 · 今日牧场收成",
      trough: (typeof labels.troughCard === "string" && labels.troughCard.trim()) ? labels.troughCard.trim() : "狗粮",
      troughTooltip: (typeof labels.troughTooltip === "string" && labels.troughTooltip.trim()) ? labels.troughTooltip.trim() : "狗粮储备 · 额度监测",
      troughDesc: (typeof labels.troughDesc === "string" && labels.troughDesc.trim()) ? labels.troughDesc.trim() : "狗粮盆 = 5h 短期额度 · 麻布大粮袋 = 7d 长期额度",
      mailbox: (typeof labels.mailbox === "string" && labels.mailbox.trim()) ? labels.mailbox.trim() : "路边信箱",
      pending: (typeof labels.pending === "string" && labels.pending.trim()) ? labels.pending.trim() : "待我拍板",
      releaseVerb: `放回${sceneName}`,
      releaseTooltip: (title) => (isDefaultPasture ? `将「${title}」放回草原吃草` : `将「${title}」放回${sceneName}`),
      sendToBarnVerb: `收进${barn}`,
    };
  }

  function getSkinBubble(skinId, category, opts) {
    const sid = resolveSkinId(skinId);
    const cfg = getSkinConfig(sid);
    const cat = typeof category === "string" && category.trim() ? category.trim().toLowerCase() : "sheep";

    // Priority 1: active pet.variants actionCallout for hero bubble
    if (cat === "hero") {
      const activeVar = getActivePetVariant(sid);
      if (activeVar && typeof activeVar.actionCallout === "string" && activeVar.actionCallout.trim()) {
        return activeVar.actionCallout.trim();
      }
    }

    // Priority 2: explicit skin.json bubbles/callouts
    const customBubbles = cfg && cfg.bubbles && typeof cfg.bubbles === "object" ? cfg.bubbles : null;
    let list = customBubbles && Array.isArray(customBubbles[cat]) && customBubbles[cat].length
      ? customBubbles[cat]
      : null;
    if (!list && customBubbles && (cat === "idle" || cat === "poke") && Array.isArray(customBubbles.sheep) && customBubbles.sheep.length) {
      list = customBubbles.sheep;
    }

    // Priority 3: genre preset fallback lexicon
    if (!list) {
      const presetKey = (cfg && cfg.audio && cfg.audio.preset && PRESET_SKIN_BUBBLES[cfg.audio.preset])
        ? cfg.audio.preset
        : (PRESET_SKIN_BUBBLES[sid] ? sid : "pasture");
      const lex = PRESET_SKIN_BUBBLES[presetKey] || PRESET_SKIN_BUBBLES.pasture;
      list = (lex && Array.isArray(lex[cat]) && lex[cat].length)
        ? lex[cat]
        : (lex && Array.isArray(lex.sheep) && lex.sheep.length ? lex.sheep : PRESET_SKIN_BUBBLES.pasture.sheep);
    }

    if (list.length === 1) return list[0];
    if (opts && Number.isFinite(opts.seed)) {
      const idx = Math.abs(Math.floor(opts.seed)) % list.length;
      return list[idx];
    }
    return list[Math.floor(Math.random() * list.length)];
  }

  function getSkinConfig(skinId) {
    const id = resolveSkinId(skinId);
    return BUILTIN_SKINS[id] || externalSkins[id] || BUILTIN_SKINS[DEFAULT_SKIN_ID];
  }

  function getSkinAudioConfig(skinId) {
    const cfg = getSkinConfig(skinId);
    return (cfg && cfg.audio) || null;
  }

  function getSkinOrder() {
    return [...BUILTIN_SKIN_ORDER, ...externalSkinOrder];
  }

  function listSkins() {
    return getSkinOrder().map((id) => BUILTIN_SKINS[id] || externalSkins[id]).filter(Boolean);
  }

  const selectedPetVariants = Object.create(null);

  function readPetVariantStore(storageOverride) {
    const st = storageOverride !== undefined
      ? storageOverride
      : (typeof localStorage !== "undefined" ? localStorage : null);
    if (!st || typeof st.getItem !== "function") return { ...selectedPetVariants };
    try {
      const raw = st.getItem(PET_VARIANT_STORAGE_KEY);
      if (!raw) return { ...selectedPetVariants };
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { ...selectedPetVariants, ...parsed };
      }
    } catch (_) { /* ignore */ }
    return { ...selectedPetVariants };
  }

  function writePetVariantStore(skinId, variantId, storageOverride) {
    const sid = resolveSkinId(skinId);
    selectedPetVariants[sid] = variantId;
    const st = storageOverride !== undefined
      ? storageOverride
      : (typeof localStorage !== "undefined" ? localStorage : null);
    if (!st || typeof st.setItem !== "function") return;
    try {
      const prev = readPetVariantStore(st);
      prev[sid] = variantId;
      st.setItem(PET_VARIANT_STORAGE_KEY, JSON.stringify(prev));
    } catch (_) { /* keep in memory */ }
  }

  function getPetVariants(skinId) {
    const cfg = getSkinConfig(skinId);
    const list = cfg && cfg.pet && Array.isArray(cfg.pet.variants) ? cfg.pet.variants : [];
    return list;
  }

  function getSelectedPetVariantId(skinId, storageOverride) {
    const sid = resolveSkinId(skinId);
    const variants = getPetVariants(sid);
    if (!variants.length) return null;
    const map = readPetVariantStore(storageOverride);
    const saved = typeof map[sid] === "string" ? map[sid].trim().toLowerCase() : "";
    if (saved && variants.some((v) => v.id === saved)) return saved;
    return variants[0].id;
  }

  function getActivePetVariant(skinId, storageOverride) {
    const sid = resolveSkinId(skinId);
    const variants = getPetVariants(sid);
    if (!variants.length) return null;
    const vid = getSelectedPetVariantId(sid, storageOverride);
    return variants.find((v) => v.id === vid) || variants[0] || null;
  }

  function setSelectedPetVariantId(skinId, variantId, storageOverride) {
    const sid = resolveSkinId(skinId);
    const variants = getPetVariants(sid);
    if (!variants.length) return null;
    const norm = typeof variantId === "string" ? variantId.trim().toLowerCase() : "";
    const matched = variants.find((v) => v.id === norm) || variants[0];
    writePetVariantStore(sid, matched.id, storageOverride);
    if (typeof global !== "undefined" && typeof global.dispatchEvent === "function" && typeof CustomEvent === "function") {
      try {
        global.dispatchEvent(new CustomEvent("collie:pet-variant", {
          detail: { skinId: sid, variantId: matched.id, variant: matched },
        }));
      } catch (_) { /* ignore */ }
    }
    return matched;
  }

  function resolvePetRenderSpec(skinId, pose, variantIdOverride, storageOverride) {
    const sid = resolveSkinId(skinId);
    const cfg = getSkinConfig(sid);
    const petSpec = (cfg && cfg.pet) || DEFAULT_PET_SPEC;
    const variants = Array.isArray(petSpec.variants) ? petSpec.variants : [];
    let variant = null;
    if (variants.length) {
      const ov = typeof variantIdOverride === "string" ? variantIdOverride.trim().toLowerCase() : "";
      variant = (ov && variants.find((v) => v.id === ov)) || getActivePetVariant(sid, storageOverride);
    }
    const sheetLayout = (variant && variant.sheetLayout) || petSpec.sheetLayout || "sheet-2x4";
    let spriteKey = null;
    if (variant) {
      if (pose === "sleep" && variant.sleepSheetKey) spriteKey = variant.sleepSheetKey;
      else if (pose === "jump" && variant.jumpSheetKey) spriteKey = variant.jumpSheetKey;
      else if (pose === "tumble" && variant.tumbleSheetKey) spriteKey = variant.tumbleSheetKey;
      else spriteKey = variant.sheetKey;
    } else if (sheetLayout === "single" && petSpec.sprite) {
      spriteKey = "pet-single";
    }
    return {
      variant,
      spriteKey,
      fallbackSpriteKey: variant ? variant.sheetKey : (petSpec.sprite ? "pet-single" : null),
      sheetLayout,
      baseHeight: Number((variant && variant.baseHeight) || petSpec.baseHeight) || DEFAULT_PET_SPEC.baseHeight,
      sleepHeight: Number((variant && variant.sleepHeight) || petSpec.sleepHeight) || DEFAULT_PET_SPEC.sleepHeight,
      anchorY: Number((variant && variant.anchorY) || petSpec.anchorY) || DEFAULT_PET_SPEC.anchorY,
      hitWidthRatio: Number((variant && variant.hitWidthRatio) || petSpec.hitWidthRatio) || DEFAULT_PET_SPEC.hitWidthRatio,
      hitHeightRatio: Number((variant && variant.hitHeightRatio) || petSpec.hitHeightRatio) || DEFAULT_PET_SPEC.hitHeightRatio,
      shadowRx: Number((variant && variant.shadowRx) || petSpec.shadowRx) || DEFAULT_PET_SPEC.shadowRx,
      shadowRxSleep: Number((variant && variant.shadowRxSleep) || petSpec.shadowRxSleep) || DEFAULT_PET_SPEC.shadowRxSleep,
      shadowRy: Number((variant && variant.shadowRy) || petSpec.shadowRy) || DEFAULT_PET_SPEC.shadowRy,
      shadowRySleep: Number((variant && variant.shadowRySleep) || petSpec.shadowRySleep) || DEFAULT_PET_SPEC.shadowRySleep,
      runBob: Number((variant && variant.runBob !== undefined) ? variant.runBob : petSpec.runBob) || 0,
    };
  }

  const EAGER_SHEEP_CHAR_PRELOAD_LIMIT = 8;
  const MAX_BAKED_CACHE_ENTRIES = 128;
  const sheepCharAssignments = new Map(); // resolvedSkinId -> { sig: string, map: Map<topicKey, charId> }

  function hashTopicKey32(topicKey) {
    const str = String(topicKey || "default");
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function getSkinCharRegistry(skinId) {
    const sid = resolveSkinId(skinId);
    const cfg = getSkinConfig(sid);
    const chars = cfg && cfg.sheep && Array.isArray(cfg.sheep.characters) ? cfg.sheep.characters : [];
    const byId = new Map();
    const sigParts = [];
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      if (!ch || !ch.id) continue;
      byId.set(ch.id, { ch, idx: i });
      sigParts.push(ch.id);
    }
    const sig = sigParts.join("\0");
    let state = sheepCharAssignments.get(sid);
    if (!state) {
      state = { sig, map: new Map() };
      sheepCharAssignments.set(sid, state);
    } else if (state.sig !== sig) {
      const pruned = new Map();
      for (const [k, cid] of state.map.entries()) {
        if (byId.has(cid)) pruned.set(k, cid);
      }
      state.sig = sig;
      state.map = pruned;
    }
    return { sid, chars, byId, state };
  }

  const MAX_SHEEP_CHAR_ASSIGNMENTS = 512;

  function setSheepCharAssignment(map, key, cid, maxTracked) {
    if (map.has(key)) map.delete(key);
    map.set(key, cid);
    while (map.size > maxTracked) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }

  /**
   * Synchronize active scene topics to skin characters using deterministic, drift-free assignment:
   * - Never clears or overwrites existing topic -> character assignments within the same skin
   *   (even when called with a filtered subset such as pasture zones, Zen mode, or mini-game sync).
   * - For newly seen topics, assigns to least-used slots (balancing active batch first, then total
   *   tracked skin assignments) via FNV-1a + linear probing.
   * - Retains per-skin assignments in an LRU-bounded map (default cap 512) isolated by skinId.
   */
  function syncSkinSheepCharacters(skinId, activeTopicKeys) {
    const { chars, byId, state } = getSkinCharRegistry(skinId);
    const result = new Map();
    if (!chars.length) {
      state.map.clear();
      return result;
    }
    const rawKeys = Array.isArray(activeTopicKeys) ? activeTopicKeys : [];
    const uniqueSet = new Set();
    for (let i = 0; i < rawKeys.length; i++) {
      const k = String(rawKeys[i] || "default");
      uniqueSet.add(k);
    }
    const sortedKeys = Array.from(uniqueSet).sort();
    if (!sortedKeys.length) {
      return result;
    }

    const N = chars.length;
    const maxTracked = Math.max(MAX_SHEEP_CHAR_ASSIGNMENTS, N * 8);
    const activeUsage = new Array(N).fill(0);
    const totalUsage = new Array(N).fill(0);
    for (const cid of state.map.values()) {
      const entry = byId.get(cid);
      if (entry) totalUsage[entry.idx]++;
    }

    const unassigned = [];

    // Pass 1: unconditionally preserve existing assignments for any already-mapped topic
    for (let i = 0; i < sortedKeys.length; i++) {
      const key = sortedKeys[i];
      const prevCid = state.map.get(key);
      const prevEntry = prevCid !== undefined ? byId.get(prevCid) : null;
      if (prevEntry) {
        setSheepCharAssignment(state.map, key, prevEntry.ch.id, maxTracked);
        activeUsage[prevEntry.idx]++;
        result.set(key, prevEntry.ch);
      } else {
        unassigned.push(key);
      }
    }

    // Pass 2: deterministically assign newly seen topics to least-used slots via FNV-1a + linear probing
    for (let i = 0; i < unassigned.length; i++) {
      const key = unassigned[i];
      let minActive = activeUsage[0];
      for (let j = 1; j < N; j++) {
        if (activeUsage[j] < minActive) minActive = activeUsage[j];
      }
      let minTotal = Infinity;
      for (let j = 0; j < N; j++) {
        if (activeUsage[j] === minActive && totalUsage[j] < minTotal) {
          minTotal = totalUsage[j];
        }
      }
      const startIdx = hashTopicKey32(key) % N;
      let chosenIdx = startIdx;
      for (let offset = 0; offset < N; offset++) {
        const cand = (startIdx + offset) % N;
        if (activeUsage[cand] === minActive && totalUsage[cand] === minTotal) {
          chosenIdx = cand;
          break;
        }
      }
      const chosen = chars[chosenIdx];
      setSheepCharAssignment(state.map, key, chosen.id, maxTracked);
      activeUsage[chosenIdx]++;
      totalUsage[chosenIdx]++;
      result.set(key, chosen);
    }

    return result;
  }

  function resetSkinSheepCharacterAssignments(skinId) {
    if (skinId === undefined || skinId === null) {
      sheepCharAssignments.clear();
      return;
    }
    sheepCharAssignments.delete(resolveSkinId(skinId));
  }

  function resolveSkinSheepCharacter(skinId, topicKey, activeTopicKeys) {
    if (Array.isArray(activeTopicKeys)) {
      syncSkinSheepCharacters(skinId, activeTopicKeys);
    }
    const { chars, byId, state } = getSkinCharRegistry(skinId);
    if (!chars.length) return null;
    const N = chars.length;
    const maxTracked = Math.max(MAX_SHEEP_CHAR_ASSIGNMENTS, N * 8);
    const key = String(topicKey || "default");
    const existingCid = state.map.get(key);
    if (existingCid !== undefined) {
      const existing = byId.get(existingCid);
      if (existing) {
        setSheepCharAssignment(state.map, key, existing.ch.id, maxTracked);
        return existing.ch;
      }
    }
    const usage = new Array(N).fill(0);
    for (const cid of state.map.values()) {
      const entry = byId.get(cid);
      if (entry) usage[entry.idx]++;
    }
    let minUsage = usage[0];
    for (let j = 1; j < N; j++) {
      if (usage[j] < minUsage) minUsage = usage[j];
    }
    const startIdx = hashTopicKey32(key) % N;
    let chosenIdx = startIdx;
    for (let offset = 0; offset < N; offset++) {
      const cand = (startIdx + offset) % N;
      if (usage[cand] === minUsage) {
        chosenIdx = cand;
        break;
      }
    }
    const chosen = chars[chosenIdx];
    setSheepCharAssignment(state.map, key, chosen.id, maxTracked);
    return chosen;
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
      const activeVariant = getActivePetVariant(targetSkin);
      if (activeVariant) {
        loadOne(activeVariant.sheetKey, null, targetSkin);
        if (activeVariant.sleepSheetKey) loadOne(activeVariant.sleepSheetKey, null, targetSkin);
        if (activeVariant.jumpSheetKey) loadOne(activeVariant.jumpSheetKey, null, targetSkin);
        if (activeVariant.tumbleSheetKey) loadOne(activeVariant.tumbleSheetKey, null, targetSkin);
      }
      if (targetCfg.sheep && targetCfg.sheep.sprite) loadOne("sheep-single", null, targetSkin);
      if (targetCfg.sheep && Array.isArray(targetCfg.sheep.characters)) {
        const chars = targetCfg.sheep.characters;
        if (chars.length <= EAGER_SHEEP_CHAR_PRELOAD_LIMIT) {
          for (const ch of chars) {
            if (ch && ch.sheetKey) loadOne(ch.sheetKey, null, targetSkin);
          }
        } else {
          // Large character casts (e.g. 30-64+): preload only currently assigned active topics;
          // unassigned characters are lazily fetched & decoded on demand via getImage().
          const reg = sheepCharAssignments.get(targetSkin);
          if (reg && reg.map && reg.map.size > 0) {
            const byId = new Map();
            for (const ch of chars) {
              if (ch && ch.id) byId.set(ch.id, ch);
            }
            const preloadedKeys = new Set();
            for (const cid of reg.map.values()) {
              const ch = byId.get(cid);
              if (ch && ch.sheetKey && !preloadedKeys.has(ch.sheetKey)) {
                preloadedKeys.add(ch.sheetKey);
                loadOne(ch.sheetKey, null, targetSkin);
              }
            }
          }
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
        if (targetCfg.pet && Array.isArray(targetCfg.pet.variants)) {
          for (const v of targetCfg.pet.variants) {
            if (v && v.sheetKey) loadOne(v.sheetKey, null, targetSkin);
            if (v && v.sleepSheetKey) loadOne(v.sleepSheetKey, null, targetSkin);
            if (v && v.jumpSheetKey) loadOne(v.jumpSheetKey, null, targetSkin);
            if (v && v.tumbleSheetKey) loadOne(v.tumbleSheetKey, null, targetSkin);
          }
        }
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
      if (bakedCache.has(cacheKey)) {
        const hit = bakedCache.get(cacheKey);
        bakedCache.delete(cacheKey);
        bakedCache.set(cacheKey, hit);
        return hit;
      }

      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      if (!w || !h) return img;

      const off = document.createElement("canvas");
      off.width = w;
      off.height = h;
      const octx = off.getContext("2d");
      octx.filter = combined;
      octx.drawImage(img, 0, 0);
      if (bakedCache.size >= MAX_BAKED_CACHE_ENTRIES) {
        const oldestKey = bakedCache.keys().next().value;
        if (oldestKey !== undefined) bakedCache.delete(oldestKey);
      }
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
    PET_VARIANT_STORAGE_KEY,
    BUILTIN_SKIN_ORDER,
    BUILTIN_SKINS,
    get SKIN_ORDER() { return Object.freeze(getSkinOrder()); },
    get SKINS() { return Object.freeze({ ...BUILTIN_SKINS, ...externalSkins }); },
    registerExternalSkins,
    unregisterExternalSkins,
    normalizeExternalSkinManifest,
    getPetVariants,
    getSelectedPetVariantId,
    setSelectedPetVariantId,
    getActivePetVariant,
    resolvePetRenderSpec,
    syncSkinSheepCharacters,
    resetSkinSheepCharacterAssignments,
    resolveSkinSheepCharacter,
    resolveSkinId,
    getSkinConfig,
    getSkinCopy,
    getSkinBubble,
    getSkinAudioConfig,
    getSkinOrder,
    listSkins,
    getCoatConfig,
    createAssetBank,
  });

  global.ColliePastureSprites = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
